//! Bounded temporary source gains. Authored programs and export state stay intact.
use super::audition_gain::AuditionGain;
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MixKind {
    #[default]
    Bus,
    Pattern,
    Clip,
    Graph,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub(crate) struct MixTarget {
    pub(crate) kind: MixKind,
    pub(crate) id: String,
}

#[derive(Default)]
pub(crate) struct SourceGains {
    pub(crate) patterns: BTreeMap<String, AuditionGain>,
    pub(crate) clips: BTreeMap<String, AuditionGain>,
    pub(crate) graphs: BTreeMap<String, AuditionGain>,
}
impl SourceGains {
    pub(crate) fn prepare(
        &self,
        values: &BTreeMap<MixTarget, (f64, bool, bool)>,
        rate: u32,
        frame: usize,
        immediate: bool,
    ) -> Result<Self> {
        let mut result = Self::default();
        for (kind, previous, next) in [
            (MixKind::Pattern, &self.patterns, &mut result.patterns),
            (MixKind::Clip, &self.clips, &mut result.clips),
            (MixKind::Graph, &self.graphs, &mut result.graphs),
        ] {
            for id in previous.keys().cloned().chain(
                values
                    .keys()
                    .filter(|target| target.kind == kind)
                    .map(|target| target.id.clone()),
            ) {
                if next.contains_key(&id) {
                    continue;
                }
                let (trim, mute, _) = values
                    .get(&MixTarget {
                        kind,
                        id: id.clone(),
                    })
                    .copied()
                    .unwrap_or((0.0, false, false));
                let gain = previous
                    .get(&id)
                    .copied()
                    .unwrap_or_default()
                    .prepare(trim, mute, rate, frame, immediate)?;
                if !gain.is_neutral(frame) {
                    next.insert(id, gain);
                }
            }
        }
        if result.patterns.len() + result.clips.len() + result.graphs.len() > 128 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "source gain transitions exceed 128 retained targets",
            ));
        }
        Ok(result)
    }
    pub(crate) fn settle(&mut self) {
        for map in [&mut self.patterns, &mut self.clips, &mut self.graphs] {
            for gain in map.values_mut() {
                gain.settle();
            }
            map.retain(|_, gain| !gain.is_neutral(0));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn companion_source_transitions_are_bounded_and_reset_prunes_settled_targets() {
        let values = (0..64)
            .map(|id| {
                (
                    MixTarget {
                        kind: MixKind::Pattern,
                        id: format!("p{id}"),
                    },
                    (-6.0, false, false),
                )
            })
            .collect();
        let first = SourceGains::default()
            .prepare(&values, 48000, 0, true)
            .unwrap();
        let second_values = (64..128)
            .map(|id| {
                (
                    MixTarget {
                        kind: MixKind::Pattern,
                        id: format!("p{id}"),
                    },
                    (-6.0, false, false),
                )
            })
            .collect();
        let second = first.prepare(&second_values, 48000, 480, false).unwrap();
        assert_eq!(second.patterns.len(), 128);
        let third_values = (128..192)
            .map(|id| {
                (
                    MixTarget {
                        kind: MixKind::Pattern,
                        id: format!("p{id}"),
                    },
                    (-6.0, false, false),
                )
            })
            .collect();
        assert_eq!(
            second
                .prepare(&third_values, 48000, 500, false)
                .err()
                .unwrap()
                .code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(second.patterns.len(), 128);
        let mut reset = second.prepare(&BTreeMap::new(), 48000, 700, false).unwrap();
        reset.settle();
        assert!(reset.patterns.is_empty());
        let settled = second.prepare(&third_values, 48000, 700, false).unwrap();
        assert_eq!(settled.patterns.len(), 128);
    }
}
