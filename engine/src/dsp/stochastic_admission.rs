//! Conservative finite-lifetime admission before stochastic history is generated.
use super::control::{VoiceControlState, stochastic_position};
use crate::error::{EngineError, Result};
use crate::ir::types::{ControlIr, EffectIr, ProjectIr};
use serde_json::Value;

const MAX_PROJECT_UPDATES: u64 = 10_000_000;
const PREPARED_WORKERS: u64 = 16;
fn limit() -> EngineError {
    EngineError::new(
        "RESOURCE_LIMIT",
        "stochastic walk lifetime exceeds 1000000 updates or aggregate replay exceeds 10000000 updates",
    )
}
#[derive(Default)]
pub(crate) struct Budget {
    updates: u64,
    phase_frames: u64,
}
impl Budget {
    fn motion_work(&mut self, frames: u64, owners: u64) -> Result<()> {
        self.phase_frames = self
            .phase_frames
            .checked_add(frames.checked_mul(owners).ok_or_else(limit)?)
            .filter(|v| *v <= super::phase::MAX_REPLAY_FRAMES)
            .ok_or_else(|| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "aggregate periodic phase/room smoothing replay exceeds 345600000 samples",
                )
            })?;
        Ok(())
    }
    fn control(&mut self, c: &ControlIr, rate: u32, frame: u64, owners: u64) -> Result<()> {
        if c.kind == "lfo-rate" {
            self.motion_work(frame, owners)?;
        }
        if matches!(c.kind.as_str(), "sample-hold" | "random-walk") {
            // Origin zero bounds every later note's positive mapped coordinate.
            let voice = VoiceControlState {
                stochastic: None,
                frequency: 440.0,
                velocity: 1.0,
                start_frame: 0,
                release_frame: None,
                parameters: &[],
            };
            let position = stochastic_position(c, rate, frame, Some(voice))?;
            if c.kind == "random-walk" {
                let steps = position.ceil() as u64;
                if steps > super::stochastic::MAX_WALK_STEPS {
                    return Err(limit());
                }
                self.updates = self
                    .updates
                    .checked_add(steps.checked_mul(owners).ok_or_else(limit)?)
                    .filter(|v| *v <= MAX_PROJECT_UPDATES)
                    .ok_or_else(limit)?;
            }
        }
        for child in &c.inputs {
            self.control(child, rate, frame, owners)?;
        }
        Ok(())
    }
    pub(crate) fn plan(
        &mut self,
        plan: &crate::ir::plan::ExecutionPlan,
        rate: u32,
        frames: usize,
    ) -> Result<()> {
        for node in &plan.nodes {
            self.parameters(&node.ir.parameters, rate, frames as u64, 1)?;
        }
        Ok(())
    }
    pub(crate) fn parameters(
        &mut self,
        value: &Value,
        rate: u32,
        frame: u64,
        owners: u64,
    ) -> Result<()> {
        match value {
            Value::Object(fields)
                if fields.get("kind").and_then(Value::as_str) == Some("control-v1") =>
            {
                let c: ControlIr =
                    serde_json::from_value(fields.get("control").cloned().ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "missing control payload")
                    })?)?;
                self.control(&c, rate, frame, owners)
            }
            Value::Object(fields) => {
                for v in fields.values() {
                    self.parameters(v, rate, frame, owners)?;
                }
                Ok(())
            }
            Value::Array(values) => {
                for v in values {
                    self.parameters(v, rate, frame, owners)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

pub(crate) fn project(project: &ProjectIr, rate: u32, frames: usize) -> Result<()> {
    let mut budget = Budget::default();
    // Each placed layer owns its pool. This deliberately charges the full
    // project clock to every placement, including releases and shared controls.
    let placements = project
        .arrangements
        .values()
        .try_fold(0u64, |sum, a| {
            sum.checked_add(a.items.len() as u64).ok_or_else(limit)
        })?
        .max(1);
    // Section instances can contain several clips; repeats are explicit items.
    // Charge every declared clip for every instance, including override sections.
    let clip_owners = project
        .sections
        .values()
        .try_fold(project.clips.len() as u64, |sum, section| {
            sum.checked_add(section.clips.len() as u64)
                .ok_or_else(limit)
        })?
        .checked_mul(placements)
        .ok_or_else(limit)?
        .max(1);
    for (id, graph) in &project.dsp_graphs {
        let voices = project
            .instruments
            .values()
            .filter(|i| &i.graph == id)
            .try_fold(0u64, |sum, i| {
                let layers = project
                    .patterns
                    .values()
                    .filter(|p| p.instrument == i.id)
                    .count()
                    .max(1) as u64;
                sum.checked_add(
                    (i.max_voices as u64)
                        .checked_mul(layers)
                        .and_then(|v| v.checked_mul(placements))
                        .ok_or_else(limit)?,
                )
                .ok_or_else(limit)
            })?
            .checked_add(clip_owners)
            .ok_or_else(limit)?;
        let mut graph_frames = frames as u64;
        for materialization in project.materializations.values().filter(|m| &m.graph == id) {
            let extent =
                ((materialization.duration_ms + materialization.tail_ms) * 0.001 * rate as f64)
                    .ceil();
            if !extent.is_finite() || extent < 0.0 || extent >= (1u64 << 53) as f64 {
                return Err(limit());
            }
            graph_frames = graph_frames.max(extent as u64);
        }
        for node in graph.nodes.values() {
            budget.parameters(&node.parameters, rate, graph_frames, voices)?;
        }
    }
    // Each reverb placement owns one sequential Motion cursor shared by size
    // and decay. Prepared control workers do not clone that smoothing history.
    for id in project
        .buses
        .values()
        .flat_map(|bus| &bus.chain)
        .chain(project.masters.values().flat_map(|master| &master.chain))
    {
        if let Some(EffectIr::Reverb(room)) = project.effects.get(id)
            && [&room.size, &room.decay]
                .iter()
                .any(|v| v.get("kind").is_some() && v["control"]["type"] != "constant")
        {
            budget.motion_work(frames as u64, 1)?;
        }
    }
    for effect in project.effects.values() {
        budget.parameters(
            &serde_json::to_value(effect)?,
            rate,
            frames as u64,
            PREPARED_WORKERS,
        )?;
    }
    for bus in project.buses.values() {
        budget.parameters(
            &serde_json::json!([bus.gain_db, bus.pan]),
            rate,
            frames as u64,
            PREPARED_WORKERS,
        )?;
        if let Some(width) = bus.width.as_ref() {
            budget.parameters(
                &serde_json::to_value(&width.amount)?,
                rate,
                frames as u64,
                PREPARED_WORKERS,
            )?;
        }
        for input in &bus.inputs {
            if let crate::ir::types::BusInputIr::Send { level_db, .. } = input {
                budget.parameters(
                    &serde_json::to_value(level_db)?,
                    rate,
                    frames as u64,
                    PREPARED_WORKERS,
                )?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::phase::MAX_REPLAY_FRAMES;
    use crate::ir::control::control_json;
    use serde_json::json;

    #[test]
    fn room_smoothing_counts_one_history_per_chain_placement() {
        let mut score: ProjectIr = serde_json::from_str(include_str!(
            "../../tests/fixtures/arrangement-reverb.ir.json"
        ))
        .unwrap();
        let limit = MAX_REPLAY_FRAMES as usize;
        // A static room does not replay any smoothing.
        project(&score, 96_000, limit + 1).unwrap();
        let EffectIr::Reverb(room) = score.effects.get_mut("algorithmic-room").unwrap() else {
            unreachable!()
        };
        let curve = |unit: &str, from: f64, to: f64| {
            json!({"kind":"control-v1","control":control_json("curve", unit, "project", json!({
                "points":[
                    {"at":{"unit":"ms","value":0},"value":{"unit":unit,"value":from}},
                    {"at":{"unit":"ms","value":1000},"value":{"unit":unit,"value":to}}
                ],"interpolation":"linear"
            }),vec![])})
        };
        room.size = curve("norm", 0.6, 0.8);
        room.decay = curve("ms", 3150.0, 8500.0);
        // Size and decay share a single cursor in the bus processor.
        project(&score, 96_000, limit).unwrap();
        // Each reuse on the master creates another independent processor.
        score.masters.get_mut("master").unwrap().chain = vec!["algorithmic-room".to_owned(); 2];
        project(&score, 96_000, limit / 3).unwrap();
        assert_eq!(
            project(&score, 96_000, limit / 3 + 1).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
    }

    fn walk(rate: f64) -> Value {
        json!({"kind":"control-v1","control":control_json("random-walk","bipolar","project",json!({"algorithm":"stochastic-control-v1","seed":null,"randomStreamId":"work","rate":{"unit":"hz","value":rate},"step":{"unit":"norm","value":0.5},"interpolation":"linear"}),vec![])})
    }
    #[test]
    fn lifetime_and_owner_multiplicity_are_admitted_before_replay() {
        let mut b = Budget::default();
        b.parameters(&walk(1.0), 48000, 48000 * 1_000_000, 10)
            .unwrap();
        assert_eq!(b.updates, MAX_PROJECT_UPDATES);
        assert_eq!(
            b.parameters(&walk(1.0), 48000, 48000, 1).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(
            Budget::default()
                .parameters(&walk(1.0), 48000, 48000 * 1_000_001, 1)
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(
            Budget::default()
                .parameters(&walk(1000.0), 48000, 48000, 10001)
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
    }
}
