//! One independently validated section layout for native admission and execution.
use super::clock::{beat, compile_meter_map};
use super::types::{ArrangementItemIr, BeatRationalIr, ProjectIr};
use crate::error::{EngineError, Result};
use crate::scheduler::{BeatTime, MeterMap, ScheduleError};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum TransitionIr {
    Cut {},
    Fade { duration: TransitionDuration },
    Overlap { duration: TransitionDuration },
}
// A present null is malformed, not the absence of a transition.
pub(crate) fn optional_transition<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<TransitionIr>, D::Error> {
    TransitionIr::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TransitionDuration {
    unit: String,
    value: Value,
}
fn schedule(error: ScheduleError) -> EngineError {
    EngineError::new(error.code, error.message)
}
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_TRANSITION", message)
}
impl TransitionDuration {
    fn amount(&self) -> Result<BeatTime> {
        let value = beat(&self.value, "INVALID_TRANSITION")?;
        if !matches!(self.unit.as_str(), "beats" | "bars") || value <= BeatTime::ZERO {
            return Err(invalid(
                "transition duration requires positive Beats or Bars",
            ));
        }
        Ok(value)
    }
    fn shift(&self, at: BeatTime, backward: bool, meter: &MeterMap) -> Result<BeatTime> {
        let amount = self.amount()?;
        let origin = if self.unit == "bars" {
            meter.bar_at(at).map_err(schedule)?
        } else {
            at
        };
        let shifted = if backward {
            origin.checked_sub(amount)
        } else {
            origin.checked_add(amount)
        }
        .map_err(schedule)?;
        if self.unit == "bars" {
            meter.beat_at_bar(shifted).map_err(schedule)
        } else {
            Ok(shifted)
        }
    }
}
impl TransitionIr {
    fn validate(&self) -> Result<()> {
        match self {
            Self::Cut {} => (),
            Self::Fade { duration } | Self::Overlap { duration } => {
                duration.amount()?;
            }
        }
        Ok(())
    }
}
#[derive(Debug, Clone)]
pub(crate) struct SectionPlacement {
    pub(crate) start: BeatTime,
    pub(crate) end: BeatTime,
    pub(crate) fade_in: Option<(BeatTime, BeatTime)>,
    pub(crate) fade_out: Option<(BeatTime, BeatTime)>,
    pub(crate) cut: Option<BeatTime>,
}
fn rational(value: &BeatRationalIr) -> Result<BeatTime> {
    let n = value
        .numerator
        .parse::<i64>()
        .map_err(|_| invalid("invalid section numerator"))?;
    let d = value
        .denominator
        .parse::<u64>()
        .map_err(|_| invalid("invalid section denominator"))?;
    let beat = BeatTime::new(n, d).map_err(schedule)?;
    if beat.numerator().to_string() != value.numerator
        || beat.denominator().to_string() != value.denominator
    {
        return Err(invalid("section length must be a canonical rational"));
    }
    Ok(beat)
}
pub(crate) fn layout(project: &ProjectIr) -> Result<BTreeMap<String, SectionPlacement>> {
    let arrangement = project
        .arrangements
        .get(&project.roots.arrangement)
        .ok_or_else(|| invalid("arrangement root is missing"))?;
    let meter = compile_meter_map(project)?;
    // Provenance-only definitions must not hide malformed transitions.
    for section in project.sections.values() {
        for transition in section.transition_in.iter().chain(&section.transition_out) {
            transition.validate()?;
        }
    }
    let mut definitions = Vec::new();
    for item in &arrangement.items {
        if let ArrangementItemIr::Section {
            instance_id,
            section,
            local_overrides,
            transition_in,
            transition_out,
            ..
        } = item
        {
            let base = project
                .sections
                .get(section)
                .ok_or_else(|| invalid("base section is missing"))?;
            let effective = local_overrides
                .first()
                .map(|value| value.replacement_section.as_str())
                .unwrap_or(section);
            let definition = project
                .sections
                .get(effective)
                .ok_or_else(|| invalid("effective section is missing"))?;
            let incoming = transition_in.as_ref().or(base.transition_in.as_ref());
            let outgoing = transition_out.as_ref().or(base.transition_out.as_ref());
            for transition in incoming.into_iter().chain(outgoing) {
                transition.validate()?;
            }
            definitions.push((instance_id, definition, incoming, outgoing));
        }
    }
    let mut output = Vec::<SectionPlacement>::new();
    for (index, (_, section, incoming, outgoing)) in definitions.iter().enumerate() {
        let length = rational(&section.length_beats)?;
        if length <= BeatTime::ZERO {
            return Err(invalid("section length must be positive"));
        }
        let left = index.checked_sub(1).and_then(|index| definitions[index].3);
        if index > 0 && left.is_some() && incoming.is_some() {
            return Err(EngineError::new(
                "AMBIGUOUS_TRANSITION",
                "adjacent sections declare both transitionOut and transitionIn",
            ));
        }
        if (index == 0 && matches!(incoming, Some(TransitionIr::Overlap { .. })))
            || (index + 1 == definitions.len()
                && matches!(outgoing, Some(TransitionIr::Overlap { .. })))
        {
            return Err(invalid("overlap requires two adjacent sections"));
        }
        let mut start = output.last().map_or(BeatTime::ZERO, |value| value.end);
        if let Some(previous) = output.last_mut() {
            match left.or(*incoming) {
                Some(TransitionIr::Cut {}) => previous.cut = Some(previous.end),
                Some(TransitionIr::Overlap { duration }) => {
                    start = duration.shift(previous.end, true, &meter)?;
                    if start < previous.start
                        || start.checked_add(length).map_err(schedule)? < previous.end
                    {
                        return Err(invalid(
                            "overlap cannot exceed either adjacent section's length",
                        ));
                    }
                }
                _ => (),
            }
        }
        let end = start.checked_add(length).map_err(schedule)?;
        let fade_in = if let Some(TransitionIr::Fade { duration }) = incoming {
            let fade_end = duration.shift(start, false, &meter)?;
            if fade_end > end {
                return Err(invalid("fade duration exceeds its section"));
            }
            Some((start, fade_end))
        } else {
            None
        };
        let fade_out = if let Some(TransitionIr::Fade { duration }) = outgoing {
            let fade_start = duration.shift(end, true, &meter)?;
            if fade_start < start {
                return Err(invalid("fade duration exceeds its section"));
            }
            Some((fade_start, end))
        } else {
            None
        };
        output.push(SectionPlacement {
            start,
            end,
            fade_in,
            fade_out,
            cut: if matches!(
                outgoing,
                Some(TransitionIr::Cut {} | TransitionIr::Fade { .. })
            ) {
                Some(end)
            } else {
                None
            },
        });
    }
    Ok(definitions
        .into_iter()
        .zip(output)
        .map(|((id, ..), placement)| (id.clone(), placement))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../tests/fixtures/section-transitions-project.ir.json"
        ))
        .unwrap()
    }
    fn parsed(value: Value) -> ProjectIr {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn generated_transition_form_has_independent_native_geometry() {
        let project = parsed(fixture());
        crate::ir::validate::validate_project(&project).unwrap();
        let placements = layout(&project).unwrap();
        let mut placements: Vec<_> = placements.values().collect();
        placements.sort_by_key(|value| value.start);
        assert_eq!(placements[0].start, BeatTime::ZERO);
        assert_eq!(placements[0].end, BeatTime::new(4, 1).unwrap());
        assert_eq!(placements[1].start, BeatTime::new(3, 1).unwrap());
        assert_eq!(placements[1].end, BeatTime::new(7, 1).unwrap());
        assert_eq!(
            placements[1].fade_out,
            Some((BeatTime::new(5, 1).unwrap(), BeatTime::new(7, 1).unwrap()))
        );
        assert_eq!(placements[1].cut, Some(BeatTime::new(7, 1).unwrap()));
    }

    #[test]
    fn native_transition_admission_refuses_shape_domain_extent_and_ambiguity() {
        for transition in [
            json!({"kind":"unknown"}),
            json!({"kind":"cut","duration":{"unit":"beats","value":1}}),
            json!({"kind":"fade"}),
            json!({"kind":"fade","duration":{"unit":"ms","value":1}}),
            json!({"kind":"fade","duration":{"unit":"beats","value":0}}),
            json!({"kind":"overlap","duration":{"unit":"bars","value":-1}}),
            json!({"kind":"overlap","duration":{"unit":"beats","value":5}}),
            json!({"kind":"fade","duration":{"unit":"beats","value":5}}),
            json!({"kind":"fade","duration":{"unit":"beats","value":"1"}}),
        ] {
            let mut value = fixture();
            value["sections"]["intro"]["transitionOut"] = transition.clone();
            if let Ok(project) = serde_json::from_value::<ProjectIr>(value) {
                assert!(layout(&project).is_err(), "accepted {transition}");
            }
        }
        let mut value = fixture();
        value["sections"]["main"]["transitionIn"] = json!({"kind":"cut"});
        assert_eq!(
            layout(&parsed(value)).unwrap_err().code,
            "AMBIGUOUS_TRANSITION"
        );
        for (section, direction) in [("intro", "transitionIn"), ("main", "transitionOut")] {
            let mut value = fixture();
            value["sections"][section][direction] =
                json!({"kind":"overlap","duration":{"unit":"beats","value":1}});
            assert_eq!(
                layout(&parsed(value)).unwrap_err().code,
                "INVALID_TRANSITION"
            );
        }
    }

    #[test]
    fn instance_transition_override_and_backward_meter_walk_are_native() {
        let mut value = fixture();
        // Boundary beat 4 follows one 4/4 bar. The new 3/4 segment must not
        // turn a backward quarter-bar overlap into 0.75 beats.
        value["meterMap"] = json!({"points":[{"atBeats":0,"numerator":4,"denominator":4},{"atBeats":4,"numerator":3,"denominator":4}]});
        let project = parsed(value.clone());
        assert!(
            layout(&project)
                .unwrap()
                .values()
                .any(|p| p.start == BeatTime::new(3, 1).unwrap())
        );
        let root = value["roots"]["arrangement"].as_str().unwrap().to_owned();
        value["arrangements"][&root]["items"][0]["transitionOut"] = json!({"kind":"cut"});
        let placements = layout(&parsed(value)).unwrap();
        assert!(
            placements
                .values()
                .any(|p| p.start == BeatTime::new(4, 1).unwrap())
        );
        assert!(
            placements
                .values()
                .any(|p| p.cut == Some(BeatTime::new(4, 1).unwrap()))
        );
    }
}
