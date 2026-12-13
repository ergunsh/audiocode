//! Immutable control stream configuration and fixed per-scope runtime slots.
//! Voice templates may share a Plan; each voice/parameter owns a distinct State.
use super::stochastic::{self, Interpolation, Walk, WalkCheckpoint};
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_STREAMS: usize = 256;

#[derive(Clone, Copy)]
enum Kind {
    Unipolar,
    Bipolar,
    Hold,
    Walk(f64),
}

struct Stream {
    hash: Arc<str>,
    id: Arc<str>,
    local_seed: Option<i64>,
    voice: bool,
    kind: Kind,
    interpolation: Interpolation,
}

pub(crate) struct Plan {
    streams: Vec<Stream>,
    phases: Vec<(String, bool)>,
}

pub(crate) fn is_stochastic(kind: &str) -> bool {
    matches!(
        kind,
        "random-unipolar" | "random-bipolar" | "sample-hold" | "random-walk"
    )
}

/// Inspect parameter envelopes without treating arbitrary object fields as control roots.
/// Control tree bounds have already been independently checked by IR admission.
pub(crate) fn contains(parameters: &serde_json::Value) -> bool {
    match parameters {
        serde_json::Value::Object(fields) => {
            fields
                .get("type")
                .and_then(|v| v.as_str())
                .is_some_and(|kind| is_stochastic(kind) || kind == "lfo-rate")
                || fields.values().any(contains)
        }
        serde_json::Value::Array(items) => items.iter().any(contains),
        _ => false,
    }
}

/// Only inherited stochastic leaves consume the render seed. Local seeds are
/// complete overrides, including inside route/effect-only projects.
pub(crate) fn consumes_root_seed(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(fields) => {
            (fields
                .get("type")
                .and_then(|v| v.as_str())
                .is_some_and(is_stochastic)
                && fields
                    .get("parameters")
                    .and_then(|v| v.get("seed"))
                    .is_some_and(|v| v.is_null()))
                || fields.values().any(consumes_root_seed)
        }
        serde_json::Value::Array(items) => items.iter().any(consumes_root_seed),
        _ => false,
    }
}

impl Plan {
    pub(crate) fn from_parameters(parameters: &serde_json::Value) -> Result<Arc<Self>> {
        fn collect(value: &serde_json::Value, roots: &mut Vec<ControlIr>) -> Result<()> {
            match value {
                serde_json::Value::Object(fields) => {
                    if fields.get("kind").and_then(|v| v.as_str()) == Some("control-v1") {
                        roots.push(serde_json::from_value(
                            fields.get("control").cloned().ok_or_else(|| {
                                EngineError::new("INVALID_CONTROL", "missing control payload")
                            })?,
                        )?);
                    } else {
                        for value in fields.values() {
                            collect(value, roots)?;
                        }
                    }
                }
                serde_json::Value::Array(items) => {
                    for value in items {
                        collect(value, roots)?;
                    }
                }
                _ => {}
            }
            Ok(())
        }
        let mut roots = Vec::new();
        collect(parameters, &mut roots)?;
        Self::prepare(roots.iter())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.streams.is_empty() && self.phases.is_empty()
    }

    /// Includes conservative JSON snapshot storage, independently of capturing one.
    pub(crate) fn checkpoint_bytes_bound(&self) -> usize {
        if self.is_empty() {
            0
        } else {
            self.streams.len() * 512 + self.phases.len() * 4096 + 256
        }
    }

    pub(crate) fn prepare<'a>(roots: impl IntoIterator<Item = &'a ControlIr>) -> Result<Arc<Self>> {
        let mut streams = BTreeMap::new();
        let mut phases = BTreeMap::new();
        let mut visited = 0usize;
        fn visit(
            control: &ControlIr,
            streams: &mut BTreeMap<String, Stream>,
            phases: &mut BTreeMap<String, bool>,
            visited: &mut usize,
        ) -> Result<()> {
            *visited += 1;
            if *visited > 4096 || streams.len() + phases.len() > MAX_STREAMS {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "stochastic control plan exceeds bounded traversal or stream slots",
                ));
            }
            if control.kind == "lfo-rate" {
                phases.insert(control.structural_hash.clone(), control.scope == "voice");
            }
            if is_stochastic(&control.kind) {
                if streams.len() == MAX_STREAMS && !streams.contains_key(&control.structural_hash) {
                    return Err(EngineError::new(
                        "RESOURCE_LIMIT",
                        "stochastic control plan exceeds 256 stream slots",
                    ));
                }
                let p = &control.parameters;
                let fail = || {
                    EngineError::new(
                        "INVALID_CONTROL",
                        "invalid stochastic control configuration",
                    )
                };
                let id = p
                    .get("randomStreamId")
                    .and_then(|v| v.as_str())
                    .filter(|v| !v.is_empty() && v.len() <= 128)
                    .ok_or_else(fail)?;
                let local_seed = match p.get("seed") {
                    Some(serde_json::Value::Null) => None,
                    Some(v) => Some(
                        v.as_i64()
                            .filter(|v| v.unsigned_abs() <= 9_007_199_254_740_991)
                            .ok_or_else(fail)?,
                    ),
                    None => return Err(fail()),
                };
                let kind = match control.kind.as_str() {
                    "random-unipolar" => Kind::Unipolar,
                    "random-bipolar" => Kind::Bipolar,
                    "sample-hold" => Kind::Hold,
                    "random-walk" => {
                        let step = p
                            .get("step")
                            .and_then(crate::value::unit_or_number)
                            .ok_or_else(fail)?;
                        Walk::new(0, step)?;
                        Kind::Walk(step)
                    }
                    _ => unreachable!(),
                };
                let interpolation = match p
                    .get("interpolation")
                    .and_then(|v| v.as_str())
                    .unwrap_or("step")
                {
                    "step" => Interpolation::Step,
                    "linear" => Interpolation::Linear,
                    "smooth" => Interpolation::Smooth,
                    _ => return Err(fail()),
                };
                streams
                    .entry(control.structural_hash.clone())
                    .or_insert_with(|| Stream {
                        hash: Arc::from(control.structural_hash.as_str()),
                        id: Arc::from(id),
                        local_seed,
                        voice: control.scope == "voice",
                        kind,
                        interpolation,
                    });
            }
            for input in &control.inputs {
                visit(input, streams, phases, visited)?;
            }
            Ok(())
        }
        for control in roots {
            visit(control, &mut streams, &mut phases, &mut visited)?;
        }
        if streams.len() + phases.len() > MAX_STREAMS {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "stochastic control plan exceeds 256 stream slots",
            ));
        }
        Ok(Arc::new(Self {
            streams: streams.into_values().collect(),
            phases: phases.into_iter().collect(),
        }))
    }

    pub(crate) fn state_bytes(&self) -> Result<usize> {
        if self.is_empty() {
            return Ok(0);
        }
        // Charge immutable configuration as well as recurrence slots. Shared
        // voice plans are conservatively charged per owner; Arc sharing may save
        // memory but must never make the admission estimate too small.
        self.streams.iter().try_fold(
            128usize + self.phases.len() * (std::mem::size_of::<PhaseSlot>() + 256),
            |bytes, stream| {
                bytes
                    .checked_add(std::mem::size_of::<Slot>() + std::mem::size_of::<Stream>() + 64)
                    .and_then(|v| v.checked_add(stream.hash.len()))
                    .and_then(|v| v.checked_add(stream.id.len()))
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "stochastic state size overflow")
                    })
            },
        )
    }
}

#[derive(Clone)]
struct Slot {
    seed: u64,
    bound: bool,
    walk: Option<Walk>,
}

#[derive(Clone)]
struct PhaseSlot {
    value: RefCell<super::phase::Phase>,
    bound: bool,
}

#[derive(Clone)]
pub(crate) struct State {
    plan: Arc<Plan>,
    root_seed: i64,
    slots: RefCell<Vec<Slot>>,
    phases: Vec<PhaseSlot>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Checkpoint {
    version: u8,
    slots: Vec<SavedSlot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    phases: Vec<SavedPhase>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedSlot {
    hash: String,
    seed: u64,
    bound: bool,
    walk: Option<WalkCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedPhase {
    hash: String,
    bound: bool,
    value: super::phase::Checkpoint,
}

impl State {
    pub(crate) fn new(plan: Arc<Plan>, root_seed: i64) -> Result<Self> {
        let slots = plan
            .streams
            .iter()
            .map(|stream| {
                let seed = stochastic::stream_seed(root_seed, stream.local_seed, &stream.id, None);
                Ok(Slot {
                    seed,
                    bound: !stream.voice,
                    walk: match stream.kind {
                        Kind::Walk(step) => Some(Walk::new(seed, step)?),
                        _ => None,
                    },
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let phases = plan
            .phases
            .iter()
            .map(|(_, voice)| PhaseSlot {
                value: RefCell::new(super::phase::Phase::new(0)),
                bound: !*voice,
            })
            .collect();
        Ok(Self {
            plan,
            root_seed,
            phases,
            slots: RefCell::new(slots),
        })
    }

    pub(crate) fn has_voice_streams(&self) -> bool {
        self.plan.streams.iter().any(|stream| stream.voice)
            || self.plan.phases.iter().any(|(_, voice)| *voice)
    }
    pub(crate) fn compatible_configuration(&self, other: &Self) -> bool {
        self.plan.phases == other.plan.phases
            && self.plan.streams.len() == other.plan.streams.len()
            && self
                .plan
                .streams
                .iter()
                .zip(&other.plan.streams)
                .all(|(a, b)| {
                    a.hash == b.hash
                        && stochastic::stream_seed(self.root_seed, a.local_seed, &a.id, None)
                            == stochastic::stream_seed(other.root_seed, b.local_seed, &b.id, None)
                })
    }

    pub(crate) fn reset(&mut self) -> Result<()> {
        for slot in &mut self.phases {
            let phase = slot.value.get_mut();
            *phase = super::phase::Phase::new(phase.origin());
        }

        for (stream, slot) in self.plan.streams.iter().zip(self.slots.get_mut()) {
            if let Kind::Walk(step) = stream.kind {
                slot.walk = Some(Walk::new(slot.seed, step)?);
            }
        }
        Ok(())
    }

    pub(crate) fn state_bytes(&self) -> Result<usize> {
        self.plan.state_bytes()
    }
    pub(crate) fn checkpoint_bytes_bound(&self) -> usize {
        self.plan.checkpoint_bytes_bound()
    }

    /// Run at NoteOn, before any voice-constant random parameters are evaluated.
    /// Slots/storage already exist. A slot number is never part of the seed.
    pub(crate) fn bind_note(&mut self, note: &str, start_frame: u64) -> Result<()> {
        if note.is_empty() {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "stochastic voice requires stable note identity",
            ));
        }
        for ((_, voice), slot) in self.plan.phases.iter().zip(&mut self.phases) {
            if *voice {
                *slot.value.get_mut() = super::phase::Phase::new(start_frame);
                slot.bound = true;
            }
        }
        for (stream, slot) in self.plan.streams.iter().zip(self.slots.get_mut()) {
            let seed = stochastic::stream_seed(
                self.root_seed,
                stream.local_seed,
                &stream.id,
                stream.voice.then_some(note),
            );
            // Project caches retain absolute progress across NoteOn/slot reuse.
            // Only a voice stream changes identity and restarts its recurrence.
            if (stream.voice || !slot.bound || slot.seed != seed)
                && let Kind::Walk(step) = stream.kind
            {
                slot.walk = Some(Walk::new(seed, step)?);
            }
            slot.seed = seed;
            slot.bound = true;
        }
        Ok(())
    }

    pub(crate) fn phase(
        &self,
        control: &ControlIr,
        rate: u32,
        frame: u64,
        voice: Option<super::control::VoiceControlState<'_>>,
    ) -> Result<f64> {
        let index = self
            .plan
            .phases
            .binary_search_by(|(hash, _)| hash.as_str().cmp(&control.structural_hash))
            .map_err(|_| {
                EngineError::new(
                    "UNBOUND_CONTROL_STATE",
                    "LFO rate requires prepared phase ownership",
                )
            })?;
        let slot = &self.phases[index];
        if !slot.bound {
            return Err(EngineError::new(
                "UNBOUND_VOICE_CONTROL",
                "LFO phase has no bound NoteOn",
            ));
        }
        let mut phase = *slot.value.borrow();
        let result = phase.at(frame, |sample| {
            let rate_control = control
                .inputs
                .first()
                .ok_or_else(|| EngineError::new("INVALID_CONTROL", "LFO rate input missing"))?;
            let value = super::control::evaluate_in(rate_control, rate, sample, voice, Some(self))?;
            if value <= 0.0 {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "LFO rate must stay positive",
                ));
            }
            if rate_control.unit == "hz" {
                Ok(value / rate as f64)
            } else {
                let clock = control.clock.as_ref().ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "musical LFO rate lacks clock")
                })?;
                let bars = rate_control.unit == "bars";
                Ok((clock.coordinate(sample + 1, rate, bars)
                    - clock.coordinate(sample, rate, bars))
                    / value)
            }
        })?;
        *slot.value.borrow_mut() = phase;
        Ok(result)
    }

    pub(crate) fn sample(&self, control: &ControlIr, interval: u64, fraction: f64) -> Result<f64> {
        let index = self
            .plan
            .streams
            .binary_search_by(|entry| entry.hash.as_ref().cmp(&control.structural_hash))
            .map_err(|_| {
                EngineError::new(
                    "UNBOUND_SEEDED_CONTROL",
                    "stochastic control has no prepared scope slot",
                )
            })?;
        let stream = &self.plan.streams[index];
        let mut slots = self.slots.borrow_mut();
        let slot = &mut slots[index];
        if !slot.bound {
            return Err(EngineError::new(
                "UNBOUND_VOICE_CONTROL",
                "stochastic voice control has no note identity",
            ));
        }
        match stream.kind {
            Kind::Unipolar => Ok(stochastic::unipolar(slot.seed, 0)),
            Kind::Bipolar => Ok(stochastic::bipolar(slot.seed, 0)),
            Kind::Hold => {
                stochastic::sample_hold(slot.seed, interval, fraction, stream.interpolation)
            }
            Kind::Walk(_) => slot.walk.as_mut().expect("prepared walk slot").sample(
                interval,
                fraction,
                stream.interpolation,
            ),
        }
    }

    pub(crate) fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            version: 1,
            phases: self
                .plan
                .phases
                .iter()
                .zip(&self.phases)
                .map(|((hash, _), slot)| SavedPhase {
                    hash: hash.clone(),
                    bound: slot.bound,
                    value: slot.value.borrow().checkpoint(),
                })
                .collect(),
            slots: self
                .plan
                .streams
                .iter()
                .zip(self.slots.borrow().iter())
                .map(|(stream, slot)| SavedSlot {
                    hash: stream.hash.to_string(),
                    seed: slot.seed,
                    bound: slot.bound,
                    walk: slot.walk.as_ref().map(Walk::checkpoint),
                })
                .collect(),
        }
    }

    pub(crate) fn restore(&mut self, saved: Checkpoint) -> Result<()> {
        let fail = || {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "stochastic scope configuration differs",
            )
        };
        if saved.version != 1
            || saved.slots.len() != self.plan.streams.len()
            || saved.phases.len() != self.plan.phases.len()
        {
            return Err(fail());
        }
        for (((hash, _), slot), candidate) in
            self.plan.phases.iter().zip(&self.phases).zip(&saved.phases)
        {
            if &candidate.hash != hash || candidate.bound != slot.bound {
                return Err(fail());
            }
            let mut phase = *slot.value.borrow();
            phase.restore(&candidate.value)?;
        }
        // Validate the entire candidate before mutating any live slot. Each
        // walk check uses a stack clone, avoiding a second owned slot vector.
        for ((stream, slot), candidate) in self
            .plan
            .streams
            .iter()
            .zip(self.slots.get_mut().iter())
            .zip(&saved.slots)
        {
            if candidate.hash != stream.hash.as_ref()
                || candidate.seed != slot.seed
                || candidate.bound != slot.bound
            {
                return Err(fail());
            }
            match (&slot.walk, candidate.walk) {
                (Some(walk), Some(saved)) => walk.clone().restore(saved)?,
                (None, None) => {}
                _ => return Err(fail()),
            }
        }
        for (slot, candidate) in self.phases.iter_mut().zip(saved.phases) {
            slot.value.get_mut().restore(&candidate.value)?;
        }
        for (slot, candidate) in self.slots.get_mut().iter_mut().zip(saved.slots) {
            if let (Some(walk), Some(saved)) = (&mut slot.walk, candidate.walk) {
                walk.restore(saved)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::control::control_json;
    use serde_json::json;

    fn control(kind: &str, scope: &str, stream: &str, seed: Option<i64>) -> ControlIr {
        let mut parameters =
            json!({"randomStreamId":stream,"seed":seed,"algorithm":"stochastic-control-v1"});
        if matches!(kind, "random-walk" | "sample-hold") {
            parameters["rate"] = json!({"unit":"hz","value":2.0});
            parameters["interpolation"] = json!("smooth");
        }
        if kind == "random-walk" {
            parameters["step"] = json!({"unit":"norm","value":0.25});
        }
        serde_json::from_value(control_json(
            kind,
            if kind == "random-unipolar" {
                "norm"
            } else {
                "bipolar"
            },
            scope,
            parameters,
            vec![],
        ))
        .unwrap()
    }

    #[test]
    fn scopes_share_or_split_streams_by_note_identity_and_local_seed() {
        let shared = control("sample-hold", "project", "motion", None);
        let independent = control("sample-hold", "voice", "motion", None);
        let local = control("random-bipolar", "voice", "motion", Some(8));
        let plan = Plan::prepare([&shared, &independent, &local]).unwrap();
        assert!(plan.state_bytes().unwrap() > 0);
        let mut a = State::new(plan.clone(), 17).unwrap();
        assert_eq!(
            a.sample(&independent, 0, 0.0).unwrap_err().code,
            "UNBOUND_VOICE_CONTROL"
        );
        a.bind_note("a", 0).unwrap();
        let mut b = State::new(plan.clone(), 17).unwrap();
        b.bind_note("b", 0).unwrap();
        let mut moved = State::new(plan.clone(), 17).unwrap();
        moved.bind_note("a", 0).unwrap();
        let mut changed = State::new(plan, 18).unwrap();
        changed.bind_note("a", 0).unwrap();
        for (interval, fraction) in [(0, 0.0), (200, 0.4), (7, 0.9)] {
            assert_eq!(
                a.sample(&shared, interval, fraction).unwrap().to_bits(),
                b.sample(&shared, interval, fraction).unwrap().to_bits()
            );
            assert_ne!(
                a.sample(&independent, interval, fraction).unwrap(),
                b.sample(&independent, interval, fraction).unwrap()
            );
            assert_eq!(
                a.sample(&independent, interval, fraction)
                    .unwrap()
                    .to_bits(),
                moved
                    .sample(&independent, interval, fraction)
                    .unwrap()
                    .to_bits()
            );
            assert_ne!(
                a.sample(&shared, interval, fraction).unwrap(),
                changed.sample(&shared, interval, fraction).unwrap()
            );
            assert_eq!(
                a.sample(&local, interval, fraction).unwrap().to_bits(),
                changed
                    .sample(&local, interval, fraction)
                    .unwrap()
                    .to_bits()
            );
        }
    }

    #[test]
    fn independent_walk_slots_restore_atomically_and_reconstruct_query_order() {
        let a = control("random-walk", "voice", "a", None);
        let b = control("random-walk", "voice", "b", None);
        let plan = Plan::prepare([&a, &b, &a]).unwrap();
        assert_eq!(plan.streams.len(), 2);
        let mut original = State::new(plan.clone(), 8).unwrap();
        original.bind_note("note", 0).unwrap();
        original.sample(&a, 301, 0.4).unwrap();
        original.sample(&b, 89, 0.1).unwrap();
        let saved = original.checkpoint();
        let mut restored = State::new(plan, 8).unwrap();
        restored.bind_note("note", 0).unwrap();
        restored.restore(saved).unwrap();
        for (interval, fraction) in [(700, 0.7), (0, 0.0), (14, 0.5), (1000, 0.9)] {
            for control in [&a, &b] {
                assert_eq!(
                    original
                        .sample(control, interval, fraction)
                        .unwrap()
                        .to_bits(),
                    restored
                        .sample(control, interval, fraction)
                        .unwrap()
                        .to_bits()
                );
            }
        }
        let before = serde_json::to_value(restored.checkpoint()).unwrap();
        let mut forged = before.clone();
        forged["slots"][1]["seed"] = json!(0);
        assert_eq!(
            restored
                .restore(serde_json::from_value(forged).unwrap())
                .unwrap_err()
                .code,
            "INVALID_CHECKPOINT"
        );
        assert_eq!(serde_json::to_value(restored.checkpoint()).unwrap(), before);
        restored.bind_note("other-note", 0).unwrap();
        assert_eq!(
            restored.restore(original.checkpoint()).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
    }

    #[test]
    fn stream_plan_is_bounded_before_allocating_runtime_slots() {
        let empty = Plan::prepare([]).unwrap();
        assert_eq!(empty.state_bytes().unwrap(), 0);
        let controls = (0..257)
            .map(|i| control("random-walk", "project", &format!("stream-{i}"), None))
            .collect::<Vec<_>>();
        assert!(matches!(Plan::prepare(controls.iter()),Err(e) if e.code=="RESOURCE_LIMIT"));
        let plan = Plan::prepare(controls[..256].iter()).unwrap();
        assert_eq!(plan.streams.len(), 256);
        assert!(
            plan.state_bytes().unwrap()
                > 256 * (std::mem::size_of::<Slot>() + std::mem::size_of::<Stream>()) + 128
        );
    }
}
