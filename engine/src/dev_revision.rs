//! One latest-wins preparation owner. Complete candidates never queue behind
//! each other; obsolete owners retire before the next preparation starts.
use super::*;
use crate::audio::playback_cache::SharedPlaybackCache;
use std::sync::Condvar;

pub(super) fn fader_compatibility_hash(project: &mut Value) -> Result<String> {
    // Called only after native validation. Consume the temporary
    // JSON's faders; do not clone the complete IR to compute another identity.
    if let Some(buses) = project.get_mut("buses").and_then(Value::as_object_mut) {
        for bus in buses.values_mut() {
            if let Some(bus) = bus.as_object_mut() {
                bus.remove("gainDb");
                bus.remove("pan");
            }
        }
    }
    crate::ir::canonical::project_digest(project)
}

// Compare the entire validated score with only the literal values (and their
// derived effect hashes) masked. Preserve automation, ranges, bytecode, IDs,
// faders and topology. Restore the JSON before the other migration checks.
pub(super) fn parameter_compatibility_hash(project: &mut Value) -> Result<Option<String>> {
    let Some(effects) = project.get_mut("effects").and_then(Value::as_object_mut) else {
        return Ok(None);
    };
    let mut masked = Vec::new();
    for (id, effect) in effects {
        if effect["type"] != "wasm-v1" {
            continue;
        }
        let hash = effect["structuralHash"].take();
        let mut values = Vec::new();
        if let Some(params) = effect["parameters"].as_array_mut() {
            for (i, p) in params.iter_mut().enumerate() {
                if p["value"]["value"].is_number() && p["value"]["unit"].is_string() {
                    values.push((i, p["value"]["value"].take()));
                }
            }
        }
        masked.push((id.clone(), hash, values));
    }
    if masked.is_empty() {
        return Ok(None);
    }
    let result = crate::ir::canonical::project_digest(project);
    for (id, hash, values) in masked {
        let effect = &mut project["effects"][id];
        effect["structuralHash"] = hash;
        for (i, value) in values {
            effect["parameters"][i]["value"]["value"] = value;
        }
    }
    result.map(Some)
}

pub(super) fn note_compatibility_hash(project: &mut Value) -> Result<String> {
    if let Some(patterns) = project.get_mut("patterns").and_then(Value::as_object_mut) {
        for pattern in patterns.values_mut() {
            if let Some(pattern) = pattern.as_object_mut() {
                pattern.remove("events");
            }
        }
    }
    fader_compatibility_hash(project)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum EditMode {
    Source,
    Canvas,
    ResponsiveCanvas,
}

pub(super) struct Request {
    pub generation: u64,
    pub active_bytes: usize,
    pub project_hash: String,
    pub ir: String,
    pub options: String,
    pub target: String,
}

#[derive(Default)]
struct Slot {
    latest: u64,
    requested: Option<Request>,
    result: Option<Result<SourceSession>>,
    retired: Option<SourceSession>,
    closed: bool,
}

pub(super) struct Preparation {
    slot: Arc<(Mutex<Slot>, Condvar)>,
}

impl Preparation {
    pub fn new(options: BTreeMap<String, String>, assets: SharedPlaybackCache) -> Result<Self> {
        let slot = Arc::new((Mutex::new(Slot::default()), Condvar::new()));
        let worker_slot = Arc::clone(&slot);
        thread::Builder::new()
            .name("audio-candidate".into())
            .spawn(move || {
                let (lock, wake) = &*worker_slot;
                loop {
                    let mut state = lock.lock().expect("candidate lock poisoned");
                    while !state.closed && state.requested.is_none() && state.retired.is_none() {
                        state = wake.wait(state).expect("candidate lock poisoned");
                    }
                    let retired = state.retired.take();
                    if state.closed {
                        break;
                    }
                    let request = state.requested.take();
                    drop(state);
                    drop(retired);
                    let reclaimed = assets.retire_unreferenced();
                    let Some(request) = request else {
                        continue;
                    };
                    let mut config = options.clone();
                    config.insert("--ir".into(), request.ir);
                    config.insert("--options".into(), request.options);
                    config.insert("--target".into(), request.target);
                    // A newer save may arrive during validation, scheduling or
                    // route compilation. Yield at the boundaries between those
                    // phases without holding the command lock during any work.
                    let check_current = || {
                        let state = lock.lock().expect("candidate lock poisoned");
                        if state.closed || state.latest != request.generation {
                            return Err(EngineError::new(
                                "STALE_REVISION",
                                "candidate was superseded",
                            ));
                        }
                        Ok(())
                    };
                    let result = reclaimed
                        .and_then(|_| {
                            SourceSession::open_prepared(
                                config,
                                assets.clone(),
                                request.active_bytes,
                                &check_current,
                            )
                        })
                        .and_then(|candidate| {
                            if candidate.project_hash != request.project_hash {
                                Err(EngineError::new(
                                    "INVALID_REVISION",
                                    "candidate project hash differs from validated IR",
                                ))
                            } else {
                                Ok(candidate)
                            }
                        });
                    let mut state = lock.lock().expect("candidate lock poisoned");
                    if !state.closed && state.latest == request.generation {
                        state.result = Some(result);
                        drop(state);
                    } else {
                        // This worker is the sole builder. Retire the obsolete
                        // owner before looping, without blocking new requests.
                        drop(state);
                        drop(result);
                    }
                    let _ = assets.retire_unreferenced();
                }
            })
            .map_err(|_| EngineError::new("RESOURCE_LIMIT", "cannot start candidate worker"))?;
        Ok(Self { slot })
    }

    pub fn request(&self, request: Request) -> Result<()> {
        let (lock, wake) = &*self.slot;
        let mut state = lock.lock().expect("candidate lock poisoned");
        if request.generation <= state.latest {
            return Err(EngineError::new(
                "STALE_REVISION",
                "candidate generation must increase",
            ));
        }
        // A retired active plan is consumed by the worker before preparing a
        // replacement. A ready candidate cannot coexist with that retired plan.
        if let Some(Ok(candidate)) = state.result.take() {
            debug_assert!(state.retired.is_none());
            state.retired = Some(candidate);
        }
        state.latest = request.generation;
        state.requested = Some(request);
        wake.notify_one();
        Ok(())
    }

    pub fn status(&self, generation: u64, active_bytes: usize) -> Result<Value> {
        let state = self.slot.0.lock().expect("candidate lock poisoned");
        if generation != state.latest {
            return Err(EngineError::new(
                "STALE_REVISION",
                "candidate was superseded",
            ));
        }
        Ok(match &state.result {
            Some(Ok(candidate)) => {
                json!({"state":"ready", "candidate": candidate.opened_with_active(active_bytes)})
            }
            Some(Err(error)) => json!({"state":"failed", "error":{
                "code":error.code,"message":error.message,"details":error.details}}),
            None => json!({"state":"preparing"}),
        })
    }

    pub fn apply(
        &self,
        active: &mut SourceSession,
        generation: u64,
        application_frame: Option<usize>,
        mode: EditMode,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<Value> {
        let (lock, wake) = &*self.slot;
        let mut state = lock.lock().expect("candidate lock poisoned");
        if state.latest != generation {
            return Err(EngineError::new(
                "STALE_REVISION",
                "candidate was superseded",
            ));
        }
        let mut candidate = state.result.take().ok_or_else(|| {
            EngineError::new("REVISION_NOT_READY", "candidate is still preparing")
        })??;
        let applied = active.apply_candidate(
            &mut candidate,
            generation,
            application_frame,
            mode,
            request_id,
            cancelled,
        );
        debug_assert!(state.retired.is_none());
        state.retired = Some(candidate);
        wake.notify_one();
        applied
    }
}

impl Drop for Preparation {
    fn drop(&mut self) {
        let (lock, wake) = &*self.slot;
        let mut state = lock.lock().expect("candidate lock poisoned");
        state.closed = true;
        state.requested = None;
        wake.notify_one();
    }
}

impl SourceSession {
    pub(super) fn apply_candidate(
        &mut self,
        candidate: &mut Self,
        generation: u64,
        application_frame: Option<usize>,
        mode: EditMode,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<Value> {
        if self.sample_rate != candidate.sample_rate
            || self.seed != candidate.seed
            || self.profile_hash != candidate.profile_hash
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "candidate playback configuration differs",
            ));
        }
        let mix_generation = self.mix_generation;
        let previous_cursor = self.cursor;
        let application_frame = application_frame.unwrap_or(previous_cursor);
        let transport_rebased = application_frame != previous_cursor;
        if application_frame >= candidate.duration_frames
            && self.project_hash != candidate.project_hash
        {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "candidate ends before application frame",
            ));
        }
        let mut classification = if transport_rebased {
            "initialize-group"
        } else if self.project_hash == candidate.project_hash {
            "no-op"
        } else if self.parameter_compatibility_hash.is_some()
            && self.parameter_compatibility_hash == candidate.parameter_compatibility_hash
            && self.route_latency_frames() == candidate.route_latency_frames()
        {
            "parameters"
        } else if self.fader_compatibility_hash == candidate.fader_compatibility_hash
            && self.route_latency_frames() == candidate.route_latency_frames()
        {
            "fader"
        } else if self.note_compatibility_hash == candidate.note_compatibility_hash
            && self.route_latency_frames() == candidate.route_latency_frames()
            && !matches!(self.backend, SourceBackend::Graph(_))
        {
            // A Canvas gesture auditions the new setting at this instant.
            // Prospective migration alone would retire a changed chord and
            // leave it silent until its next onset. Use the existing bounded
            // indexed initialization on the candidate, before the swap.
            if mode != EditMode::Source {
                "initialize-group"
            } else {
                "notes"
            }
        } else if self.clip_compatibility_hash.is_some()
            && self.clip_compatibility_hash == candidate.clip_compatibility_hash
            && self.route_latency_frames() == candidate.route_latency_frames()
        {
            "timeline"
        } else {
            "initialize-group"
        };
        // Retained-owner adoption requires the same source control points. An
        // inventory change is a structural group initialization, preserving the
        // remaining exact targets through candidate-only reconciliation.
        if matches!(
            classification,
            "parameters" | "fader" | "notes" | "timeline"
        ) && (self.source_targets != candidate.source_targets
            || self.root_bus_id != candidate.root_bus_id)
        {
            classification = "initialize-group";
        }
        let migration = if matches!(classification, "notes" | "timeline") {
            let plan = match (&self.backend, &candidate.backend) {
                (SourceBackend::Playable(old), SourceBackend::Playable(new)) => {
                    old.prepare_migration(new)
                }
                (SourceBackend::Arrangement(old), SourceBackend::Arrangement(new)) => {
                    old.prepare_migration(new)
                }
                _ => Err(EngineError::new(
                    "INVALID_REVISION",
                    "timeline source family differs",
                )),
            };
            match plan {
                Ok(plan) => Some(plan),
                Err(error) if error.code == "REVISION_INITIALIZATION_REQUIRED" => {
                    classification = "initialize-group";
                    None
                }
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        let removed_mix_targets = if classification == "no-op" {
            Vec::new()
        } else {
            candidate.reconcile_mix(self, classification == "initialize-group")?
        };
        // Indexed chase reconstructs the voices at the anchor. Still run
        // the complete route and its full lookahead. A Responsive Canvas
        // gesture trades long effect history for a shorter first delivery.
        let history = if mode == EditMode::ResponsiveCanvas {
            self.sample_rate as usize * 32 / 1000
        } else {
            self.sample_rate as usize / 4
        };
        let take_id = if classification == "no-op" {
            self.take_id.clone()
        } else {
            sha256_prefixed(
                canonical_json(&json!({
                    "kind":"interactive-take", "version":"3", "policy":INTERACTIVE_POLICY,
                    "previousTakeId": self.take_id, "projectHash":candidate.project_hash,
                    "mixHash":candidate.mix_hash,"mixGeneration":mix_generation,
                    "profileHash":candidate.profile_hash, "sampleRate":self.sample_rate,
                    "seed":self.seed,"command":"apply-revision","generation":generation,
                    "applicationFrame":application_frame,"classification":classification,
                    "previousCursorFrame":previous_cursor,"transportRebased":transport_rebased,
                    "group":"complete-source-route-master","historyFrames":history
                }))?
                .as_bytes(),
            )
        };
        let retained_voices = migration.as_ref().map_or(0, |plan| plan.retained_voices);
        let retired_voices = migration.as_ref().map_or(0, |plan| plan.retired_voices);
        if matches!(
            classification,
            "parameters" | "fader" | "notes" | "timeline"
        ) {
            let root_transition = self.fader.prepare_transition(
                &candidate.fader,
                self.sample_rate,
                self.processing_cursor
                    .saturating_sub(self.fader_latency_frames),
            )?;
            let route_transitions = match (&self.route, &candidate.route) {
                (Some(old), Some(new)) => {
                    Some(old.prepare_fader_adoption(new, self.processing_cursor)?)
                }
                (None, None) => None,
                _ => {
                    return Err(EngineError::new(
                        "INVALID_REVISION",
                        "candidate route ownership differs",
                    ));
                }
            };
            // All fallible preparation is complete. Move entire live DSP owners
            // into the new metadata/configuration; retire unused candidate DSP.
            if let Some(plan) = &migration {
                match (&mut self.backend, &mut candidate.backend) {
                    (SourceBackend::Playable(old), SourceBackend::Playable(new)) => {
                        old.migrate_into(new, plan)
                    }
                    (SourceBackend::Arrangement(old), SourceBackend::Arrangement(new)) => {
                        old.migrate_into(new, plan)
                    }
                    _ => unreachable!("validated timeline source family"),
                }
            } else {
                std::mem::swap(&mut self.backend, &mut candidate.backend);
            }
            if classification == "parameters" {
                self.root_chain.adopt_parameters(&mut candidate.root_chain);
                self.master_chain
                    .adopt_parameters(&mut candidate.master_chain);
                if let (Some(old), Some(new)) = (&mut self.route, &mut candidate.route) {
                    old.adopt_parameters(new);
                }
            }
            std::mem::swap(&mut self.root_chain, &mut candidate.root_chain);
            std::mem::swap(&mut self.master_chain, &mut candidate.master_chain);
            if let (Some(old), Some(new), Some(transitions)) =
                (&mut self.route, &mut candidate.route, route_transitions)
            {
                old.adopt_faders(new, transitions);
            }
            std::mem::swap(&mut self.route, &mut candidate.route);
            // These controls are independent of authored faders. Move their
            // current transition phases with the retained DSP owners.
            std::mem::swap(&mut self.audition_gain, &mut candidate.audition_gain);
            std::mem::swap(&mut self.source_gains, &mut candidate.source_gains);
            std::mem::swap(&mut self.direct_solo, &mut candidate.direct_solo);
            std::mem::swap(&mut self.meters, &mut candidate.meters);
            candidate.fader.set_transition(root_transition);
            candidate.cursor = self.cursor;
            candidate.source_cursor = self.source_cursor;
            candidate.processing_cursor = self.processing_cursor;
            std::mem::swap(self, candidate);
        } else if classification == "initialize-group" {
            // Reset only the candidate. Any preparation/seek failure leaves the
            // usable active plan, cursor and take untouched.
            candidate.seek_with_history(application_frame, history, request_id, cancelled)?;
            std::mem::swap(self, candidate);
        }
        self.mix_generation = mix_generation;
        self.take_id = take_id;
        if classification != "initialize-group" {
            self.initialization = None;
        }
        Ok(
            json!({"classification":classification,"generation":generation,
            "applicationFrame":application_frame,"session":self.opened(),
            "mixState":self.mix_state(),"removedMixTargets":removed_mix_targets,
            "previousCursorFrame":previous_cursor,"transportRebased":transport_rebased,
            "retainedVoices":retained_voices,"retiredVoices":retired_voices,
            "eventPolicy":"retain-unique-bindings-retire-changed-no-retroactive-noteons-v1",
            "initialization":self.initialization}),
        )
    }
}

const DEPENDENCY_MAPS: [&str; 3] = ["dspGraphs", "materializations", "assets"];
type Dependencies = BTreeSet<(usize, String)>;

fn collect_dependencies(project: &Value, roots: &[&Value]) -> Dependencies {
    fn visit(
        value: &Value,
        project: &Value,
        seen: &mut Dependencies,
        pending: &mut Vec<(usize, String)>,
    ) {
        match value {
            Value::String(id) => {
                for (kind, name) in DEPENDENCY_MAPS.iter().enumerate() {
                    if project[*name].get(id).is_some() && seen.insert((kind, id.clone())) {
                        pending.push((kind, id.clone()));
                    }
                }
            }
            Value::Array(values) => {
                for value in values {
                    visit(value, project, seen, pending);
                }
            }
            Value::Object(values) => {
                for value in values.values() {
                    visit(value, project, seen, pending);
                }
            }
            _ => {}
        }
    }
    let mut seen = Dependencies::new();
    let mut pending = Vec::new();
    for root in roots {
        visit(root, project, &mut seen, &mut pending);
    }
    while let Some((kind, id)) = pending.pop() {
        visit(
            &project[DEPENDENCY_MAPS[kind]][&id],
            project,
            &mut seen,
            &mut pending,
        );
    }
    seen
}

/// Remove only clip-exclusive prepared dependencies from the complete native
/// comparison. Any graph/asset also reached by a voice or routing owner stays
/// protected. The per-clip digest still binds every clip dependency separately.
pub(super) fn clip_compatibility(
    project: &mut Value,
    reservation: &mut crate::render::preparation::PlanReservation,
) -> Result<(String, BTreeMap<String, String>)> {
    use crate::render::preparation::{add, multiply};
    let mut scratch = 1024;
    for name in DEPENDENCY_MAPS.iter().chain(["clips"].iter()) {
        if let Some(map) = project[*name].as_object() {
            for id in map.keys() {
                scratch = add(scratch, add(multiply(id.len(), 4)?, 256)?)?;
            }
        }
    }
    reservation.reserve(scratch)?;
    let mut bindings = BTreeMap::new();
    if let Some(clips) = project["clips"].as_object() {
        for (id, clip) in clips {
            let dependencies = collect_dependencies(project, &[clip]);
            use sha2::Digest;
            // Each component is an unambiguous JSON value plus a newline; no
            // complete project clone or serialization buffer is retained.
            let mut digest = DependencyDigest(sha2::Sha256::new());
            serde_json::to_writer(&mut digest, clip)?;
            digest.write_all(b"\n")?;
            for (kind, key) in dependencies {
                serde_json::to_writer(
                    &mut digest,
                    &(kind, &key, &project[DEPENDENCY_MAPS[kind]][&key]),
                )?;
                digest.write_all(b"\n")?;
            }
            bindings.insert(id.clone(), format!("sha256:{:x}", digest.0.finalize()));
        }
    }
    let roots = project
        .as_object()
        .expect("validated project object")
        .iter()
        .filter(|(name, _)| name.as_str() != "clips" && !DEPENDENCY_MAPS.contains(&name.as_str()))
        .map(|(_, value)| value)
        .collect::<Vec<_>>();
    let protected = collect_dependencies(project, &roots);
    for (kind, name) in DEPENDENCY_MAPS.iter().enumerate() {
        if let Some(map) = project[*name].as_object_mut() {
            map.retain(|key, _| protected.contains(&(kind, key.clone())));
        }
    }
    project["clips"] = json!({});
    Ok((fader_compatibility_hash(project)?, bindings))
}

struct DependencyDigest(sha2::Sha256);
impl Write for DependencyDigest {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        use sha2::Digest;
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
