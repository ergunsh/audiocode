//! Checked reservations for prepared timeline/configuration/workspace owners.
//! Reservations survive construction, rather than resetting at each layer.
use crate::error::{EngineError, Result};
use crate::ir::types::{NodeIr, PatternEventIr, ProjectIr};
use serde_json::Value;

// Readers without a playback lease (including metadata and WebAssembly)
// and individual voice graph expansions retain a fixed safety bound.
pub(crate) const DEFAULT_PLAN_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct PlanReservation {
    bytes: usize,
    live: Option<crate::audio::playback_cache::SharedPlaybackCache>,
    state: usize,
}

fn limit() -> EngineError {
    EngineError::new(
        "RESOURCE_LIMIT",
        "prepared configuration, timeline or workspace exceeds its safety bound",
    )
}

pub(crate) fn add(a: usize, b: usize) -> Result<usize> {
    a.checked_add(b).ok_or_else(limit)
}

pub(crate) fn multiply(bytes: usize, copies: usize) -> Result<usize> {
    bytes.checked_mul(copies).ok_or_else(limit)
}

impl PlanReservation {
    pub(crate) fn for_session(assets: crate::audio::playback_cache::SharedPlaybackCache) -> Self {
        Self {
            live: Some(assets),
            ..Self::default()
        }
    }

    pub(crate) fn history_storage(&self) -> crate::dsp::processor::HistoryStorage {
        if self.live.is_some() {
            crate::dsp::processor::HistoryStorage::Live
        } else {
            crate::dsp::processor::HistoryStorage::Checkpoint
        }
    }

    /// Keep mutable processor buffers separate from the configuration limit.
    /// Preflight large owners before allocation, then reconcile the estimate
    /// with the complete prepared source and route before admitting the take.
    pub(crate) fn reserve_state(&mut self, bytes: usize) -> Result<()> {
        self.set_state(add(self.state, bytes)?)
    }

    pub(crate) fn set_state(&mut self, bytes: usize) -> Result<()> {
        if let Some(live) = &self.live {
            live.admit_private_bytes(add(self.bytes, bytes)?)?;
        }
        self.state = bytes;
        Ok(())
    }

    pub(crate) fn reserve(&mut self, bytes: usize) -> Result<()> {
        let next = add(self.bytes, bytes)?;
        if let Some(live) = &self.live {
            // The session already accounts for the playing take, shared
            // assets, mutable DSP state and output. Use the remaining space.
            live.admit_private_bytes(add(next, self.state)?)?;
        } else if next > DEFAULT_PLAN_BYTES {
            return Err(EngineError {
                details: Some(serde_json::json!({
                    "reason": "prepared-plan-limit", "reservedBytes": self.bytes,
                    "requestedBytes": bytes, "limitBytes": DEFAULT_PLAN_BYTES,
                })),
                ..limit()
            });
        }
        self.bytes = next;
        Ok(())
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
}

/// A conservative allocation reservation, not serialized JSON length. Each
/// value receives 256 bytes for native enum/struct fields and collection entry
/// slack; strings reserve doubled storage. Callers additionally charge every
/// retained copy and expansion (compiled controls, placements and workspaces).
pub(crate) fn value_bytes(value: &Value) -> Result<usize> {
    match value {
        Value::String(value) => add(256, multiply(value.len(), 2)?),
        Value::Array(values) => values
            .iter()
            .try_fold(256, |bytes, value| add(bytes, value_bytes(value)?)),
        Value::Object(values) => values.iter().try_fold(256, |bytes, (key, value)| {
            add(bytes, field_bytes(key, value)?)
        }),
        _ => Ok(256),
    }
}

pub(crate) fn field_bytes(key: &str, value: &Value) -> Result<usize> {
    add(add(128, multiply(key.len(), 2)?)?, value_bytes(value)?)
}

/// The JSON tree has its own admission check and loses its event arrays
/// before placement. Reserve the typed source once per pattern, including
/// spare vector capacity, owned strings and arbitrary parameter values.
/// Expanded events and migration descriptors are charged at each placement.
pub(crate) fn source_event_bytes(project: &ProjectIr) -> Result<usize> {
    let mut bytes = 0;
    for pattern in project.patterns.values() {
        bytes = add(
            bytes,
            multiply(pattern.events.capacity(), size_of::<PatternEventIr>())?,
        )?;
        bytes = add(bytes, 256)?;
        for event in &pattern.events {
            let parameters = event.parameters.as_ref();
            for text in [
                &event.id,
                &event.onset.numerator,
                &event.onset.denominator,
                &event.duration.numerator,
                &event.duration.denominator,
            ]
            .into_iter()
            .chain(event.articulation.iter())
            .chain(parameters.map(|binding| &binding.kind))
            .chain(parameters.and_then(|binding| binding.variant.as_ref()))
            {
                bytes = add(bytes, add(32, text.capacity())?)?;
            }
            if let Some(binding) = parameters {
                // Include space for a sparsely occupied BTree node as well as
                // the key and any nested value payload.
                for (key, value) in &binding.values {
                    bytes = add(bytes, add(1024, field_bytes(key, value)?)?)?;
                }
            }
        }
    }
    Ok(bytes)
}

pub(crate) fn node_bytes(node: &NodeIr) -> Result<usize> {
    let mut bytes = add(1024, value_bytes(&node.parameters)?)?;
    for text in [&node.id, &node.kind, &node.structural_hash, &node.purity]
        .into_iter()
        .chain(node.inputs.iter())
        .chain(node.explicit_id.iter())
        .chain(node.random_stream_id.iter())
    {
        bytes = add(bytes, add(128, multiply(text.len(), 2)?)?)?;
    }
    Ok(bytes)
}

/// Reserve the actual possible compiled owner. Ordered voice DAGs retain each
/// node once; the subtractive specialization may expand controls to each leaf.
/// Memoization bounds the *accounting work* even for exponentially shared DAGs.
pub(crate) fn voice_configuration_bytes(graph: &crate::ir::types::GraphIr) -> Result<usize> {
    let mut unique = 0;
    for node in graph.nodes.values() {
        unique = add(unique, multiply(node_bytes(node)?, 3)?)?;
        if unique > DEFAULT_PLAN_BYTES {
            return Err(limit());
        }
    }
    Ok(unique.max(flattened_voice_configuration_bytes(graph).unwrap_or(0)))
}

pub(crate) fn flattened_voice_configuration_bytes(
    graph: &crate::ir::types::GraphIr,
) -> Result<usize> {
    use std::collections::{BTreeMap, BTreeSet};
    fn visit(
        graph: &crate::ir::types::GraphIr,
        id: &str,
        cache: &mut BTreeMap<String, (usize, usize)>,
        visiting: &mut BTreeSet<String>,
    ) -> Result<(usize, usize)> {
        if let Some(value) = cache.get(id) {
            return Ok(*value);
        }
        if visiting.len() >= 256 || !visiting.insert(id.to_owned()) {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "voice graph cycle or depth exceeds 256",
            ));
        }
        let node = graph
            .nodes
            .get(id)
            .ok_or_else(|| EngineError::new("INVALID_IR", "voice configuration node missing"))?;
        let mut bytes = 0;
        let mut sources = usize::from(matches!(
            node.kind.as_str(),
            "oscillator" | "noise" | "impulse"
        ));
        for input in &node.inputs {
            let (input_bytes, input_sources) = visit(graph, input, cache, visiting)?;
            bytes = add(bytes, input_bytes)?;
            sources = add(sources, input_sources)?;
            if bytes > DEFAULT_PLAN_BYTES {
                return Err(limit());
            }
        }
        let copies = if matches!(
            node.kind.as_str(),
            "gain" | "multiply-control" | "voice-envelope"
        ) {
            add(sources.max(1), 1)?
        } else {
            2
        };
        bytes = add(bytes, multiply(node_bytes(node)?, copies)?)?;
        if bytes > DEFAULT_PLAN_BYTES {
            return Err(limit());
        }
        visiting.remove(id);
        cache.insert(id.to_owned(), (bytes, sources));
        Ok((bytes, sources))
    }
    Ok(visit(
        graph,
        &graph.root,
        &mut BTreeMap::new(),
        &mut BTreeSet::new(),
    )?
    .0)
}

pub(crate) fn preflight_json(
    bytes: &[u8],
    budget: Option<crate::audio::playback_cache::InputBudget>,
) -> Result<()> {
    scan_json(bytes, JsonReader::Full(budget)).map(|_| ())
}

// The native metadata worker discards the JSON tree after opening a revision.
// Bound temporary decoding at the default native session size. The file,
// retained snapshot and note expansion each keep their own 64 MiB limit.
const COMPANION_JSON_BYTES: usize = 256 * 1024 * 1024;

pub(crate) fn preflight_companion_json(bytes: &[u8]) -> Result<PlanReservation> {
    let mut snapshot = PlanReservation::default();
    snapshot.reserve(scan_json(bytes, JsonReader::Companion)?)?;
    Ok(snapshot)
}

enum JsonReader {
    Full(Option<crate::audio::playback_cache::InputBudget>),
    Companion,
}

/// Check the full tree before allocation. For a Companion snapshot only,
/// return the reservation excluding the contents of patterns.<id>.events.
/// The caller charges those separately using the typed event representation.
fn scan_json(bytes: &[u8], reader: JsonReader) -> Result<usize> {
    use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
    #[derive(Clone, Copy)]
    enum Field {
        Project,
        Patterns,
        Pattern,
        Events,
        Other,
    }
    struct JsonReservation {
        bytes: usize,
        event_bytes: usize,
        limit: usize,
        budget: Option<crate::audio::playback_cache::InputBudget>,
    }
    impl JsonReservation {
        fn reserve(&mut self, bytes: usize) -> Result<()> {
            let next = add(self.bytes, bytes)?;
            if let Some(budget) = self.budget {
                budget.check(next)?;
            } else if next > self.limit {
                return Err(EngineError {
                    message: format!(
                        "IR JSON reservation exceeds {} MiB",
                        self.limit / (1024 * 1024)
                    ),
                    details: Some(serde_json::json!({
                        "reason": "prepared-json-limit", "reservedBytes": self.bytes,
                        "requestedBytes": bytes, "limitBytes": self.limit,
                    })),
                    ..limit()
                });
            }
            self.bytes = next;
            Ok(())
        }
    }
    struct Sizer<'a> {
        reservation: &'a mut JsonReservation,
        exhausted: &'a mut Option<EngineError>,
        field: Field,
        key: Option<&'a mut Field>,
    }
    impl Sizer<'_> {
        fn charge<E: serde::de::Error>(
            &mut self,
            bytes: Result<usize>,
        ) -> std::result::Result<(), E> {
            bytes
                .and_then(|bytes| self.reservation.reserve(bytes))
                .map_err(|error| {
                    let parse_error = E::custom(&error.message);
                    *self.exhausted = Some(error);
                    parse_error
                })
        }
    }
    impl<'de> DeserializeSeed<'de> for Sizer<'_> {
        type Value = ();
        fn deserialize<D: serde::Deserializer<'de>>(
            mut self,
            deserializer: D,
        ) -> std::result::Result<(), D::Error> {
            self.charge(Ok(if self.key.is_some() { 128 } else { 256 }))?;
            if self.key.is_some() {
                deserializer.deserialize_str(self)
            } else {
                deserializer.deserialize_any(self)
            }
        }
    }
    impl<'de> Visitor<'de> for Sizer<'_> {
        type Value = ();
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("canonical JSON")
        }
        fn visit_bool<E: serde::de::Error>(self, _: bool) -> std::result::Result<(), E> {
            Ok(())
        }
        fn visit_i64<E: serde::de::Error>(self, _: i64) -> std::result::Result<(), E> {
            Ok(())
        }
        fn visit_u64<E: serde::de::Error>(self, _: u64) -> std::result::Result<(), E> {
            Ok(())
        }
        fn visit_f64<E: serde::de::Error>(self, _: f64) -> std::result::Result<(), E> {
            Ok(())
        }
        fn visit_unit<E: serde::de::Error>(self) -> std::result::Result<(), E> {
            Ok(())
        }
        fn visit_str<E: serde::de::Error>(mut self, value: &str) -> std::result::Result<(), E> {
            self.charge(multiply(value.len(), 2))?;
            if let Some(key) = self.key {
                *key = match (self.field, value) {
                    (Field::Project, "patterns") => Field::Patterns,
                    (Field::Patterns, _) => Field::Pattern,
                    (Field::Pattern, "events") => Field::Events,
                    _ => Field::Other,
                };
            }
            Ok(())
        }
        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut sequence: A,
        ) -> std::result::Result<(), A::Error> {
            let before = self.reservation.bytes;
            while sequence
                .next_element_seed(Sizer {
                    reservation: self.reservation,
                    exhausted: self.exhausted,
                    field: Field::Other,
                    key: None,
                })?
                .is_some()
            {}
            if matches!(self.field, Field::Events) {
                // Array children always reset to Other, so the ranges are
                // disjoint and their sum cannot exceed the checked total.
                self.reservation.event_bytes += self.reservation.bytes - before;
            }
            Ok(())
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<(), A::Error> {
            let mut field = Field::Other;
            while map
                .next_key_seed(Sizer {
                    reservation: self.reservation,
                    exhausted: self.exhausted,
                    field: self.field,
                    key: Some(&mut field),
                })?
                .is_some()
            {
                map.next_value_seed(Sizer {
                    reservation: self.reservation,
                    exhausted: self.exhausted,
                    field,
                    key: None,
                })?;
            }
            Ok(())
        }
    }
    let (field, limit, budget) = match reader {
        JsonReader::Full(budget) => (Field::Other, DEFAULT_PLAN_BYTES, budget),
        JsonReader::Companion => (Field::Project, COMPANION_JSON_BYTES, None),
    };
    let mut reservation = JsonReservation {
        bytes: 0,
        event_bytes: 0,
        limit,
        budget,
    };
    let mut exhausted = None;
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let result = Sizer {
        reservation: &mut reservation,
        exhausted: &mut exhausted,
        field,
        key: None,
    }
    .deserialize(&mut deserializer);
    if let Some(error) = exhausted {
        return Err(error);
    }
    result?;
    deserializer.end()?;
    Ok(reservation.bytes - reservation.event_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::playback_cache::SharedPlaybackCache;

    #[test]
    fn live_plans_share_the_lease_with_state_assets_and_the_playing_take() {
        let mut assets = SharedPlaybackCache::default();
        let mib = 1024 * 1024;
        assets.begin_session(128 * mib, 32 * mib).unwrap();
        let _pending = assets.reserve_audio("sample".into(), mib, 2).unwrap();
        let mut plan = PlanReservation::for_session(assets);
        plan.reserve_state(8 * mib).unwrap();
        plan.reserve(80 * mib).unwrap();
        let error = plan.reserve(1).unwrap_err();
        let details = error.details.unwrap();
        assert_eq!(details["reason"], "session-state-limit");
        assert_eq!(details["limitBytes"], 128 * mib);
        assert_eq!(details["activeBytes"], 32 * mib);
        assert_eq!(details["preparedPcmBytes"], 8 * mib);
        assert_eq!(details["preparingBytes"], 88 * mib + 1);
        assert_eq!(plan.bytes(), 80 * mib);
        assert!(plan.reserve_state(1).is_err());
        plan.set_state(7 * mib).unwrap();
        plan.reserve(mib).unwrap();
        assert!(plan.reserve(usize::MAX).is_err());
    }

    #[test]
    fn companion_preflight_separates_only_pattern_event_contents() {
        let score = serde_json::json!({
            "patterns": {
                "one": {"events": [{"parameters": {"values": {"events": [1, 2]}}}]},
                "two": {"events": [1, 2, 3]},
            },
            "other": {"patterns": {"three": {"events": [4, 5]}}},
            "events": [6],
        });
        let mut retained = score.clone();
        retained["patterns"]["one"]["events"] = serde_json::json!([]);
        retained["patterns"]["two"]["events"] = serde_json::json!([]);
        let bytes = serde_json::to_vec(&score).unwrap();
        let snapshot = preflight_companion_json(&bytes).unwrap();
        assert_eq!(snapshot.bytes(), value_bytes(&retained).unwrap());
        assert_eq!(
            scan_json(&bytes, JsonReader::Full(None)).unwrap(),
            value_bytes(&score).unwrap()
        );

        let oversized = format!(
            r#"{{"events":[{}0]}}"#,
            "0,".repeat(DEFAULT_PLAN_BYTES / 256)
        );
        let error = preflight_companion_json(oversized.as_bytes())
            .err()
            .unwrap();
        assert_eq!(error.details.unwrap()["reason"], "prepared-plan-limit");
        let oversized = format!(
            r#"{{"patterns":{{"one":{{"events":[{}0]}}}}}}"#,
            "0,".repeat(COMPANION_JSON_BYTES / 256)
        );
        let error = preflight_companion_json(oversized.as_bytes())
            .err()
            .unwrap();
        let details = error.details.unwrap();
        assert_eq!(details["reason"], "prepared-json-limit");
        assert_eq!(details["limitBytes"], COMPANION_JSON_BYTES);
    }

    #[test]
    fn live_json_preflight_uses_available_headroom_without_charging_the_final_plan_twice() {
        let mut assets = SharedPlaybackCache::default();
        assets.begin_session(4096, 0).unwrap();
        let _pending = assets.reserve_audio("sample".into(), 128, 2).unwrap();
        let input = assets.begin_session(4096, 2560).unwrap();
        assert_eq!(input.available(), 512);
        preflight_json(b"[1]", Some(input)).unwrap();
        let error = preflight_json(b"[1,2]", Some(input)).unwrap_err();
        let details = error.details.unwrap();
        assert_eq!(details["reason"], "session-state-limit");
        assert_eq!(details["requestedBytes"], 4352);
        assert_eq!(details["preparingBytes"], 768);
        PlanReservation::for_session(assets).reserve(512).unwrap();
    }

    #[test]
    fn preparation_reservations_are_aggregate_checked_and_transactional() {
        let mut plan = PlanReservation::default();
        plan.reserve(DEFAULT_PLAN_BYTES - 4096).unwrap();
        plan.reserve(4096).unwrap();
        let error = plan.reserve(1).unwrap_err();
        assert_eq!(error.code, "RESOURCE_LIMIT");
        let details = error.details.unwrap();
        assert_eq!(details["reason"], "prepared-plan-limit");
        assert_eq!(details["requestedBytes"], 1);
        assert_eq!(details["reservedBytes"], DEFAULT_PLAN_BYTES);
        assert_eq!(plan.bytes(), DEFAULT_PLAN_BYTES);
        assert_eq!(plan.reserve(usize::MAX).unwrap_err().code, "RESOURCE_LIMIT");
        assert_eq!(multiply(usize::MAX, 2).unwrap_err().code, "RESOURCE_LIMIT");
        assert_eq!(preflight_json(b"[}", None).unwrap_err().code, "INVALID_IR");
        preflight_json(
            r#"{"text":"escaped\nUnicode λ", "values":[null,true,-1,2,3.5]}"#.as_bytes(),
            None,
        )
        .unwrap();
        let oversized = format!("[{}0]", "0,".repeat(DEFAULT_PLAN_BYTES / 256));
        let error = preflight_json(oversized.as_bytes(), None).unwrap_err();
        assert_eq!(error.code, "RESOURCE_LIMIT");
        assert_eq!(error.details.unwrap()["reason"], "prepared-json-limit");
        let assets = SharedPlaybackCache::default();
        let input = assets.begin_session(DEFAULT_PLAN_BYTES + 512, 0).unwrap();
        preflight_json(oversized.as_bytes(), Some(input)).unwrap();
        assert!(value_bytes(&serde_json::json!({"points": [1, 2, 3]})).unwrap() > 1024);
    }
}
