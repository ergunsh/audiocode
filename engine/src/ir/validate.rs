//! Independent native validation of a deserialized `ProjectIr`: schema and
//! engine-profile compatibility, ID/alias integrity, graph reachability and
//! cycles, structural-hash chaining, and per-node parameter/unit checks. The
//! TypeScript compiler is not a security boundary, so this phase re-derives
//! everything it needs from the IR itself rather than trusting it.

use super::canonical::{canonical_json, sha256_prefixed};
use super::control::{is_modulated, parse_modulated};
use super::effect_control::{EffectParameter, EffectUnit};
use super::plan::{ExecutionPlan, compile_plan};
use super::route_control::RouteUnit;
use super::types::{
    ArrangementItemIr, BusInputIr, DuckSourceIr, EffectIr, EqBandIr, GraphIr, InstrumentIr, NodeIr,
    PatternIr, ProjectIr,
};
use crate::VERSION;
use crate::assets::registry::asset_object_hash;
use crate::audio::buffer::BLOCK_SIZE;
use crate::error::{EngineError, Result};
use crate::instrument::{SampleSource, SampleTemplate, VoiceTemplate, compile_voice_template};
use crate::scheduler::BeatTime;
use crate::value::{
    bounded_unit, finite_number, nonnegative_unit, positive_unit, string_param, unit_value,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn validate_project(project: &ProjectIr) -> Result<()> {
    if project.schema_version != "2.28" {
        return Err(EngineError::new(
            "UNSUPPORTED_SCHEMA_VERSION",
            format!(
                "engine requires schema 2.28, got {}",
                project.schema_version
            ),
        ));
    }
    super::clock::compile_tempo_map(project)?;
    super::clock::compile_meter_map(project)?;
    super::clock::validate_control_clocks(project)?;
    let profile = &project.engine_profile;
    if profile.resampler_version.as_deref() != Some(crate::audio::resample::RESAMPLER_VERSION)
        || profile.engine_version != VERSION
        || profile.sample_format != "f32"
        || profile.default_block_size != BLOCK_SIZE
        || profile.native_channel_layout != "stereo"
    {
        return Err(EngineError::new(
            "ENGINE_PROFILE_MISMATCH",
            "requested engine profile does not match the running renderer",
        ));
    }
    if profile.compiler_version != crate::COMPILER_VERSION
        || profile.canonicalizer_version != "1"
        || profile.default_registry_version != "3"
    {
        return Err(EngineError::new(
            "ENGINE_PROFILE_MISMATCH",
            "compiler/canonicalizer/default registry version mismatch",
        ));
    }
    if profile.control_versions.get("tree").map(String::as_str) != Some("5")
        || profile
            .control_versions
            .get("evaluator")
            .map(String::as_str)
            != Some("5")
    {
        return Err(EngineError::new(
            "ENGINE_PROFILE_MISMATCH",
            "control profile mismatch",
        ));
    }
    // `saturate` is at "2" because its curve changed: a drive of zero is now
    // exactly the identity, which is what a bindable drive that can reach zero
    // requires. `voiceEnvelope` is at "2" because its decay is a modulated
    // parameter rather than a fixed number of milliseconds.
    let required_primitives = [
        ("oscillator", "2"),
        ("noise", "1"),
        ("gain", "1"),
        ("mix", "1"),
        ("pan", "1"),
        ("svf12", "1"),
        ("eq", "2"),
        ("compressor", "3"),
        ("limiter", "1"),
        ("delay", "1"),
        ("delayEffect", "3"),
        ("reverb", "2"),
        ("distortion", "3"),
        ("convolve", "1"),
        ("saturate", "4"),
        ("clip", "3"),
        ("samplePlayer", "3"),
        ("materializationPlayer", "4"),
        ("clipAdaptation", "1"),
        ("sectionTransition", "2"),
    ];
    let playable_primitives = [("impulse", "1"), ("voiceEnvelope", "2"), ("voiceGate", "5")];
    let mismatched = |required: &[(&str, &str)]| {
        required.iter().any(|(name, version)| {
            profile
                .dsp_primitive_versions
                .get(*name)
                .map(String::as_str)
                != Some(*version)
        })
    };
    if mismatched(&required_primitives) {
        return Err(EngineError::new(
            "ENGINE_PROFILE_MISMATCH",
            "DSP primitive profile mismatch",
        ));
    }
    if (matches!(
        project.standalone.source_kind.as_str(),
        "playable" | "arrangement"
    ) || !project.instruments.is_empty())
        && mismatched(&playable_primitives)
    {
        return Err(EngineError::new(
            "ENGINE_PROFILE_MISMATCH",
            "projects containing instruments require the voice DSP primitive profile",
        ));
    }
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    if master.id != project.roots.master {
        return Err(EngineError::new("INVALID_IR", "master record ID mismatch"));
    }
    validate_id(&master.id)?;
    if master
        .ceiling_dbtp
        .is_some_and(|ceiling| !ceiling.is_finite())
    {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "master ceiling must be finite",
        ));
    }
    let bus = project
        .buses
        .get(&master.input)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master input bus is missing"))?;
    if bus.id != master.input {
        return Err(EngineError::new("INVALID_IR", "bus record ID mismatch"));
    }
    validate_id(&bus.id)?;
    if project.masters.len() != 1
        || (project.standalone.source_kind != "arrangement" && project.buses.len() != 1)
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "standalone sources require one bus and every project requires one master",
        ));
    }
    for (record_id, candidate) in &project.buses {
        if candidate.id != *record_id {
            return Err(EngineError::new("INVALID_IR", "bus record ID mismatch"));
        }
        validate_id(&candidate.id)?;
        candidate.gain_db.prepare(RouteUnit::Gain)?;
        candidate.pan.prepare(RouteUnit::Pan)?;
        let sends = candidate
            .inputs
            .iter()
            .filter(|input| matches!(input, BusInputIr::Send { .. }))
            .count();
        if sends > 0 && (sends != 1 || candidate.inputs.len() != 1) {
            return Err(EngineError::new(
                "INVALID_IR",
                "a send-return bus must contain exactly one send input",
            ));
        }
        if let Some(BusInputIr::Send { level_db, .. }) = candidate.inputs.first() {
            level_db.prepare(RouteUnit::Gain)?;
        }
        if let Some(duck) = candidate.duck.as_ref() {
            if !duck.amount_db.is_finite() || duck.amount_db > 0.0 {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "duck amount must be finite and non-positive",
                ));
            }
            if [duck.attack_ms, duck.release_ms, duck.hold_ms]
                .iter()
                .any(|value| !value.is_finite() || *value < 0.0)
            {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "duck attack/release/hold must be finite and non-negative",
                ));
            }
            if duck.detector != "peak" && duck.detector != "rms" {
                return Err(EngineError::new(
                    "INVALID_ROUTE",
                    "duck detector must be peak or rms",
                ));
            }
            if let Some(band) = duck.band.as_ref()
                && (!band.low_hz.is_finite()
                    || band.low_hz <= 0.0
                    || !band.high_hz.is_finite()
                    || band.high_hz <= band.low_hz)
            {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "duck detector band must be finite, positive, and ordered",
                ));
            }
        }
        if let Some(width) = candidate.width.as_ref() {
            width.amount.prepare(RouteUnit::Width)?;
            if width
                .mono_below_hz
                .as_option()
                .is_some_and(|frequency| !frequency.is_finite() || frequency <= 0.0)
            {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "width monoBelowHz must be finite and positive",
                ));
            }
        }
    }
    validate_effects(project)?;
    let arrangement = project
        .arrangements
        .get(&project.roots.arrangement)
        .ok_or_else(|| EngineError::new("INVALID_IR", "arrangement root is missing"))?;
    if arrangement.id != project.roots.arrangement {
        return Err(EngineError::new(
            "INVALID_IR",
            "arrangement record ID mismatch",
        ));
    }
    let mut instance_ids = BTreeSet::new();
    for item in &arrangement.items {
        let instance_id = match item {
            ArrangementItemIr::Section {
                instance_id,
                section,
                repeat_index,
                local_overrides,
                ..
            } => {
                if !project.sections.contains_key(section) {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        format!("arrangement refers to missing section: {section}"),
                    ));
                }
                if local_overrides.len() > 1 {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "section instance has more than one whole-section override",
                    ));
                }
                for replacement in local_overrides {
                    if !project
                        .sections
                        .contains_key(&replacement.replacement_section)
                    {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "section override replacement is missing",
                        ));
                    }
                }
                let _ = repeat_index;
                instance_id
            }
            ArrangementItemIr::Clip { instance_id, clip } => {
                if !project.clips.contains_key(clip) {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        format!("arrangement refers to missing clip: {clip}"),
                    ));
                }
                instance_id
            }
        };
        if instance_id.is_empty() || !instance_ids.insert(instance_id) {
            return Err(EngineError::new(
                "INVALID_IR",
                "arrangement instance IDs must be non-empty and unique",
            ));
        }
    }
    let is_materialization = project.standalone.source_kind == "materialization";
    if !is_materialization && project.standalone.materialization.is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "only a standalone materialization source may name a root materialization",
        ));
    }
    let dependencies = validate_materialization_dependencies(project)?;
    let graph = if project.standalone.source_kind == "arrangement" {
        None
    } else {
        validate_bus_input(project, bus)?
    };
    if project.standalone.source_kind == "playable" {
        validate_playable_project(project)?;
        return validate_dependency_inventory(project, &dependencies);
    }
    if project.standalone.source_kind == "arrangement" {
        validate_arrangement_project(project, arrangement)?;
        validate_arrangement_routing(project, arrangement)?;
        return validate_dependency_inventory(project, &dependencies);
    }
    if project.standalone.playable.is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "non-playable standalone source must not carry playable metadata",
        ));
    }
    let graph = graph.ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            "signal/buffer/materialization bus lacks its source graph",
        )
    })?;
    let plan = compile_plan(graph, &graph.root)?;
    validate_structural_hashes(&plan, project)?;
    if plan.nodes.len() != graph.nodes.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "main graph contains unreachable nodes",
        ));
    }
    if project.aliases != graph.aliases {
        return Err(EngineError::new(
            "INVALID_IR",
            "project and graph alias maps differ",
        ));
    }
    for (alias, node) in &project.aliases {
        validate_id(alias)?;
        if !graph.nodes.contains_key(node) {
            return Err(EngineError::new(
                "INVALID_IR",
                format!("alias {alias} refers to missing node"),
            ));
        }
    }
    let mut explicit_ids = BTreeSet::new();
    for (record_id, node) in &graph.nodes {
        if &node.id != record_id
            || node.id.is_empty()
            || !node.structural_hash.starts_with("sha256:")
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "node identity/hash is malformed",
            ));
        }
        if node.purity != "pure" && node.purity != "seeded" {
            return Err(EngineError::new("INVALID_IR", "invalid node purity"));
        }
        if (node.purity == "seeded" && node.random_stream_id.is_none())
            || (crate::dsp::stochastic_control::consumes_root_seed(&node.parameters)
                && node.purity != "seeded")
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "seeded node lacks random stream identity",
            ));
        }
        if let Some(id) = &node.explicit_id {
            validate_id(id)?;
            if !explicit_ids.insert(id) {
                return Err(EngineError::new(
                    "DUPLICATE_ID",
                    format!("duplicate explicit ID: {id}"),
                ));
            }
            if project.aliases.get(id) != Some(record_id) {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("explicit node ID {id} lacks its exact alias mapping"),
                ));
            }
        }
        validate_node(node, project)?;
    }
    if explicit_ids.len() != project.aliases.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "alias map contains entries without explicit node IDs",
        ));
    }
    if is_materialization {
        validate_materialization_project(project, graph)?;
    }
    validate_dependency_inventory(project, &dependencies)
}

/// The graph/materialization relation must be a bounded DAG. Resolve its exact
/// closure from authored timeline roots, never from every serialized graph:
/// otherwise an orphan could make its own malformed dependencies "reachable".
#[derive(Default)]
struct MaterializationDependencies {
    materializations: BTreeSet<String>,
    graphs: BTreeSet<String>,
    instruments: BTreeSet<String>,
}

fn validate_dependency_inventory(
    project: &ProjectIr,
    dependencies: &MaterializationDependencies,
) -> Result<()> {
    if project.dsp_graphs.keys().cloned().collect::<BTreeSet<_>>() != dependencies.graphs
        || project.instruments.keys().cloned().collect::<BTreeSet<_>>() != dependencies.instruments
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "project graph/instrument inventory must equal its source dependency closure",
        ));
    }
    Ok(())
}

fn validate_materialization_dependencies(
    project: &ProjectIr,
) -> Result<MaterializationDependencies> {
    fn instrument_root(
        project: &ProjectIr,
        id: &str,
        roots: &mut BTreeSet<String>,
        dependencies: &mut MaterializationDependencies,
    ) -> Result<()> {
        let instrument = project
            .instruments
            .get(id)
            .ok_or_else(|| EngineError::new("INVALID_IR", "source instrument is missing"))?;
        dependencies.instruments.insert(id.to_owned());
        roots.insert(instrument.graph.clone());
        Ok(())
    }
    fn visit(
        project: &ProjectIr,
        graph_id: &str,
        depth: usize,
        active: &mut BTreeSet<String>,
        dependencies: &mut MaterializationDependencies,
    ) -> Result<()> {
        if depth > 64 {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization dependencies exceed depth 64",
            ));
        }
        if active.contains(graph_id) {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization dependencies contain a cycle",
            ));
        }
        if dependencies.graphs.contains(graph_id) {
            return Ok(());
        }
        let graph = project
            .dsp_graphs
            .get(graph_id)
            .ok_or_else(|| EngineError::new("INVALID_IR", "source dependency graph is missing"))?;
        if graph.id != graph_id {
            return Err(EngineError::new(
                "INVALID_IR",
                "source dependency graph ID mismatch",
            ));
        }
        active.insert(graph_id.to_owned());
        for node in graph.nodes.values() {
            let references = if node.kind == "voice-sample-player" {
                let template = SampleTemplate::parse(&node.parameters)?;
                validate_sample_sources(project, &template)?;
                template
                    .sources
                    .into_iter()
                    .filter_map(|source| match source {
                        SampleSource::Materialization(id) => Some(id),
                        SampleSource::Buffer(_) => None,
                    })
                    .collect::<Vec<_>>()
            } else if node.kind == "materialization-player" {
                vec![string_param(&node.parameters, "materialization")?.to_owned()]
            } else {
                Vec::new()
            };
            let mut expected_sample_seeded = false;
            for id in references {
                let record = project.materializations.get(&id).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "source materialization is missing")
                })?;
                dependencies.materializations.insert(id);
                if record.kind == "instrument" {
                    let instrument = record.instrument.as_str().ok_or_else(|| {
                        EngineError::new("INVALID_IR", "materialization instrument ID is invalid")
                    })?;
                    if !project.instruments.contains_key(instrument) {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "materialization instrument is missing",
                        ));
                    }
                    dependencies.instruments.insert(instrument.to_owned());
                }
                visit(project, &record.graph, depth + 1, active, dependencies)?;
                expected_sample_seeded |= record.seed.as_str() == Some("inherit")
                    && project.dsp_graphs[&record.graph]
                        .nodes
                        .values()
                        .any(|child| child.purity == "seeded");
            }
            if node.kind == "voice-sample-player"
                && ((node.purity == "seeded") != expected_sample_seeded
                    || node.random_stream_id.is_some() != expected_sample_seeded)
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "sample voice purity must match inherited materialization seeds",
                ));
            }
        }
        active.remove(graph_id);
        dependencies.graphs.insert(graph_id.to_owned());
        Ok(())
    }
    let mut dependencies = MaterializationDependencies::default();
    let mut roots = BTreeSet::new();
    for bus in project.buses.values() {
        for input in &bus.inputs {
            if let BusInputIr::Graph { graph, .. } = input {
                roots.insert(graph.clone());
            }
        }
        if let Some(duck) = bus.duck.as_ref()
            && let DuckSourceIr::GhostPattern { sources } = &duck.source
        {
            for source in sources {
                instrument_root(
                    project,
                    &source.source.instrument,
                    &mut roots,
                    &mut dependencies,
                )?;
            }
        }
    }
    if let Some(playable) = &project.standalone.playable {
        for source in &playable.sources {
            instrument_root(project, &source.instrument, &mut roots, &mut dependencies)?;
        }
    }
    for section in project.sections.values() {
        for source in &section.sources {
            instrument_root(
                project,
                &source.source.instrument,
                &mut roots,
                &mut dependencies,
            )?;
        }
    }
    for clip in project.clips.values() {
        roots.insert(clip.graph.clone());
    }
    let mut active = BTreeSet::new();
    for root in roots {
        visit(project, &root, 0, &mut active, &mut dependencies)?;
    }
    if project
        .materializations
        .keys()
        .cloned()
        .collect::<BTreeSet<_>>()
        != dependencies.materializations
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization inventory must equal its source dependency closure",
        ));
    }
    for id in &dependencies.materializations {
        validate_materialization_template(project, id)?;
    }
    Ok(dependencies)
}

fn validate_materialization_project(project: &ProjectIr, main_graph: &GraphIr) -> Result<()> {
    let materialization_id = project
        .standalone
        .materialization
        .as_deref()
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization source lacks its record"))?;
    if project.standalone.playable.is_some() || project.standalone.arrangement.is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization source cannot carry timeline metadata",
        ));
    }
    let record = project
        .materializations
        .get(materialization_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization record is missing"))?;
    if !project.patterns.is_empty() {
        return Err(EngineError::new(
            "INVALID_IR",
            "standalone materialization carries unrelated timeline or instrument records",
        ));
    }
    let expected_duration = (record.duration_ms + record.tail_ms) / 1000.0;
    if project.standalone.duration_seconds != Some(expected_duration) {
        return Err(EngineError::new(
            "INVALID_IR",
            "standalone materialization duration does not match its template",
        ));
    }
    validate_materialization_record(project, materialization_id, main_graph)
}

fn validate_materialization_template(project: &ProjectIr, materialization_id: &str) -> Result<()> {
    let record = project
        .materializations
        .get(materialization_id)
        .ok_or_else(|| {
            EngineError::new("INVALID_IR", "standalone materialization record is missing")
        })?;
    if record.id != materialization_id {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization record ID mismatch",
        ));
    }
    let hash = record
        .structural_hash
        .strip_prefix("sha256:")
        .filter(|digest| {
            digest.len() == 64
                && digest
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
        .ok_or_else(|| {
            EngineError::new("INVALID_IR", "materialization structural hash is malformed")
        })?;
    if materialization_id != format!("materialization-{}", &hash[..24]) {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization ID does not derive from its structural hash",
        ));
    }
    if !record.duration_ms.is_finite()
        || record.duration_ms <= 0.0
        || !record.tail_ms.is_finite()
        || record.tail_ms < 0.0
        || record.duration_ms + record.tail_ms > 3_600_000.0
    {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "materialization duration must be positive, tail non-negative, and total no greater than one hour",
        ));
    }
    let _inherits_seed = if record.seed.as_str() == Some("inherit") {
        true
    } else if let Some(seed) = record.seed.as_i64() {
        if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&seed) {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "materialization seed must be a safe integer or inherit",
            ));
        }
        false
    } else {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "materialization seed must be an integer or inherit",
        ));
    };
    let child = project
        .dsp_graphs
        .get(&record.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization child graph is missing"))?;
    if child.id != record.graph || child.root != record.root {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization child graph/root linkage is inconsistent",
        ));
    }
    if record.kind == "signal" {
        if !record.instrument.is_null()
            || !record.note_hz.is_null()
            || !record.velocity.is_null()
            || !record.parameters.is_null()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "signal materialization carries instrument-only fields",
            ));
        }
        let plan = compile_plan(child, &child.root)?;
        if plan.nodes.len() != child.nodes.len() {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization child graph contains unreachable nodes",
            ));
        }
        validate_structural_hashes(&plan, project)?;
        let mut explicit_ids = BTreeSet::new();
        for (node_id, node) in &child.nodes {
            if node.id != *node_id
                || !matches!(node.purity.as_str(), "pure" | "seeded")
                || (crate::dsp::stochastic_control::consumes_root_seed(&node.parameters)
                    && node.purity != "seeded")
                || (node.purity == "seeded" && node.random_stream_id.is_none())
                || matches!(
                    node.kind.as_str(),
                    "materialization-player" | "voice-envelope" | "voice-gate"
                )
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "materialization child graph contains an invalid or nested node",
                ));
            }
            if let Some(explicit_id) = &node.explicit_id {
                validate_id(explicit_id)?;
                if !explicit_ids.insert(explicit_id)
                    || child.aliases.get(explicit_id) != Some(node_id)
                {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "materialization child graph explicit ID/alias is invalid",
                    ));
                }
            }
            validate_node(node, project)?;
        }
        if explicit_ids.len() != child.aliases.len()
            || child
                .aliases
                .values()
                .any(|node| !child.nodes.contains_key(node))
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization child graph alias map is invalid",
            ));
        }

        let template_graph_hash = materialization_template_graph_hash(&plan)?;
        let canonical_milliseconds = |value: f64| {
            if value.fract() == 0.0 {
                Value::Number(serde_json::Number::from(value as i64))
            } else {
                Value::Number(
                    serde_json::Number::from_f64(value).expect("validated finite duration"),
                )
            }
        };
        let expected_structural_hash = sha256_prefixed(
            canonical_json(&json!({
                "kind": "signal-materialization-v1",
                "childGraphHash": template_graph_hash,
                "duration": { "unit": "ms", "value": canonical_milliseconds(record.duration_ms) },
                "tail": { "unit": "ms", "value": canonical_milliseconds(record.tail_ms) },
                "seed": record.seed,
            }))?
            .as_bytes(),
        );
        if expected_structural_hash != record.structural_hash {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization structural hash mismatch",
            ));
        }
    } else if record.kind == "instrument" {
        validate_instrument_materialization(project, record, child)?;
    } else {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization kind must be signal or instrument",
        ));
    }

    Ok(())
}

fn validate_materialization_record(
    project: &ProjectIr,
    materialization_id: &str,
    player_graph: &GraphIr,
) -> Result<()> {
    // Dependency templates are validated once before any renderer/cache access.
    let record = project
        .materializations
        .get(materialization_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization record is missing"))?;
    let child = project
        .dsp_graphs
        .get(&record.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization child graph is missing"))?;
    let inherits_seed = record.seed.as_str() == Some("inherit");
    if child.id == player_graph.id {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization player cannot be its child graph",
        ));
    }
    if player_graph.nodes.len() != 1 {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization player graph must contain exactly one node",
        ));
    }
    let player = player_graph
        .nodes
        .get(&player_graph.root)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization player is missing"))?;
    let child_is_seeded = child.nodes.values().any(|node| node.purity == "seeded");
    let expected_seeded = inherits_seed && child_is_seeded;
    if string_param(&player.parameters, "materialization")? != materialization_id
        || player.kind != "materialization-player"
        || (player.purity == "seeded") != expected_seeded
        || if expected_seeded {
            player.random_stream_id.as_deref() != Some(materialization_id)
        } else {
            player.random_stream_id.is_some()
        }
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization player identity, seed scope, or linkage is inconsistent",
        ));
    }
    Ok(())
}

fn validate_sample_sources(project: &ProjectIr, template: &SampleTemplate) -> Result<()> {
    for source in &template.sources {
        match source {
            SampleSource::Buffer(reference) => validate_buffer_reference(reference, project)?,
            SampleSource::Materialization(id) => {
                if !project.materializations.contains_key(id) {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "sample voice refers to a missing materialization",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn sample_semantic_parameters(parameters: &Value, project: Option<&ProjectIr>) -> Result<Value> {
    let template = SampleTemplate::parse(parameters)?;
    let mut semantic = parameters.clone();
    let sources = template.sources.iter().map(|source| match source {
        SampleSource::Materialization(id) => Ok(json!({"materialization": id})),
        SampleSource::Buffer(reference) => {
            let name = string_param(reference, "logicalName")?;
            let content_hash = if let Some(project) = project {
                asset_object_hash(project.assets.get(name).ok_or_else(|| EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}")))?)?
            } else {
                sha256_prefixed(canonical_json(&json!({"kind":"unresolved-asset-v1","logicalName":name}))?.as_bytes())
            };
            Ok(json!({"buffer":{"contentHash":content_hash,"transforms":reference["transforms"]}}))
        }
    }).collect::<Result<Vec<Value>>>()?;
    semantic["sources"] = Value::Array(sources);
    Ok(semantic)
}

fn materialization_template_graph_hash(plan: &ExecutionPlan) -> Result<String> {
    let mut verified = Vec::<String>::with_capacity(plan.nodes.len());
    for node in &plan.nodes {
        let input_hashes = node
            .input_indices
            .iter()
            .map(|index| verified[*index].clone())
            .collect::<Vec<_>>();
        let parameters = if node.ir.kind == "voice-sample-player" {
            sample_semantic_parameters(&node.ir.parameters, None)?
        } else if node.ir.kind == "convolve" {
            let impulse =
                node.ir.parameters.get("impulse").ok_or_else(|| {
                    EngineError::new("INVALID_IR", "convolution impulse is missing")
                })?;
            let logical_name = string_param(impulse, "logicalName")?;
            let unresolved_hash = sha256_prefixed(
                canonical_json(&json!({
                    "kind": "unresolved-asset-v1",
                    "logicalName": logical_name,
                }))?
                .as_bytes(),
            );
            json!({
                "impulse": {
                    "contentHash": unresolved_hash,
                    "transforms": impulse.get("transforms").cloned().unwrap_or_else(|| json!([])),
                },
                "mix": node.ir.parameters.get("mix").cloned().unwrap_or(Value::Null),
            })
        } else {
            node.ir.parameters.clone()
        };
        // Materialization handles identify the authored template. Runtime
        // graph/cache identities independently include its bound project
        // clock. Reconstruct the unbound template only after node admission
        // has verified the bound controls and their project-clock equality.
        let parameters = materialization_template_controls(parameters)?;
        let mut semantic = Map::new();
        semantic.insert("type".into(), Value::String(node.ir.kind.clone()));
        semantic.insert("parameters".into(), parameters);
        semantic.insert("inputHashes".into(), serde_json::to_value(input_hashes)?);
        if let Some(stream) = &node.ir.random_stream_id {
            semantic.insert("randomStreamId".into(), Value::String(stream.clone()));
        }
        verified.push(sha256_prefixed(
            canonical_json(&Value::Object(semantic))?.as_bytes(),
        ));
    }
    verified
        .get(plan.root_index)
        .cloned()
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization child graph is empty"))
}

fn materialization_template_controls(mut value: Value) -> Result<Value> {
    match &mut value {
        Value::Array(values) => {
            for value in values {
                *value = materialization_template_controls(std::mem::take(value))?;
            }
        }
        Value::Object(object) => {
            for value in object.values_mut() {
                *value = materialization_template_controls(std::mem::take(value))?;
            }
            if object.contains_key("scope")
                && object.contains_key("structuralHash")
                && let Some(inputs) = object.get("inputs").and_then(Value::as_array)
            {
                let input_hashes = inputs
                    .iter()
                    .map(|input| input["structuralHash"].clone())
                    .collect::<Vec<_>>();
                if object.get("type").and_then(Value::as_str) == Some("lfo")
                    && let Some(parameters) =
                        object.get_mut("parameters").and_then(Value::as_object_mut)
                {
                    parameters.remove("clock");
                }
                let hash = sha256_prefixed(
                    canonical_json(&json!({
                        "type":object["type"],"unit":object["unit"],"scope":object["scope"],
                        "parameters":object["parameters"],"inputHashes":input_hashes
                    }))?
                    .as_bytes(),
                );
                object.insert("structuralHash".into(), Value::String(hash));
            }
        }
        _ => {}
    }
    Ok(value)
}

fn contains_relative_note(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_relative_note),
        Value::Object(object) => {
            object.get("type").and_then(Value::as_str) == Some("rel-note")
                || object.values().any(contains_relative_note)
        }
        _ => false,
    }
}

fn validate_instrument_definition(instrument: &InstrumentIr) -> Result<()> {
    if instrument.max_voices == 0
        || !matches!(instrument.steal.as_str(), "oldest" | "quietest" | "none")
    {
        return Err(EngineError::new(
            "INVALID_INSTRUMENT",
            "instrument maxVoices/steal is invalid",
        ));
    }
    validate_id(&instrument.id)?;
    validate_id(&instrument.graph)?;
    if let Some(group) = &instrument.choke_group {
        validate_id(group)?;
    }
    if let Some(stream) = &instrument.random_stream_id {
        validate_id(stream)?;
    }
    if instrument
        .articulations
        .iter()
        .any(|articulation| articulation.is_empty())
        || instrument
            .articulations
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
    {
        return Err(EngineError::new(
            "INVALID_ARTICULATION",
            "instrument articulations must be sorted and unique",
        ));
    }
    let mut parameter_names = BTreeSet::new();
    for parameter in &instrument.parameters {
        validate_id(&parameter.name)?;
        if parameter.path != format!("parameters.{}", parameter.name)
            || !parameter_names.insert(&parameter.name)
            || parameter.default.is_null()
            || parameter.min.as_ref().is_some_and(Value::is_null)
            || parameter.max.as_ref().is_some_and(Value::is_null)
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "instrument parameter definition is malformed",
            ));
        }
        if let Some(unit) = &parameter.unit {
            validate_id(unit)?;
        }
        let unit = parameter.unit.as_deref().ok_or_else(|| {
            EngineError::new(
                "INVALID_INSTRUMENT",
                "an instrument parameter must declare its unit",
            )
        })?;
        let default = parameter_number(&parameter.default, unit)?;
        for bound in [&parameter.min, &parameter.max].into_iter().flatten() {
            parameter_number(bound, unit)?;
        }
        if parameter
            .min
            .as_ref()
            .is_some_and(|min| parameter_number(min, unit).is_ok_and(|min| default < min))
            || parameter
                .max
                .as_ref()
                .is_some_and(|max| parameter_number(max, unit).is_ok_and(|max| default > max))
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                format!("parameter {} default is outside its bounds", parameter.name),
            ));
        }
    }
    let mut variant_names = BTreeSet::new();
    for variant in &instrument.variants {
        validate_id(&variant.name)?;
        if !variant_names.insert(&variant.name)
            || variant.parameters.kind != "parameter-binding-v1"
            || variant.parameters.variant.is_some()
            || variant.parameters.values.len() != instrument.parameters.len()
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "instrument variant is malformed",
            ));
        }
        validate_parameter_values(&variant.parameters.values, instrument, "variant")?;
    }
    Ok(())
}

fn validate_instrument_materialization(
    project: &ProjectIr,
    record: &super::types::MaterializationIr,
    graph: &GraphIr,
) -> Result<()> {
    let instrument_id = record.instrument.as_str().ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            "instrument materialization must name its instrument",
        )
    })?;
    let instrument = project.instruments.get(instrument_id).ok_or_else(|| {
        EngineError::new("INVALID_IR", "materialized instrument record is missing")
    })?;
    if instrument.id != instrument_id
        || instrument.graph != record.graph
        || instrument.root != record.root
        || graph.id != instrument.graph
        || graph.root != instrument.root
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialized instrument graph/root linkage is inconsistent",
        ));
    }
    validate_instrument_definition(instrument)?;
    let parameter_values = materialization_parameter_values(&record.parameters, instrument)?;

    let note_hz = if record.note_hz.is_null() {
        None
    } else {
        Some(
            record
                .note_hz
                .as_f64()
                .filter(|value| value.is_finite() && *value > 0.0 && (*value as f32).is_finite())
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_PITCH",
                        "materialization noteHz must be positive, finite, and representable",
                    )
                })?,
        )
    };
    let velocity = record
        .velocity
        .as_f64()
        .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
        .ok_or_else(|| {
            EngineError::new(
                "INVALID_UNIT_VALUE",
                "instrument materialization velocity must be within 0..=1",
            )
        })?;
    if note_hz.is_none()
        && graph
            .nodes
            .values()
            .any(|node| contains_relative_note(&node.parameters))
    {
        return Err(EngineError::new(
            "UNBOUND_RELATIVE_CONTROL",
            "instrument materialization requires note when its voice reads rel.note",
        ));
    }

    let plan = compile_plan(graph, &graph.root)?;
    let template = compile_voice_template(graph, instrument)?;
    if let VoiceTemplate::Sample(sample) = &template {
        validate_sample_sources(project, sample)?;
        if note_hz.is_some() {
            sample.require_pitch()?;
        }
    }
    let mut parameter_reads = BTreeSet::new();
    for node in graph.nodes.values() {
        validate_parameter_reads(&node.parameters, instrument, &mut parameter_reads)?;
    }
    if let Some(unread) = instrument
        .parameters
        .iter()
        .find(|parameter| !parameter_reads.contains(&parameter.name))
    {
        return Err(EngineError::new(
            "INVALID_PARAMETER",
            format!(
                "declared parameter {} is never read by the voice template",
                unread.name
            ),
        ));
    }
    validate_structural_hashes(&plan, project)?;
    if plan.nodes.len() != graph.nodes.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "voice template contains unreachable nodes",
        ));
    }
    let mut explicit_ids = BTreeSet::new();
    for (node_id, node) in &graph.nodes {
        if node.id != *node_id
            || node.id.is_empty()
            || !node.structural_hash.starts_with("sha256:")
            || !matches!(node.purity.as_str(), "pure" | "seeded")
            || (crate::dsp::stochastic_control::consumes_root_seed(&node.parameters)
                && node.purity != "seeded")
            || (node.purity == "seeded" && node.random_stream_id.is_none())
            || node.kind == "materialization-player"
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialized voice node identity/purity is malformed",
            ));
        }
        if let Some(id) = &node.explicit_id {
            validate_id(id)?;
            if !explicit_ids.insert(id) || graph.aliases.get(id) != Some(node_id) {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "materialized voice explicit ID/alias is invalid",
                ));
            }
        }
    }
    if explicit_ids.len() != graph.aliases.len()
        || graph
            .aliases
            .values()
            .any(|node| !graph.nodes.contains_key(node))
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialized voice alias map is invalid",
        ));
    }

    let canonical_number = |value: f64| {
        if value.fract() == 0.0 {
            Value::Number(serde_json::Number::from(value as i64))
        } else {
            Value::Number(serde_json::Number::from_f64(value).expect("validated finite number"))
        }
    };
    let mut expected_semantic = json!({
        "kind": "instrument-materialization-v1",
    "childGraphHash": materialization_template_graph_hash(&plan)?,
    "randomStreamId": instrument.random_stream_id,
    "noteHz": note_hz.map(&canonical_number).unwrap_or(Value::Null),
    "velocity": { "unit": "norm", "value": canonical_number(velocity) },
    "duration": { "unit": "ms", "value": canonical_number(record.duration_ms) },
    "tail": { "unit": "ms", "value": canonical_number(record.tail_ms) },
        "seed": record.seed,
    });
    if !parameter_values.is_empty() {
        expected_semantic
            .as_object_mut()
            .expect("materialization semantic is an object")
            .insert(
                "parameters".to_owned(),
                json!({ "kind": "parameter-binding-v1", "values": parameter_values }),
            );
    }
    let expected_json = canonical_json(&expected_semantic)?;
    let expected_structural_hash = sha256_prefixed(expected_json.as_bytes());
    if expected_structural_hash != record.structural_hash {
        return Err(EngineError::new(
            "INVALID_IR",
            format!(
                "instrument materialization structural hash mismatch: expected {expected_structural_hash}, got {}",
                record.structural_hash,
            ),
        ));
    }
    Ok(())
}

fn materialization_parameter_values(
    value: &Value,
    instrument: &InstrumentIr,
) -> Result<BTreeMap<String, Value>> {
    let binding = exact_object(
        value,
        &["kind", "values"],
        "materialization parameter binding",
    )?;
    if binding.get("kind").and_then(Value::as_str) != Some("parameter-binding-v1") {
        return Err(EngineError::new(
            "INVALID_IR",
            "materialization parameter binding kind is invalid",
        ));
    }
    let values = binding
        .get("values")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                "materialization parameter values must be an object",
            )
        })?
        .iter()
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect::<BTreeMap<_, _>>();
    validate_parameter_values(&values, instrument, "materialization")?;
    for (name, value) in &values {
        let declared = bindable_parameter(instrument, name)?;
        let unit = declared.unit.as_deref().unwrap_or("scalar");
        if unit != "scalar"
            && value.as_object().is_none_or(|object| {
                object.len() != 2 || !object.contains_key("unit") || !object.contains_key("value")
            })
        {
            return Err(EngineError::new(
                "INVALID_IR",
                format!("materialization parameter {name} contains an unknown field"),
            ));
        }
        if parameter_number(value, unit)? == parameter_number(&declared.default, unit)? {
            return Err(EngineError::new(
                "INVALID_IR",
                format!("materialization redundantly binds default parameter {name}"),
            ));
        }
    }
    Ok(values)
}

fn validate_effect_unit_shape(value: &Value, name: &str) -> Result<()> {
    let Some(object) = value.as_object() else {
        return Err(EngineError::new(
            "INVALID_IR",
            format!("effect {name} must be a tagged unit object"),
        ));
    };
    if object.len() != 2 || !object.contains_key("unit") || !object.contains_key("value") {
        return Err(EngineError::new(
            "INVALID_IR",
            format!("effect {name} contains an unknown field"),
        ));
    }
    Ok(())
}

fn validate_effects(project: &ProjectIr) -> Result<()> {
    let mut wasm_count = 0;
    let mut referenced = BTreeSet::new();
    for chain in project
        .buses
        .values()
        .map(|bus| &bus.chain)
        .chain(project.masters.values().map(|master| &master.chain))
    {
        for effect_id in chain {
            if !project.effects.contains_key(effect_id) {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("processor chain refers to missing effect: {effect_id}"),
                ));
            }
            if matches!(project.effects[effect_id], EffectIr::Wasm(_)) {
                wasm_count += 1;
                if wasm_count > 8 {
                    return Err(EngineError::new(
                        "RESOURCE_LIMIT",
                        "at most eight project DSP instances",
                    ));
                }
            }
            referenced.insert(effect_id.as_str());
        }
    }
    if referenced.len() != project.effects.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "project contains an effect unreachable from every processor chain",
        ));
    }
    for (record_id, effect) in &project.effects {
        if effect.id() != record_id {
            return Err(EngineError::new("INVALID_IR", "effect record ID mismatch"));
        }
        validate_id(effect.id())?;
        let semantic = match effect {
            EffectIr::Eq { bands, .. } => {
                for band in bands {
                    let (frequency, gain, q) = match band {
                        EqBandIr::Peak { frequency, gain, q } => (frequency, Some(gain), Some(q)),
                        EqBandIr::LowShelf { frequency, gain }
                        | EqBandIr::HighShelf { frequency, gain } => (frequency, Some(gain), None),
                        EqBandIr::Highpass { frequency, q }
                        | EqBandIr::Lowpass { frequency, q } => (frequency, None, Some(q)),
                    };
                    EffectParameter::prepare(frequency, EffectUnit::Frequency)?;
                    if let Some(gain) = gain {
                        EffectParameter::prepare(gain, EffectUnit::Gain)?;
                    }
                    if let Some(q) = q {
                        EffectParameter::prepare(q, EffectUnit::Q)?;
                    }
                }
                json!({ "type": "eq", "bands": bands })
            }
            EffectIr::Compressor(compressor) => {
                let threshold = &compressor.threshold;
                let ratio = &compressor.ratio;
                let attack = &compressor.attack;
                let release = &compressor.release;
                let knee = &compressor.knee;
                let makeup = &compressor.makeup;
                let detector = &compressor.detector;
                let lookahead = &compressor.lookahead;
                let values = json!({
                    "threshold": threshold,
                    "ratio": ratio,
                    "attack": attack,
                    "release": release,
                    "knee": knee,
                    "makeup": makeup,
                    "lookahead": lookahead,
                });
                for (name, value) in [
                    ("ratio", ratio),
                    ("attack", attack),
                    ("release", release),
                    ("knee", knee),
                    ("lookahead", lookahead),
                ] {
                    validate_effect_unit_shape(value, name)?;
                }
                EffectParameter::prepare(threshold, EffectUnit::Threshold)?;
                let ratio_value = positive_unit(&values, "ratio", "ratio")?;
                if ratio_value < 1.0 {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "compressor ratio must be greater than or equal to 1",
                    ));
                }
                nonnegative_unit(&values, "attack", "ms")?;
                nonnegative_unit(&values, "release", "ms")?;
                nonnegative_unit(&values, "knee", "db-gain")?;
                EffectParameter::prepare(makeup, EffectUnit::Gain)?;
                let lookahead_ms = nonnegative_unit(&values, "lookahead", "ms")?;
                if lookahead_ms > 60_000.0 {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "compressor lookahead must not exceed 60000 ms",
                    ));
                }
                if detector != "peak" && detector != "rms" {
                    return Err(EngineError::new(
                        "INVALID_EFFECT",
                        "compressor detector must be peak or rms",
                    ));
                }
                json!({
                    "type": "compressor",
                    "threshold": threshold,
                    "ratio": ratio,
                    "attack": attack,
                    "release": release,
                    "knee": knee,
                    "makeup": makeup,
                    "detector": detector,
                    "lookahead": lookahead,
                })
            }
            EffectIr::Limiter(limiter) => {
                let ceiling = &limiter.ceiling;
                let release = &limiter.release;
                let lookahead = &limiter.lookahead;
                let values = json!({
                    "ceiling": ceiling,
                    "release": release,
                    "lookahead": lookahead,
                });
                for (name, value) in [
                    ("ceiling", ceiling),
                    ("release", release),
                    ("lookahead", lookahead),
                ] {
                    validate_effect_unit_shape(value, name)?;
                }
                let ceiling_dbtp = unit_value(&values, "ceiling", "dbtp")?;
                if !10.0_f32.powf(ceiling_dbtp as f32 / 20.0).is_finite() {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "limiter ceiling must be representable by the f32 engine",
                    ));
                }
                nonnegative_unit(&values, "release", "ms")?;
                let lookahead_ms = nonnegative_unit(&values, "lookahead", "ms")?;
                if lookahead_ms > 60_000.0 {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "limiter lookahead must not exceed 60000 ms",
                    ));
                }
                json!({
                    "type": "limiter",
                    "ceiling": ceiling,
                    "release": release,
                    "lookahead": lookahead,
                })
            }
            EffectIr::Delay(delay) => {
                let time = &delay.time;
                let feedback = &delay.feedback;
                let damping = &delay.damping;
                let mix = &delay.mix;
                let max_tail = &delay.max_tail;
                validate_effect_unit_shape(damping, "damping")?;
                let time_unit = time
                    .get("unit")
                    .and_then(Value::as_str)
                    .or_else(|| time.pointer("/control/unit").and_then(Value::as_str));
                if !matches!(time_unit, Some("ms" | "beats")) {
                    return Err(EngineError::new(
                        "UNIT_MISMATCH",
                        "delay effect time requires ms or beats",
                    ));
                }
                if !super::control::is_modulated(time) {
                    validate_effect_unit_shape(time, "time")?;
                }
                if !super::control::is_modulated(feedback) {
                    validate_effect_unit_shape(feedback, "feedback")?;
                }
                super::control_bounds::parameter(time, time_unit.unwrap(), false)?.within(
                    0.0,
                    f64::MAX,
                    true,
                )?;
                if let Some(clock) = &delay.clock {
                    if time_unit != Some("beats")
                        || clock.get("tempoMap") != Some(&project._tempo_map)
                        || clock.get("meterMap") != Some(&project._meter_map)
                    {
                        return Err(EngineError::new(
                            "INVALID_EFFECT",
                            "delay clock must bind its project and a beat duration",
                        ));
                    }
                    super::clock::MusicalClock::from_value(clock)?;
                } else if time_unit == Some("beats")
                    && project._tempo_map["points"]
                        .as_array()
                        .is_some_and(|p| p.len() > 1)
                {
                    return Err(EngineError::new(
                        "INVALID_EFFECT",
                        "mapped beat delay requires a bound musical clock",
                    ));
                }
                let values = json!({
                    "feedback": feedback,
                    "damping": damping,
                    "mix": mix,
                });
                let feedback_value = super::control_bounds::parameter(feedback, "norm", false)?
                    .within(0.0, 1.0, false)?
                    .max;
                bounded_unit(&values, "damping", "norm", 0.0, 1.0)?;
                let mix_value = EffectParameter::prepare(mix, EffectUnit::Normalized)?;
                if delay.stereo != "mono" && delay.stereo != "ping-pong" {
                    return Err(EngineError::new(
                        "INVALID_EFFECT",
                        "delay effect stereo must be mono or ping-pong",
                    ));
                }
                if !max_tail.is_null() {
                    validate_effect_unit_shape(max_tail, "maxTail")?;
                    let max_tail_ms =
                        positive_unit(&json!({ "maxTail": max_tail }), "maxTail", "ms")?;
                    if max_tail_ms > 3_600_000.0 {
                        return Err(EngineError::new(
                            "INVALID_UNIT_VALUE",
                            "delay effect maxTail must not exceed 3600000 ms",
                        ));
                    }
                }
                if feedback_value == 1.0
                    && mix_value.static_value() != Some(0.0)
                    && max_tail.is_null()
                {
                    return Err(EngineError::new(
                        "UNBOUNDED_EFFECT_TAIL",
                        "delay effect feedback of 1 requires maxTail",
                    ));
                }
                let mut semantic = json!({
                    "type": "delay",
                    "time": time,
                    "feedback": feedback,
                    "damping": damping,
                    "stereo": delay.stereo,
                    "mix": mix,
                    "maxTail": max_tail,
                });
                if let Some(clock) = &delay.clock {
                    semantic["clock"] = clock.clone();
                }
                semantic
            }
            EffectIr::Reverb(reverb) => {
                for (name, value) in [("damping", &reverb.damping), ("predelay", &reverb.predelay)]
                {
                    validate_effect_unit_shape(value, name)?;
                }
                let values = json!({
                    "size": reverb.size,
                    "decay": reverb.decay,
                    "damping": reverb.damping,
                    "predelay": reverb.predelay,
                    "mix": reverb.mix,
                });
                if !super::control::is_modulated(&reverb.size) {
                    validate_effect_unit_shape(&reverb.size, "size")?;
                    bounded_unit(&values, "size", "norm", 0.0, 1.0)?;
                }
                if !super::control::is_modulated(&reverb.decay) {
                    validate_effect_unit_shape(&reverb.decay, "decay")?;
                    let decay = positive_unit(&values, "decay", "ms")?;
                    if decay > 1_800_000.0 {
                        return Err(EngineError::new(
                            "INVALID_UNIT_VALUE",
                            "reverb decay must not exceed 1800000 ms",
                        ));
                    }
                }
                super::control_bounds::parameter(&reverb.size, "norm", false)?
                    .within(0.0, 1.0, false)?;
                super::control_bounds::parameter(&reverb.decay, "ms", false)?.within(
                    0.0,
                    1_800_000.0,
                    true,
                )?;
                bounded_unit(&values, "damping", "norm", 0.0, 1.0)?;
                bounded_unit(&values, "predelay", "ms", 0.0, 60_000.0)?;
                EffectParameter::prepare(&reverb.mix, EffectUnit::Normalized)?;
                if !reverb.max_tail.is_null() {
                    validate_effect_unit_shape(&reverb.max_tail, "maxTail")?;
                    let max_tail_ms =
                        positive_unit(&json!({ "maxTail": reverb.max_tail }), "maxTail", "ms")?;
                    if max_tail_ms > 3_600_000.0 {
                        return Err(EngineError::new(
                            "INVALID_UNIT_VALUE",
                            "reverb maxTail must not exceed 3600000 ms",
                        ));
                    }
                }
                json!({
                    "type": "reverb",
                    "size": reverb.size,
                    "decay": reverb.decay,
                    "damping": reverb.damping,
                    "predelay": reverb.predelay,
                    "mix": reverb.mix,
                    "maxTail": reverb.max_tail,
                })
            }
            EffectIr::Wasm(spec) => {
                crate::dsp::wasm::Processor::new(spec)?;
                json!({"type":"wasm-v1","wasm":spec.wasm,"parameters":spec.parameters,"maxTail":spec.max_tail})
            }
            EffectIr::Distortion(distortion) => {
                EffectParameter::prepare(&distortion.drive, EffectUnit::Normalized)?;
                EffectParameter::prepare(&distortion.mix, EffectUnit::Normalized)?;
                if !matches!(
                    distortion.kind.as_str(),
                    "soft" | "tape" | "tube" | "transistor" | "fold"
                ) {
                    return Err(EngineError::new(
                        "INVALID_EFFECT",
                        "distortion kind is not supported",
                    ));
                }
                json!({
                    "type": "distortion",
                    "drive": distortion.drive,
                    "kind": distortion.kind,
                    "mix": distortion.mix,
                })
            }
        };
        let expected = sha256_prefixed(canonical_json(&semantic)?.as_bytes());
        if effect.structural_hash() != expected {
            return Err(EngineError::new(
                "INVALID_IR",
                format!("effect structural hash mismatch: {}", effect.id()),
            ));
        }
    }
    Ok(())
}

fn validate_arrangement_routing(
    project: &ProjectIr,
    arrangement: &super::types::ArrangementIr,
) -> Result<()> {
    let mut audible = BTreeSet::<String>::new();
    for item in &arrangement.items {
        match item {
            ArrangementItemIr::Section {
                section,
                local_overrides,
                ..
            } => {
                let effective = local_overrides
                    .first()
                    .map(|value| value.replacement_section.as_str())
                    .unwrap_or(section.as_str());
                let definition = project.sections.get(effective).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "effective section is missing")
                })?;
                for source in &definition.sources {
                    audible.insert(format!("pattern:{}", source.source.pattern));
                }
                for clip in &definition.clips {
                    audible.insert(format!("clip:{clip}"));
                }
            }
            ArrangementItemIr::Clip { clip, .. } => {
                audible.insert(format!("clip:{clip}"));
            }
        }
    }
    let mut counts = audible
        .iter()
        .map(|leaf| (leaf.clone(), 0_usize))
        .collect::<BTreeMap<_, _>>();
    let mut visiting = BTreeSet::<String>::new();
    let mut reachable = BTreeSet::<String>::new();
    fn walk(
        bus_id: &str,
        project: &ProjectIr,
        audible: &BTreeSet<String>,
        counts: &mut BTreeMap<String, usize>,
        visiting: &mut BTreeSet<String>,
        reachable: &mut BTreeSet<String>,
        count_coverage: bool,
    ) -> Result<()> {
        if !visiting.insert(bus_id.to_owned()) {
            return Err(EngineError::new(
                "INVALID_ROUTE_CYCLE",
                format!("bus routing cycle at {bus_id}"),
            ));
        }
        let bus = project.buses.get(bus_id).ok_or_else(|| {
            EngineError::new("INVALID_IR", format!("missing bus input: {bus_id}"))
        })?;
        reachable.insert(bus_id.to_owned());
        for input in &bus.inputs {
            match input {
                BusInputIr::Arrangement { arrangement } => {
                    if arrangement != &project.roots.arrangement {
                        return Err(EngineError::new(
                            "UNPLACED_BUS_INPUT",
                            "bus consumes a different arrangement than the project",
                        ));
                    }
                    if count_coverage {
                        for leaf in audible {
                            *counts.get_mut(leaf).expect("audible leaf has a counter") += 1;
                        }
                    }
                }
                BusInputIr::Playable { patterns } => {
                    if patterns.is_empty() || patterns.windows(2).any(|pair| pair[0] >= pair[1]) {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "playable tap patterns must be sorted and unique",
                        ));
                    }
                    for pattern in patterns {
                        let leaf = format!("pattern:{pattern}");
                        let count = counts.get_mut(&leaf).ok_or_else(|| {
                            EngineError::new(
                                "UNPLACED_BUS_INPUT",
                                format!("playable bus input is not arranged: {pattern}"),
                            )
                        })?;
                        if count_coverage {
                            *count += 1;
                        }
                    }
                }
                BusInputIr::Clip { clip } => {
                    let leaf = format!("clip:{clip}");
                    let count = counts.get_mut(&leaf).ok_or_else(|| {
                        EngineError::new(
                            "UNPLACED_BUS_INPUT",
                            format!("clip bus input is not arranged: {clip}"),
                        )
                    })?;
                    if count_coverage {
                        *count += 1;
                    }
                }
                BusInputIr::Bus { bus } => {
                    walk(
                        bus,
                        project,
                        audible,
                        counts,
                        visiting,
                        reachable,
                        count_coverage,
                    )?;
                }
                BusInputIr::Send { source, .. } => {
                    walk(source, project, audible, counts, visiting, reachable, false)?;
                }
                BusInputIr::Graph { .. } => {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "arrangement buses cannot consume an unplaced graph",
                    ));
                }
            }
        }
        if let Some(duck) = bus.duck.as_ref() {
            match &duck.source {
                DuckSourceIr::Bus { bus } => {
                    walk(bus, project, audible, counts, visiting, reachable, false)?;
                }
                DuckSourceIr::PlacedPattern { patterns } => {
                    if patterns.is_empty()
                        || patterns.windows(2).any(|pair| pair[0] >= pair[1])
                        || patterns
                            .iter()
                            .any(|pattern| !audible.contains(&format!("pattern:{pattern}")))
                    {
                        return Err(EngineError::new(
                            "UNPLACED_BUS_INPUT",
                            "a placed duck detector must name sorted arranged pattern taps",
                        ));
                    }
                }
                DuckSourceIr::GhostPattern { sources } => {
                    if sources.is_empty()
                        || sources
                            .windows(2)
                            .any(|pair| pair[0].source.pattern >= pair[1].source.pattern)
                        || sources.iter().any(|source| {
                            audible.contains(&format!("pattern:{}", source.source.pattern))
                        })
                    {
                        return Err(EngineError::new(
                            "INVALID_ROUTE",
                            "a ghost duck detector must name sorted detector-only patterns",
                        ));
                    }
                }
            }
        }
        visiting.remove(bus_id);
        Ok(())
    }
    let master = &project.masters[&project.roots.master];
    walk(
        &master.input,
        project,
        &audible,
        &mut counts,
        &mut visiting,
        &mut reachable,
        true,
    )?;
    if reachable.len() != project.buses.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "project contains a bus unreachable from the master",
        ));
    }
    if counts.values().any(|count| *count == 0) {
        return Err(EngineError::new(
            "UNROUTED_ARRANGEMENT_LAYER",
            "an arranged layer does not reach the master",
        ));
    }
    if counts.values().any(|count| *count > 1) {
        return Err(EngineError::new(
            "DOUBLE_ROUTED_ARRANGEMENT_LAYER",
            "an arranged layer reaches the master more than once",
        ));
    }
    Ok(())
}

fn validate_bus_input<'a>(
    project: &'a ProjectIr,
    bus: &'a super::types::BusIr,
) -> Result<Option<&'a GraphIr>> {
    if bus.duck.as_ref().is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "standalone sources cannot use detector routing",
        ));
    }
    if bus.inputs.is_empty() {
        return Err(EngineError::new(
            "UNROUTED_ARRANGEMENT_LAYER",
            "master bus has no input",
        ));
    }
    if bus.inputs.len() > 1 {
        return Err(EngineError::new(
            "DOUBLE_ROUTED_ARRANGEMENT_LAYER",
            "a standalone source accepts exactly one generated bus input",
        ));
    }
    match (&bus.inputs[0], project.standalone.source_kind.as_str()) {
        (BusInputIr::Arrangement { arrangement }, "arrangement") => {
            if arrangement != &project.roots.arrangement {
                return Err(EngineError::new(
                    "UNROUTED_ARRANGEMENT_LAYER",
                    "master bus consumes a different arrangement",
                ));
            }
            Ok(None)
        }
        (BusInputIr::Playable { patterns }, "playable") => {
            let playable =
                project.standalone.playable.as_ref().ok_or_else(|| {
                    EngineError::new("INVALID_IR", "playable source lacks metadata")
                })?;
            let declared = playable
                .sources
                .iter()
                .map(|source| source.pattern.as_str())
                .collect::<Vec<_>>();
            if patterns.iter().map(String::as_str).collect::<Vec<_>>() != declared {
                return Err(EngineError::new(
                    "UNROUTED_ARRANGEMENT_LAYER",
                    "standalone playable bus coverage differs from its layers",
                ));
            }
            Ok(None)
        }
        (BusInputIr::Graph { graph, root }, "signal" | "buffer" | "materialization") => {
            let graph_ir = project
                .dsp_graphs
                .get(graph)
                .ok_or_else(|| EngineError::new("INVALID_IR", "bus input graph is missing"))?;
            if graph_ir.id != *graph || graph_ir.root != *root {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "bus input graph/root linkage is inconsistent",
                ));
            }
            Ok(Some(graph_ir))
        }
        (BusInputIr::Send { .. }, _) => Err(EngineError::new(
            "INVALID_IR",
            "standalone sources cannot use send routing",
        )),
        _ => Err(EngineError::new(
            "INVALID_IR",
            "bus input kind does not match the project source",
        )),
    }
}

fn validate_arrangement_project(
    project: &ProjectIr,
    arrangement: &super::types::ArrangementIr,
) -> Result<()> {
    if project.standalone.duration_seconds.is_some() || project.standalone.playable.is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "arrangement projects must not carry standalone duration or playable metadata",
        ));
    }
    let metadata = project.standalone.arrangement.as_ref().ok_or_else(|| {
        EngineError::new("INVALID_IR", "arrangement source lacks duration metadata")
    })?;
    if arrangement.items.is_empty() {
        return Err(EngineError::new(
            "INVALID_IR",
            "an arrangement requires at least one section or clip instance",
        ));
    }
    let tempo_map = super::clock::compile_tempo_map(project)?;
    let validate_fades = |clip_id: &str, at: BeatTime, duration: BeatTime| -> Result<()> {
        let Some(adaptation) = &project.clips[clip_id].adaptation else {
            return Ok(());
        };
        let end = at
            .checked_add(duration)
            .map_err(|e| EngineError::new(e.code, e.message))?;
        let seconds = tempo_map
            .seconds_at(end)
            .map_err(|e| EngineError::new(e.code, e.message))?
            - tempo_map
                .seconds_at(at)
                .map_err(|e| EngineError::new(e.code, e.message))?;
        if adaptation.fade_in_ms > seconds * 1000.0 + 1e-7
            || adaptation.fade_out_ms > seconds * 1000.0 + 1e-7
        {
            return Err(EngineError::new(
                "INVALID_CLIP",
                "clip fades exceed its full timeline window",
            ));
        }
        Ok(())
    };
    let placements = super::arrangement::layout(project)?;
    let mut maximum_end = BeatTime::ZERO;
    let mut maximum_release = 0.0_f64;
    let mut voices = VoiceValidation::default();
    // Validate every serialized clip and every section-local clip reference,
    // including base definitions retained only as variation provenance. An
    // unused malformed record must not become a way around the native trust
    // boundary merely because the current item list selects a replacement.
    for (clip_id, clip) in &project.clips {
        validate_clip(project, clip_id, &clip.coordinate_scope)?;
    }
    for (section_id, section) in &project.sections {
        if section.id != *section_id {
            return Err(EngineError::new("INVALID_IR", "section record ID mismatch"));
        }
        let length = parse_beat(&section.length_beats)?;
        if length <= BeatTime::ZERO {
            return Err(EngineError::new(
                "INVALID_IR",
                "section length must be positive",
            ));
        }
        for clip_id in &section.clips {
            let (start, _, _) = validate_clip(project, clip_id, "section")?;
            if start >= length {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "section clip starts outside its half-open section extent",
                ));
            }
        }
    }
    for item in &arrangement.items {
        match item {
            ArrangementItemIr::Section {
                instance_id,
                section,
                local_overrides,
                ..
            } => {
                let placement = &placements[instance_id];
                let cursor = placement.start;
                let effective_id = local_overrides
                    .first()
                    .map(|override_ir| override_ir.replacement_section.as_str())
                    .unwrap_or(section.as_str());
                let section_ir = project.sections.get(effective_id).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "effective section definition is missing")
                })?;
                if section_ir.id != effective_id
                    || (section_ir.sources.is_empty() && section_ir.clips.is_empty())
                {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "section identity or contents are invalid",
                    ));
                }
                let length = parse_beat(&section_ir.length_beats)?;
                if length <= BeatTime::ZERO {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "section length must be positive",
                    ));
                }
                if section_ir
                    .sources
                    .windows(2)
                    .any(|pair| pair[0].source.pattern >= pair[1].source.pattern)
                {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "section sources must be sorted by pattern ID and unique",
                    ));
                }
                if section_ir.clips.windows(2).any(|pair| pair[0] >= pair[1]) {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "section clips must be sorted by clip ID and unique",
                    ));
                }
                for source in &section_ir.sources {
                    let cycle = parse_beat(&source.cycle_beats)?;
                    if cycle <= BeatTime::ZERO {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "section layer cycle must be positive",
                        ));
                    }
                    let (_, release) =
                        validate_playable_source(project, &source.source, &mut voices)?;
                    maximum_release = maximum_release.max(release);
                }
                for clip_id in &section_ir.clips {
                    let (start, duration, _) = validate_clip(project, clip_id, "section")?;
                    validate_fades(
                        clip_id,
                        cursor
                            .checked_add(start)
                            .map_err(|e| EngineError::new(e.code, e.message))?,
                        duration,
                    )?;
                    if start >= length {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "section clip starts outside its half-open section extent",
                        ));
                    }
                }
                maximum_end = maximum_end.max(placement.end);
            }
            ArrangementItemIr::Clip { clip, .. } => {
                let (start, duration, _) = validate_clip(project, clip, "arrangement")?;
                validate_fades(clip, start, duration)?;
                let end = start
                    .checked_add(duration)
                    .map_err(|error| EngineError::new(error.code, error.message))?;
                maximum_end = maximum_end.max(end);
            }
        }
    }
    let mut ghost_definitions =
        BTreeMap::<String, (String, u64, String, String, String, String)>::new();
    for bus in project.buses.values() {
        let Some(duck) = bus.duck.as_ref() else {
            continue;
        };
        match &duck.source {
            DuckSourceIr::GhostPattern { sources } => {
                for source in sources {
                    let cycle = parse_beat(&source.cycle_beats)?;
                    if cycle <= BeatTime::ZERO {
                        return Err(EngineError::new(
                            "INVALID_IR",
                            "ghost detector cycle must be positive",
                        ));
                    }
                    let (_, release) =
                        validate_playable_source(project, &source.source, &mut voices)?;
                    let signature = (
                        source.source.instrument.clone(),
                        source.source.gain_db.to_bits(),
                        source.source.duration_beats.numerator.clone(),
                        source.source.duration_beats.denominator.clone(),
                        source.cycle_beats.numerator.clone(),
                        source.cycle_beats.denominator.clone(),
                    );
                    if ghost_definitions
                        .insert(source.source.pattern.clone(), signature.clone())
                        .is_some_and(|previous| previous != signature)
                    {
                        return Err(EngineError::new(
                            "INVALID_ROUTE",
                            "one ghost pattern has conflicting detector definitions",
                        ));
                    }
                    let pattern = &project.patterns[&source.source.pattern];
                    if pattern.kind != "trigger-pattern" {
                        return Err(EngineError::new(
                            "UNSUPPORTED_SOURCE",
                            "ghost duck detectors must use trigger patterns",
                        ));
                    }
                    maximum_release = maximum_release.max(release);
                }
            }
            DuckSourceIr::PlacedPattern { patterns } => {
                for pattern in patterns {
                    let record = project.patterns.get(pattern).ok_or_else(|| {
                        EngineError::new("INVALID_IR", "placed duck detector pattern is missing")
                    })?;
                    if record.kind != "trigger-pattern" {
                        return Err(EngineError::new(
                            "UNSUPPORTED_SOURCE",
                            "placed duck detectors must use trigger patterns",
                        ));
                    }
                }
            }
            DuckSourceIr::Bus { .. } => {}
        }
    }
    let declared_duration = parse_beat(&metadata.duration_beats)?;
    if declared_duration != maximum_end
        || !metadata.tail_seconds.is_finite()
        || (metadata.tail_seconds - maximum_release).abs() > 1.0e-6
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "arrangement duration and tail must be compiler-derived",
        ));
    }
    Ok(())
}

fn validate_clip<'a>(
    project: &'a ProjectIr,
    clip_id: &str,
    expected_scope: &str,
) -> Result<(BeatTime, BeatTime, &'a String)> {
    let clip = project
        .clips
        .get(clip_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "clip definition is missing"))?;
    validate_id(&clip.id)?;
    validate_id(&clip.graph)?;
    if clip.id != clip_id
        || !matches!(clip.coordinate_scope.as_str(), "section" | "arrangement")
        || clip.coordinate_scope != expected_scope
        || !clip.gain_db.is_finite()
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "clip identity, coordinate scope, or gain is invalid",
        ));
    }
    let materialization_id = match clip.source_kind.as_str() {
        "signal" => {
            if !clip.asset.is_null()
                || !clip.materialization.is_null()
                || clip.adaptation.is_some()
                || clip.coordinate_scope != "arrangement"
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "continuous signal placement has invalid source metadata",
                ));
            }
            None
        }
        "buffer" => {
            let asset_id = clip
                .asset
                .as_str()
                .ok_or_else(|| EngineError::new("INVALID_IR", "buffer clip must name its asset"))?;
            if !clip.materialization.is_null() {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "buffer clip carries a materialization reference",
                ));
            }
            let asset = project
                .assets
                .get(asset_id)
                .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "clip asset is missing"))?;
            if asset.logical_name != asset_id {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "clip asset identity is inconsistent",
                ));
            }
            None
        }
        "materialization" => {
            if !clip.asset.is_null() {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "materialization clip carries an asset reference",
                ));
            }
            Some(clip.materialization.as_str().ok_or_else(|| {
                EngineError::new(
                    "INVALID_IR",
                    "materialization clip must name its materialization",
                )
            })?)
        }
        _ => {
            return Err(EngineError::new(
                "INVALID_IR",
                "clip sourceKind must be signal, buffer or materialization",
            ));
        }
    };
    let start = parse_beat(&clip.timeline_start)?;
    let duration = parse_beat(&clip.timeline_duration)?;
    if start < BeatTime::ZERO || duration <= BeatTime::ZERO {
        return Err(EngineError::new(
            "INVALID_IR",
            "clip start must be non-negative and duration must be positive",
        ));
    }
    let graph = project
        .dsp_graphs
        .get(&clip.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "clip graph is missing"))?;
    if graph.id != clip.graph
        || graph.root != clip.root
        || (clip.source_kind != "signal" && !graph.aliases.is_empty())
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "clip graph/root/aliases are inconsistent",
        ));
    }
    if clip.source_kind == "signal" {
        if graph.nodes.len() > 4096 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "continuous signal graph exceeds 4096 nodes",
            ));
        }
        let mut pending = vec![(graph.root.as_str(), 1_usize)];
        let mut depths = BTreeMap::new();
        while let Some((id, depth)) = pending.pop() {
            if depth > 256 {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "continuous signal graph depth exceeds 256",
                ));
            }
            if depths.get(id).is_some_and(|previous| *previous >= depth) {
                continue;
            }
            depths.insert(id, depth);
            let node = graph.nodes.get(id).ok_or_else(|| {
                EngineError::new("INVALID_IR", "continuous graph node is missing")
            })?;
            pending.extend(node.inputs.iter().map(|child| (child.as_str(), depth + 1)));
        }
        let extent = project.standalone.arrangement.as_ref().ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                "continuous signal requires finite arrangement extent",
            )
        })?;
        if start != BeatTime::ZERO || duration != parse_beat(&extent.duration_beats)? {
            return Err(EngineError::new(
                "INVALID_IR",
                "continuous signal placement must cover the project extent from zero",
            ));
        }
    }
    let plan = compile_plan(graph, &graph.root)?;
    validate_structural_hashes(&plan, project)?;
    if plan.nodes.len() != graph.nodes.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "clip graph contains unreachable nodes",
        ));
    }
    if clip.source_kind == "signal" {
        let mut expected_aliases = BTreeMap::new();
        for (id, node) in &graph.nodes {
            if node.kind.starts_with("voice-") || contains_relative_note(&node.parameters) {
                return Err(EngineError::new(
                    "UNBOUND_VOICE_CONTROL",
                    "continuous signals require project-scope nodes",
                ));
            }
            if let Some(alias) = &node.explicit_id {
                validate_id(alias)?;
                if expected_aliases.insert(alias.clone(), id.clone()).is_some() {
                    return Err(EngineError::new(
                        "DUPLICATE_ID",
                        "continuous graph has repeated explicit IDs",
                    ));
                }
            }
        }
        if graph.aliases != expected_aliases
            || expected_aliases
                .iter()
                .any(|(alias, id)| project.aliases.get(alias) != Some(id))
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "continuous graph aliases are inconsistent",
            ));
        }
    }
    let mut sample_players = 0_usize;
    let mut materialization_players = 0_usize;
    if let Some(adaptation) = &clip.adaptation {
        adaptation.validate()?;
        if let Some([_, end]) = adaptation.source_range_ms {
            let source_ms = if let Some(id) = materialization_id {
                project
                    .materializations
                    .get(id)
                    .map(|source| source.duration_ms + source.tail_ms)
            } else {
                // Source transforms can shorten an asset. Actual transformed
                // geometry is checked during preparation; the imported extent
                // is still an independent upper bound at admission.
                clip.asset
                    .as_str()
                    .and_then(|id| project.assets.get(id))
                    .map(|source| source.frames as f64 / f64::from(source.sample_rate) * 1000.0)
            };
            if source_ms.is_some_and(|duration| end > duration) {
                return Err(EngineError::new(
                    "INVALID_TIME_RANGE",
                    "clip source range exceeds its finite source",
                ));
            }
        }
        if plan.nodes.len() != 1 {
            return Err(EngineError::new(
                "INVALID_IR",
                "adapted clips require a single finite source player",
            ));
        }
    }
    for (record_id, node) in &graph.nodes {
        if &node.id != record_id
            || node.id.is_empty()
            || !node.structural_hash.starts_with("sha256:")
            || (clip.source_kind != "signal" && node.explicit_id.is_some())
            || !matches!(node.purity.as_str(), "pure" | "seeded")
            || (crate::dsp::stochastic_control::consumes_root_seed(&node.parameters)
                && node.purity != "seeded")
            || (node.purity == "seeded" && node.random_stream_id.is_none())
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "clip graph node identity is malformed",
            ));
        }
        validate_node(node, project)?;
        if node.kind == "sample-player" {
            sample_players += 1;
            if clip.source_kind != "signal"
                && string_param(&node.parameters, "logicalName")?
                    != clip.asset.as_str().unwrap_or("")
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "clip sample-player does not name its declared asset",
                ));
            }
        }
        if node.kind == "materialization-player" {
            materialization_players += 1;
            if clip.source_kind != "signal"
                && string_param(&node.parameters, "materialization")?
                    != materialization_id.unwrap_or("")
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "clip materialization-player does not name its declared materialization",
                ));
            }
        }
    }
    if let Some(materialization_id) = materialization_id {
        if sample_players != 0 || materialization_players != 1 {
            return Err(EngineError::new(
                "INVALID_IR",
                "materialization clip graph must contain exactly one materialization-player",
            ));
        }
        validate_materialization_record(project, materialization_id, graph)?;
    } else if clip.source_kind != "signal" && (sample_players != 1 || materialization_players != 0)
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "buffer clip graph must contain exactly one sample-player",
        ));
    }
    Ok((start, duration, &graph.id))
}

fn validate_playable_project(project: &ProjectIr) -> Result<()> {
    if project.standalone.duration_seconds.is_some() {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable standalone duration is expressed only as durationBeats",
        ));
    }
    let playable = project.standalone.playable.as_ref().ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            "playable standalone source lacks playable metadata",
        )
    })?;
    if playable.sources.is_empty() {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable standalone requires at least one layer",
        ));
    }
    // Layers are summed, so their order carries no meaning; requiring the
    // canonical ordering here keeps one project from having several valid
    // encodings, and rejects the duplicate pattern IDs whose note IDs would
    // otherwise collide across layers and break NoteOn/NoteOff pairing.
    if playable
        .sources
        .windows(2)
        .any(|pair| pair[0].pattern >= pair[1].pattern)
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable layers must be sorted by pattern ID and unique",
        ));
    }
    // Schema 2.6 already proved above that the bus graph's pattern coverage
    // exactly matches these sources. This validation now proves the content
    // and duration behind each covered layer.
    let duration = parse_beat(&playable.duration_beats)?;
    if duration <= BeatTime::ZERO {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable durationBeats must be positive",
        ));
    }
    if !playable.tail_seconds.is_finite() || playable.tail_seconds < 0.0 {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable tailSeconds must be finite and non-negative",
        ));
    }
    let mut maximum_release = 0.0_f64;
    let mut maximum_end = BeatTime::ZERO;
    let mut voices = VoiceValidation::default();
    for source in &playable.sources {
        let (end, release) = validate_playable_source(project, source, &mut voices)?;
        if end > maximum_end {
            maximum_end = end;
        }
        if release > maximum_release {
            maximum_release = release;
        }
    }
    // Derived, not declared: the tail must be the longest release, so an IR
    // cannot quietly lengthen its own render. The tolerance is one microsecond
    // because the template carries the release as f32, so a millisecond value
    // round-trips with about 1e-7 relative error -- far below anything that
    // could hide a meaningful discrepancy, and far above f32 noise.
    if (playable.tail_seconds - maximum_release).abs() > 1.0e-6 {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable tailSeconds must equal the longest instrument release",
        ));
    }
    if maximum_end != duration {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable durationBeats must equal the longest layer extent",
        ));
    }
    if project.patterns.len() != playable.sources.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable projects carry exactly the instruments, graphs and patterns their layers name",
        ));
    }
    // Aliases are the union over every layer's voice graph.
    if project.aliases.len() != voices.alias_targets.len()
        || project
            .aliases
            .iter()
            .any(|(alias, node)| voices.alias_targets.get(alias) != Some(&node))
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "project alias map does not match the union of the layer voice graphs",
        ));
    }
    Ok(())
}

// These proofs are local to one immutable project. Do not retain compiled
// graphs here: repeated instruments can share a graph but bind it differently.
#[derive(Default)]
struct VoiceValidation<'a> {
    alias_targets: BTreeMap<&'a String, &'a String>,
    graphs: BTreeSet<&'a String>,
    // Pitched sample patterns additionally require a player root note.
    instruments: BTreeMap<(&'a String, bool), ValidatedVoice>,
}

struct ValidatedVoice {
    release: f64,
    sample_count: Option<usize>,
}

impl ValidatedVoice {
    fn check_selection(&self, pattern: &PatternIr) -> Result<()> {
        if let Some(count) = self.sample_count {
            if pattern
                .events
                .iter()
                .any(|event| event.sample_index.is_none_or(|index| index >= count))
            {
                return Err(EngineError::new(
                    "INVALID_VARIANT_INDEX",
                    "sample event selection is missing or outside its bank",
                ));
            }
        } else if pattern
            .events
            .iter()
            .any(|event| event.sample_index.is_some())
        {
            return Err(EngineError::new(
                "INVALID_VARIANT_INDEX",
                "synthesis events cannot select sample entries",
            ));
        }
        Ok(())
    }
}

/// Validates one playable layer: its instrument, its voice-template graph, and
/// its pattern. Returns the layer's maximum note end in beats and its amplitude
/// release in seconds, and collects the graph's aliases so the caller can check
/// the project-level union.
fn validate_playable_source<'a>(
    project: &'a ProjectIr,
    source: &super::types::PlayableSourceIr,
    voices: &mut VoiceValidation<'a>,
) -> Result<(BeatTime, f64)> {
    let instrument = project.instruments.get(&source.instrument).ok_or_else(|| {
        EngineError::new("INVALID_IR", "playable source refers to missing instrument")
    })?;
    let graph = project
        .dsp_graphs
        .get(&instrument.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable layer voice graph is missing"))?;
    if instrument.id != source.instrument
        || graph.id != instrument.graph
        || graph.root != instrument.root
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "instrument graph/root linkage is inconsistent",
        ));
    }
    if instrument.max_voices == 0
        || !matches!(instrument.steal.as_str(), "oldest" | "quietest" | "none")
    {
        return Err(EngineError::new(
            "INVALID_INSTRUMENT",
            "instrument maxVoices/steal is invalid",
        ));
    }
    validate_id(&instrument.id)?;
    validate_id(&instrument.graph)?;
    if let Some(group) = &instrument.choke_group {
        validate_id(group)?;
    }
    if let Some(stream) = &instrument.random_stream_id {
        validate_id(stream)?;
    }
    if instrument
        .articulations
        .iter()
        .any(|articulation| articulation.is_empty())
        || instrument
            .articulations
            .windows(2)
            .any(|pair| pair[0] >= pair[1])
    {
        return Err(EngineError::new(
            "INVALID_ARTICULATION",
            "instrument articulations must be sorted and unique",
        ));
    }
    let mut parameter_names = BTreeSet::new();
    for parameter in &instrument.parameters {
        validate_id(&parameter.name)?;
        if parameter.path != format!("parameters.{}", parameter.name)
            || !parameter_names.insert(&parameter.name)
            || parameter.default.is_null()
            || parameter.min.as_ref().is_some_and(|value| value.is_null())
            || parameter.max.as_ref().is_some_and(|value| value.is_null())
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "instrument parameter definition is malformed",
            ));
        }
        if let Some(unit) = &parameter.unit {
            validate_id(unit)?;
        }
        // Every declared parameter is read by the control evaluator and may be
        // rebound by pattern events, so each one has to carry a unit and
        // numeric bounds the engine can actually compare against.
        let unit = parameter.unit.as_deref().ok_or_else(|| {
            EngineError::new(
                "INVALID_INSTRUMENT",
                "an instrument parameter must declare its unit",
            )
        })?;
        let default = parameter_number(&parameter.default, unit)?;
        for bound in [&parameter.min, &parameter.max].into_iter().flatten() {
            parameter_number(bound, unit)?;
        }
        if parameter
            .min
            .as_ref()
            .is_some_and(|min| parameter_number(min, unit).is_ok_and(|min| default < min))
            || parameter
                .max
                .as_ref()
                .is_some_and(|max| parameter_number(max, unit).is_ok_and(|max| default > max))
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                format!("parameter {} default is outside its bounds", parameter.name),
            ));
        }
    }
    let mut variant_names = BTreeSet::new();
    for variant in &instrument.variants {
        validate_id(&variant.name)?;
        if !variant_names.insert(&variant.name) {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "instrument variant names must be unique",
            ));
        }
        if variant.parameters.kind != "parameter-binding-v1"
            || variant.parameters.variant.is_some()
            || variant.parameters.values.len() != instrument.parameters.len()
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                format!(
                    "variant {} must be one complete parameter-binding-v1",
                    variant.name
                ),
            ));
        }
        validate_parameter_values(&variant.parameters.values, instrument, "variant")?;
    }
    let pattern = project.patterns.get(&source.pattern).ok_or_else(|| {
        EngineError::new("INVALID_IR", "playable source refers to missing pattern")
    })?;
    let pattern_end = validate_pattern(pattern, instrument)?;
    // A layer declares its own extent. It may exceed the last note end -- a
    // pattern's final slot can be a rest, and the loop still occupies it -- but
    // it may never fall short, which would truncate a note that was scheduled.
    let extent = parse_beat(&source.duration_beats)?;
    if extent <= BeatTime::ZERO || extent < pattern_end {
        return Err(EngineError::new(
            "INVALID_IR",
            "playable layer durationBeats must be positive and cover its last note end",
        ));
    }
    if pattern.id != source.pattern || pattern.instrument != instrument.id {
        return Err(EngineError::new(
            "INVALID_IR",
            "pattern/instrument linkage is inconsistent",
        ));
    }
    let pitched = pattern.kind == "note-pattern";
    let key = (&instrument.id, pitched);
    if let Some(voice) = voices.instruments.get(&key) {
        voice.check_selection(pattern)?;
        return Ok((extent, voice.release));
    }
    // Establish acyclic topology before the recursive voice compiler runs.
    let plan = if voices.graphs.contains(&graph.id) {
        None
    } else {
        Some(compile_plan(graph, &graph.root)?)
    };
    let template = compile_voice_template(graph, instrument)?;
    let sample_count = if let VoiceTemplate::Sample(sample) = &template {
        validate_sample_sources(project, sample)?;
        if pitched {
            sample.require_pitch()?;
        }
        Some(sample.sources.len())
    } else {
        None
    };
    let release = template.release_seconds();
    let voice = ValidatedVoice {
        release,
        sample_count,
    };
    voice.check_selection(pattern)?;
    let mut parameter_reads = BTreeSet::new();
    for node in graph.nodes.values() {
        validate_parameter_reads(&node.parameters, instrument, &mut parameter_reads)?;
    }
    // A declared parameter no control reads is a knob wired to nothing: an
    // event could bind it and change no sample. Refuse it here rather than let
    // a `.set()` on it be accepted and silently inaudible.
    if let Some(unread) = instrument
        .parameters
        .iter()
        .find(|parameter| !parameter_reads.contains(&parameter.name))
    {
        return Err(EngineError::new(
            "INVALID_PARAMETER",
            format!(
                "declared parameter {} is never read by the voice template",
                unread.name
            ),
        ));
    }
    // The project is immutable throughout this validation pass. Shared voice
    // graphs need their graph-only proofs once; patterns and instrument-specific
    // bindings above still need validation for every source.
    if let Some(plan) = plan {
        validate_structural_hashes(&plan, project)?;
        if plan.nodes.len() != graph.nodes.len() {
            return Err(EngineError::new(
                "INVALID_IR",
                "voice template contains unreachable nodes",
            ));
        }
        let mut explicit_ids = BTreeSet::new();
        for (record_id, node) in &graph.nodes {
            if &node.id != record_id
                || node.id.is_empty()
                || !node.structural_hash.starts_with("sha256:")
                || !matches!(node.purity.as_str(), "pure" | "seeded")
                || (crate::dsp::stochastic_control::consumes_root_seed(&node.parameters)
                    && node.purity != "seeded")
                || (node.purity == "seeded" && node.random_stream_id.is_none())
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "voice template node identity/purity is malformed",
                ));
            }
            if let Some(id) = &node.explicit_id {
                validate_id(id)?;
                if !explicit_ids.insert(id) || project.aliases.get(id) != Some(record_id) {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "voice template explicit ID/alias is invalid",
                    ));
                }
            }
        }
        if explicit_ids.len() != graph.aliases.len()
            || graph
                .aliases
                .values()
                .any(|node| !graph.nodes.contains_key(node))
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "voice template alias map is invalid",
            ));
        }
        for (alias, node) in &graph.aliases {
            if voices
                .alias_targets
                .insert(alias, node)
                .is_some_and(|previous| previous != node)
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "playable layers declare conflicting aliases",
                ));
            }
        }
        voices.graphs.insert(&graph.id);
    }
    voices.instruments.insert(key, voice);
    Ok((extent, release))
}

/// The number a declared or bound parameter value carries. A `scalar`
/// parameter is a plain number; everything else is a typed `{unit, value}`.
fn parameter_number(value: &Value, unit: &str) -> Result<f64> {
    let number = if unit == "scalar" {
        Some(value.as_f64().ok_or_else(|| {
            EngineError::new("UNIT_MISMATCH", "scalar parameter value must be a number")
        })?)
    } else if value.get("unit").and_then(Value::as_str) == Some(unit) {
        value.get("value").and_then(Value::as_f64)
    } else {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("parameter value must use {unit}"),
        ));
    };
    number
        .filter(|number| number.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "parameter value must be finite"))
}

/// Finds the declaration a name refers to, refusing an unknown name.
fn bindable_parameter<'a>(
    instrument: &'a super::types::InstrumentIr,
    name: &str,
) -> Result<&'a super::types::InstrumentParameterIr> {
    instrument
        .parameters
        .iter()
        .find(|parameter| parameter.name == name)
        .ok_or_else(|| {
            EngineError::new(
                "UNKNOWN_PARAM",
                format!(
                    "instrument {} does not declare parameter {name}",
                    instrument.id
                ),
            )
        })
}

fn validate_parameter_values(
    values: &BTreeMap<String, Value>,
    instrument: &super::types::InstrumentIr,
    owner: &str,
) -> Result<()> {
    for (name, value) in values {
        let declared = bindable_parameter(instrument, name)?;
        let unit = declared.unit.as_deref().unwrap_or("scalar");
        let bound = parameter_number(value, unit)?;
        if declared
            .min
            .as_ref()
            .is_some_and(|min| parameter_number(min, unit).is_ok_and(|min| bound < min))
            || declared
                .max
                .as_ref()
                .is_some_and(|max| parameter_number(max, unit).is_ok_and(|max| bound > max))
        {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                format!("{owner} binds {name} outside its declared bounds"),
            ));
        }
    }
    Ok(())
}

/// Checks every `rel-parameter` a voice template reads against the instrument's
/// own declaration. The control carries its default so it can be evaluated
/// without a lookup; that copy is only trustworthy if the engine re-derives the
/// agreement rather than assuming the compiler wrote both sides consistently.
fn validate_parameter_reads(
    value: &Value,
    instrument: &super::types::InstrumentIr,
    read: &mut BTreeSet<String>,
) -> Result<()> {
    match value {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("rel-parameter") {
                let parameters = map.get("parameters").ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "rel-parameter has no parameters")
                })?;
                let name = parameters
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "rel-parameter name is missing")
                    })?;
                let declared = bindable_parameter(instrument, name)?;
                let unit = map.get("unit").and_then(Value::as_str).unwrap_or_default();
                if declared.unit.as_deref() != Some(unit) {
                    return Err(EngineError::new(
                        "UNIT_MISMATCH",
                        format!("parameter {name} is declared in another unit"),
                    ));
                }
                if parameters.get("default") != Some(&declared.default) {
                    return Err(EngineError::new(
                        "INVALID_INSTRUMENT",
                        format!("parameter {name} is read with a default it does not declare"),
                    ));
                }
                read.insert(name.to_owned());
            }
            for entry in map.values() {
                validate_parameter_reads(entry, instrument, read)?;
            }
            Ok(())
        }
        Value::Array(entries) => entries
            .iter()
            .try_for_each(|entry| validate_parameter_reads(entry, instrument, read)),
        _ => Ok(()),
    }
}

/// Preserve the authored note coordinates even when arithmetic fails only
/// after a pattern has been repeated or placed later in an arrangement.
pub(crate) fn pattern_time_error(
    pattern_id: &str,
    event: &super::types::PatternEventIr,
    field: &str,
    error: EngineError,
) -> EngineError {
    // Decimal values are for display only. Keep the exact IR fractions in details.
    let beats = |value: &super::types::BeatRationalIr| match BeatTime::from_decimal_strings(
        &value.numerator,
        &value.denominator,
    ) {
        Ok(t) => (t.numerator() as f64 / t.denominator() as f64).to_string(),
        Err(_) => format!("{}/{}", value.numerator, value.denominator),
    };
    let mut message = format!(
        "Pattern '{pattern_id}', note {} (MIDI {}) starts at {} beats and lasts {} beats. Cannot compute its {field} because {}.",
        event.occurrence_index.saturating_add(1),
        event.pitch.midi,
        beats(&event.onset),
        beats(&event.duration),
        error.message
    );
    if error.code == "PATTERN_RESOURCE_LIMIT" {
        message.push_str(" Try fewer decimal places for the offset, duration or gate.");
    }
    EngineError {
        code: error.code,
        message,
        details: Some(json!({
            "patternId": pattern_id, "eventId": event.id, "eventIndex": event.occurrence_index,
            "midi": event.pitch.midi, "field": field, "gate": event.gate,
            "onset": { "numerator": event.onset.numerator, "denominator": event.onset.denominator },
            "duration": { "numerator": event.duration.numerator, "denominator": event.duration.denominator },
        })),
    }
}

fn validate_pattern(
    pattern: &PatternIr,
    instrument: &super::types::InstrumentIr,
) -> Result<BeatTime> {
    if !matches!(pattern.kind.as_str(), "note-pattern" | "trigger-pattern") {
        return Err(EngineError::new("INVALID_IR", "unsupported pattern kind"));
    }
    validate_id(&pattern.id)?;
    validate_id(&pattern.instrument)?;
    let mut ids = BTreeSet::new();
    let mut occurrences = BTreeSet::new();
    let mut previous: Option<(BeatTime, i16, usize)> = None;
    let mut maximum_end = BeatTime::ZERO;
    for event in &pattern.events {
        validate_id(&event.id)?;
        if !occurrences.insert(event.occurrence_index) {
            return Err(EngineError::new(
                "INVALID_IR",
                "pattern occurrenceIndex must be unique",
            ));
        }
        if !ids.insert(&event.id)
            || !(0..=127).contains(&event.pitch.midi)
            || !event.pitch.frequency_hz.is_finite()
            || event.pitch.frequency_hz <= 0.0
            || !event.velocity.is_finite()
            || !(0.0..=1.0).contains(&event.velocity)
            || !event.gate.is_finite()
            || !(0.0..=1.0).contains(&event.gate)
        {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "pattern note has invalid identity, pitch, velocity, or gate",
            ));
        }
        if pattern.kind == "trigger-pattern"
            && (event.pitch.midi != 60
                || event.velocity != 0.8
                || event.gate != 1.0
                || event.articulation.is_some())
        {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "trigger patterns must carry the canonical trigger pitch, velocity, gate, and no articulation",
            ));
        }
        let onset = parse_beat(&event.onset)
            .map_err(|error| pattern_time_error(&pattern.id, event, "onset", error))?;
        let duration = parse_beat(&event.duration)
            .map_err(|error| pattern_time_error(&pattern.id, event, "duration", error))?;
        if onset.is_negative() || duration <= BeatTime::ZERO {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "standalone note onset must be non-negative and duration positive",
            ));
        }
        let expected_frequency = 440.0_f32 * 2.0_f32.powf((event.pitch.midi as f32 - 69.0) / 12.0);
        if ((event.pitch.frequency_hz - expected_frequency) / expected_frequency).abs() > 1.0e-5 {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "pitch MIDI and frequencyHz disagree",
            ));
        }
        if let Some(articulation) = &event.articulation
            && (articulation.is_empty()
                || instrument
                    .articulations
                    .binary_search(articulation)
                    .is_err())
        {
            return Err(EngineError::new(
                "UNKNOWN_ARTICULATION",
                "pattern refers to unsupported articulation",
            ));
        }
        if let Some(bindings) = &event.parameters {
            if bindings.kind != "parameter-binding-v1"
                || (bindings.variant.is_none() && bindings.values.is_empty())
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "an event parameter binding must select a variant or contain values",
                ));
            }
            if let Some(name) = &bindings.variant
                && !instrument
                    .variants
                    .iter()
                    .any(|variant| &variant.name == name)
            {
                return Err(EngineError::new(
                    "UNKNOWN_VARIANT_NAME",
                    format!("instrument {} has no variant {name}", instrument.id),
                ));
            }
            validate_parameter_values(&bindings.values, instrument, "event")?;
        }
        let current = (onset, event.pitch.midi, event.occurrence_index);
        if previous.is_some_and(|last| last > current) {
            return Err(EngineError::new(
                "INVALID_IR",
                "pattern events are not in canonical order",
            ));
        }
        previous = Some(current);
        let end = onset.checked_add(duration).map_err(|error| {
            pattern_time_error(
                &pattern.id,
                event,
                "end",
                EngineError::new(error.code, error.message),
            )
        })?;
        if end > maximum_end {
            maximum_end = end;
        }
    }
    if !pattern.events.is_empty()
        && !(0..pattern.events.len()).all(|index| occurrences.contains(&index))
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "pattern occurrenceIndex values must be contiguous from zero",
        ));
    }
    Ok(maximum_end)
}

fn parse_beat(value: &super::types::BeatRationalIr) -> Result<BeatTime> {
    let beat = BeatTime::from_decimal_strings(&value.numerator, &value.denominator)
        .map_err(|error| EngineError::new(error.code, error.message))?;
    if beat.numerator().to_string() != value.numerator
        || beat.denominator().to_string() != value.denominator
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "beat rational must be reduced canonical decimal strings",
        ));
    }
    Ok(beat)
}

fn validate_structural_hashes(plan: &ExecutionPlan, project: &ProjectIr) -> Result<()> {
    use crate::ir::canonical::{canonical_json, sha256_prefixed};
    let mut verified = Vec::<String>::with_capacity(plan.nodes.len());
    for node in &plan.nodes {
        let input_hashes = node
            .input_indices
            .iter()
            .map(|index| verified[*index].clone())
            .collect::<Vec<_>>();
        let parameters = if node.ir.kind == "materialization-player" {
            let materialization = string_param(&node.ir.parameters, "materialization")?;
            let record = project
                .materializations
                .get(materialization)
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_IR",
                        format!("missing materialization: {materialization}"),
                    )
                })?;
            json!({ "structuralHash": record.structural_hash })
        } else if node.ir.kind == "voice-sample-player" {
            sample_semantic_parameters(&node.ir.parameters, Some(project))?
        } else if node.ir.kind == "sample-player" {
            let name = string_param(&node.ir.parameters, "logicalName")?;
            let asset = project.assets.get(name).ok_or_else(|| {
                EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}"))
            })?;
            json!({ "contentHash": asset_object_hash(asset)?, "transforms": node.ir.parameters.get("transforms").cloned().unwrap_or_else(|| json!([])) })
        } else if node.ir.kind == "convolve" {
            let impulse =
                node.ir.parameters.get("impulse").ok_or_else(|| {
                    EngineError::new("INVALID_IR", "convolution impulse is missing")
                })?;
            let name = string_param(impulse, "logicalName")?;
            let asset = project.assets.get(name).ok_or_else(|| {
                EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}"))
            })?;
            json!({
                "impulse": {
                    "contentHash": asset_object_hash(asset)?,
                    "transforms": impulse.get("transforms").cloned().unwrap_or_else(|| json!([])),
                },
                "mix": node.ir.parameters.get("mix").cloned().unwrap_or(Value::Null),
            })
        } else {
            node.ir.parameters.clone()
        };
        let mut semantic = Map::new();
        semantic.insert("type".to_owned(), Value::String(node.ir.kind.clone()));
        semantic.insert("parameters".to_owned(), parameters);
        semantic.insert(
            "inputHashes".to_owned(),
            serde_json::to_value(input_hashes)?,
        );
        if let Some(stream) = &node.ir.random_stream_id {
            semantic.insert("randomStreamId".to_owned(), Value::String(stream.clone()));
        }
        let computed = sha256_prefixed(canonical_json(&Value::Object(semantic))?.as_bytes());
        if computed != node.ir.structural_hash {
            return Err(EngineError::new(
                "INVALID_IR",
                format!("structural hash mismatch for {}", node.ir.id),
            ));
        }
        verified.push(computed);
    }
    Ok(())
}

pub(crate) fn validate_id(id: &str) -> Result<()> {
    let mut chars = id.chars();
    let first = chars
        .next()
        .ok_or_else(|| EngineError::new("INVALID_ID", "empty ID"))?;
    if id.len() > 128
        || !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(EngineError::new(
            "INVALID_ID",
            format!("invalid public ID: {id}"),
        ));
    }
    Ok(())
}

fn validate_node(node: &NodeIr, project: &ProjectIr) -> Result<()> {
    match node.kind.as_str() {
        "oscillator" => {
            expect_keys(
                &node.parameters,
                &["wave", "frequency", "antialias", "width"],
            )?;
            expect_inputs(node, 0, Some(0))?;
            let wave = string_param(&node.parameters, "wave")?;
            if !matches!(wave, "sine" | "saw" | "square" | "triangle") {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("unknown waveform: {wave}"),
                ));
            }
            validate_positive_mod(&node.parameters, "frequency", "hz", false)?;
            if node
                .parameters
                .get("antialias")
                .and_then(Value::as_bool)
                .is_none()
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "oscillator antialias must be boolean",
                ));
            }
            if node.parameters.get("width").is_some() {
                validate_bounded_mod(&node.parameters, "width", "norm", 0.0, 1.0, false)?;
            }
        }
        "noise" => {
            expect_keys(&node.parameters, &["kind"])?;
            expect_inputs(node, 0, Some(0))?;
            let kind = string_param(&node.parameters, "kind")?;
            if !matches!(kind, "white" | "pink" | "brown" | "blue") {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("unknown noise kind: {kind}"),
                ));
            }
        }
        "dc" => {
            expect_keys(&node.parameters, &["value"])?;
            expect_inputs(node, 0, Some(0))?;
            finite_number(&node.parameters, "value")?;
        }
        "multiply-scalar" => {
            expect_keys(&node.parameters, &["value"])?;
            expect_inputs(node, 1, Some(1))?;
            finite_number(&node.parameters, "value")?;
        }
        "impulse" => {
            expect_keys(&node.parameters, &[])?;
            expect_inputs(node, 0, Some(0))?;
        }
        "mix" => {
            expect_keys(&node.parameters, &[])?;
            expect_inputs(node, 1, None)?;
        }
        "multiply" => {
            expect_keys(&node.parameters, &[])?;
            expect_inputs(node, 2, Some(2))?;
        }
        "multiply-control" => {
            expect_keys(&node.parameters, &["control"])?;
            expect_inputs(node, 1, Some(1))?;
            let value = node
                .parameters
                .get("control")
                .ok_or_else(|| EngineError::new("INVALID_IR", "missing control"))?;
            parse_modulated(value, "norm", false)?;
        }
        "gain" => {
            expect_keys(&node.parameters, &["amount"])?;
            expect_inputs(node, 1, Some(1))?;
            validate_mod(&node.parameters, "amount", "db-gain", false)?;
        }
        "pan" => {
            expect_keys(&node.parameters, &["position", "law"])?;
            expect_inputs(node, 1, Some(1))?;
            validate_bounded_mod(&node.parameters, "position", "bipolar", -1.0, 1.0, false)?;
            if !matches!(
                string_param(&node.parameters, "law")?,
                "equal-power" | "linear"
            ) {
                return Err(EngineError::new("INVALID_IR", "unknown pan law"));
            }
        }
        "svf12" => {
            expect_keys(&node.parameters, &["mode", "cutoff", "q"])?;
            expect_inputs(node, 1, Some(1))?;
            validate_positive_mod(&node.parameters, "cutoff", "hz", false)?;
            validate_positive_mod(&node.parameters, "q", "q", false)?;
            if !matches!(
                string_param(&node.parameters, "mode")?,
                "lowpass" | "highpass" | "bandpass" | "notch"
            ) {
                return Err(EngineError::new("INVALID_IR", "unknown SVF mode"));
            }
        }
        "delay" => {
            expect_keys(
                &node.parameters,
                &["time", "feedback", "damping", "maxTail"],
            )?;
            expect_inputs(node, 1, Some(1))?;
            super::control_bounds::parameter(&node.parameters["time"], "ms", false)?
                .within(0.0, 60000.0, false)?;
            super::control_bounds::parameter(&node.parameters["feedback"], "norm", false)?
                .within(0.0, 1.0, false)?;
            bounded_unit(&node.parameters, "damping", "norm", 0.0, 1.0)?;
            if node.parameters.get("maxTail").is_some() {
                nonnegative_unit(&node.parameters, "maxTail", "ms")?;
            }
        }
        "convolve" => {
            expect_keys(&node.parameters, &["impulse", "mix"])?;
            if node.parameters.as_object().map(Map::len) != Some(2) {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "convolution parameters must contain exactly impulse and mix",
                ));
            }
            expect_inputs(node, 1, Some(1))?;
            validate_tagged_unit_shape(
                node.parameters
                    .get("mix")
                    .ok_or_else(|| EngineError::new("INVALID_IR", "convolution mix is missing"))?,
                "convolution mix",
            )?;
            bounded_unit(&node.parameters, "mix", "norm", 0.0, 1.0)?;
            validate_buffer_reference(
                node.parameters.get("impulse").ok_or_else(|| {
                    EngineError::new("INVALID_IR", "convolution impulse is missing")
                })?,
                project,
            )?;
        }
        "saturate" => {
            expect_keys(&node.parameters, &["amount", "kind"])?;
            expect_inputs(node, 1, Some(1))?;
            // A modulated amount is an instrument-voice shape: the standalone
            // node processor reads one amount for the whole render.
            if node
                .parameters
                .get("amount")
                .is_some_and(crate::ir::control::is_modulated)
            {
                return Err(EngineError::new(
                    "UNSUPPORTED_ARCHITECTURE_OPTION",
                    "a modulated saturation amount is only supported inside an instrument voice",
                ));
            }
            bounded_unit(&node.parameters, "amount", "norm", 0.0, 1.0)?;
            if !matches!(
                string_param(&node.parameters, "kind")?,
                "soft" | "tape" | "tube" | "transistor"
            ) {
                return Err(EngineError::new("INVALID_IR", "unknown saturation kind"));
            }
        }
        "clip" => {
            expect_keys(&node.parameters, &["ceiling", "mode"])?;
            expect_inputs(node, 1, Some(1))?;
            unit_value(&node.parameters, "ceiling", "dbfs")?;
            if !matches!(string_param(&node.parameters, "mode")?, "hard" | "soft") {
                return Err(EngineError::new("INVALID_IR", "unknown clip mode"));
            }
        }
        "sample-player" => {
            expect_keys(&node.parameters, &["logicalName", "transforms"])?;
            expect_inputs(node, 0, Some(0))?;
            validate_buffer_reference(&node.parameters, project)?;
        }
        "materialization-player" => {
            expect_keys(&node.parameters, &["materialization"])?;
            expect_inputs(node, 0, Some(0))?;
            let materialization = string_param(&node.parameters, "materialization")?;
            if !project.materializations.contains_key(materialization) {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("materialization player refers to missing record: {materialization}"),
                ));
            }
        }
        other => {
            return Err(EngineError::new(
                "UNSUPPORTED_NODE",
                format!("unsupported DSP node: {other}"),
            ));
        }
    }
    Ok(())
}

fn exact_object<'a>(
    value: &'a Value,
    keys: &[&str],
    label: &str,
) -> Result<&'a Map<String, Value>> {
    let object = value
        .as_object()
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("{label} must be an object")))?;
    if object.len() != keys.len() || keys.iter().any(|key| !object.contains_key(*key)) {
        return Err(EngineError::new(
            "INVALID_IR",
            format!("{label} has a missing or unknown field"),
        ));
    }
    Ok(object)
}

fn validate_tagged_unit_shape(value: &Value, label: &str) -> Result<()> {
    exact_object(value, &["unit", "value"], label)?;
    Ok(())
}

fn validate_buffer_reference(reference: &Value, project: &ProjectIr) -> Result<()> {
    exact_object(
        reference,
        &["logicalName", "transforms"],
        "buffer reference",
    )?;
    let name = string_param(reference, "logicalName")?;
    let asset = project
        .assets
        .get(name)
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", format!("sample not locked: {name}")))?;
    if asset.logical_name != name
        || asset.frames == 0
        || asset.sample_rate == 0
        || !matches!(asset.channels, 1 | 2)
    {
        return Err(EngineError::new(
            "INVALID_SAMPLE",
            "buffer asset metadata must be nonempty mono or stereo PCM",
        ));
    }
    let transforms = reference
        .get("transforms")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::new("INVALID_IR", "buffer transforms must be an array"))?;
    for transform in transforms {
        let kind = transform
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| EngineError::new("INVALID_IR", "buffer transform type is missing"))?;
        match kind {
            "slice" => {
                exact_object(transform, &["type", "range"], "slice transform")?;
                let range = transform.get("range").unwrap();
                exact_object(range, &["kind", "start", "end"], "slice range")?;
                if range.get("kind").and_then(Value::as_str) != Some("time-range") {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "slice range kind is invalid",
                    ));
                }
                validate_tagged_unit_shape(range.get("start").unwrap(), "slice range start")?;
                validate_tagged_unit_shape(range.get("end").unwrap(), "slice range end")?;
                let start = nonnegative_unit(range, "start", "seconds")?;
                let end = positive_unit(range, "end", "seconds")?;
                if end <= start {
                    return Err(EngineError::new(
                        "INVALID_TIME_RANGE",
                        "slice range must be positive and ordered",
                    ));
                }
            }
            "reverse" => {
                exact_object(transform, &["type"], "reverse transform")?;
            }
            "fade" => {
                exact_object(transform, &["type", "in", "out", "curve"], "fade transform")?;
                validate_tagged_unit_shape(transform.get("in").unwrap(), "fade in")?;
                validate_tagged_unit_shape(transform.get("out").unwrap(), "fade out")?;
                nonnegative_unit(transform, "in", "ms")?;
                nonnegative_unit(transform, "out", "ms")?;
                if !matches!(
                    string_param(transform, "curve")?,
                    "linear" | "exponential" | "logarithmic" | "step"
                ) {
                    return Err(EngineError::new("INVALID_IR", "fade curve is invalid"));
                }
            }
            "trim" => {
                exact_object(
                    transform,
                    &["type", "threshold", "head", "tail"],
                    "trim transform",
                )?;
                validate_tagged_unit_shape(transform.get("threshold").unwrap(), "trim threshold")?;
                unit_value(transform, "threshold", "dbfs")?;
                if transform.get("head").and_then(Value::as_bool).is_none()
                    || transform.get("tail").and_then(Value::as_bool).is_none()
                {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "trim head and tail must be boolean",
                    ));
                }
            }
            _ => {
                return Err(EngineError::new(
                    "UNSUPPORTED_CONVERSION",
                    "unsupported buffer transform",
                ));
            }
        }
    }
    Ok(())
}

fn expect_keys(object: &Value, allowed: &[&str]) -> Result<()> {
    let parameters = object
        .as_object()
        .ok_or_else(|| EngineError::new("INVALID_IR", "node parameters must be an object"))?;
    if let Some(key) = parameters
        .keys()
        .find(|key| !allowed.contains(&key.as_str()))
    {
        return Err(EngineError::new(
            "UNKNOWN_PARAM",
            format!("unknown node parameter: {key}"),
        ));
    }
    Ok(())
}

fn expect_inputs(node: &NodeIr, minimum: usize, maximum: Option<usize>) -> Result<()> {
    if node.inputs.len() < minimum || maximum.is_some_and(|max| node.inputs.len() > max) {
        return Err(EngineError::new(
            "INVALID_IR",
            format!("{} has invalid input arity", node.kind),
        ));
    }
    Ok(())
}

fn validate_mod(parameters: &Value, key: &str, unit: &str, in_voice: bool) -> Result<()> {
    let value = parameters
        .get(key)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing parameter: {key}")))?;
    if is_modulated(value) {
        parse_modulated(value, unit, in_voice).map(|_| ())
    } else {
        unit_value(parameters, key, unit).map(|_| ())
    }
}

fn validate_positive_mod(parameters: &Value, key: &str, unit: &str, in_voice: bool) -> Result<()> {
    let value = parameters
        .get(key)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing parameter: {key}")))?;
    if is_modulated(value) {
        parse_modulated(value, unit, in_voice).map(|_| ())
    } else {
        positive_unit(parameters, key, unit).map(|_| ())
    }
}

fn validate_bounded_mod(
    parameters: &Value,
    key: &str,
    unit: &str,
    min: f64,
    max: f64,
    in_voice: bool,
) -> Result<()> {
    let value = parameters
        .get(key)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing parameter: {key}")))?;
    if is_modulated(value) {
        parse_modulated(value, unit, in_voice).map(|_| ())
    } else {
        bounded_unit(parameters, key, unit, min, max).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pattern_overflow_identifies_the_note_and_preserves_exact_timing() {
        let project: ProjectIr =
            serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json"))
                .unwrap();
        // Buğu's first pad note as emitted before nudges used decimal beat values.
        let pattern: PatternIr = serde_json::from_value(json!({
            "id": "atrium", "kind": "note-pattern", "instrument": "synth",
            "events": [{
                "id": "note-4ef670e2de0153e3d5174643", "occurrenceIndex": 0,
                "pitch": { "midi": 45, "frequencyHz": 110 }, "velocity": 0.72, "gate": 1,
                "onset": { "numerator": "5404319552844595", "denominator": "144115188075855872" },
                "duration": { "numerator": "1493", "denominator": "100" }
            }]
        }))
        .unwrap();
        let error = validate_pattern(&pattern, &project.instruments["synth"]).unwrap_err();
        assert_eq!(error.code, "PATTERN_RESOURCE_LIMIT");
        assert!(error.message.contains("Pattern 'atrium', note 1 (MIDI 45)"));
        assert!(
            error
                .message
                .contains("starts at 0.0375 beats and lasts 14.93 beats")
        );
        let details = error.details.unwrap();
        assert_eq!(details["patternId"], "atrium");
        assert_eq!(details["eventId"], pattern.events[0].id);
        assert_eq!(details["eventIndex"], 0);
        assert_eq!(details["field"], "end");
        assert_eq!(details["onset"]["denominator"], "144115188075855872");
        assert_eq!(details["duration"]["numerator"], "1493");
    }

    #[test]
    fn shared_voice_graph_proof_checks_topology_before_compiling_the_voice() {
        let mut value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json"))
                .unwrap();
        let graph_id = value["instruments"]["synth"]["graph"]
            .as_str()
            .unwrap()
            .to_owned();
        let root = value["dspGraphs"][&graph_id]["root"]
            .as_str()
            .unwrap()
            .to_owned();
        value["dspGraphs"][&graph_id]["nodes"][&root]["inputs"] = json!([root]);
        let source =
            serde_json::from_value(value["standalone"]["playable"]["sources"][0].clone()).unwrap();
        let project = serde_json::from_value(value).unwrap();
        let mut voices = VoiceValidation::default();
        assert_eq!(
            validate_playable_source(&project, &source, &mut voices)
                .unwrap_err()
                .code,
            "INVALID_ROUTE_CYCLE"
        );
        assert!(voices.graphs.is_empty());
    }

    #[test]
    fn shared_instrument_proof_still_checks_later_sample_selections_and_pitch() {
        let fixture = include_str!("../../tests/fixtures/sample-player-bank.ir.json");
        for (pitched, code) in [(false, "INVALID_VARIANT_INDEX"), (true, "INVALID_PITCH")] {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            value["patterns"]["next"] = value["patterns"]["sample-part"].clone();
            value["patterns"]["next"]["id"] = json!("next");
            if pitched {
                // This trigger bank has no root note.
                value["patterns"]["next"]["kind"] = json!("note-pattern");
            } else {
                value["patterns"]["next"]["events"][0]["sampleIndex"] = json!(999);
            }
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            let mut source = project.standalone.playable.as_ref().unwrap().sources[0].clone();
            let mut voices = VoiceValidation::default();
            validate_playable_source(&project, &source, &mut voices).unwrap();
            source.pattern = "next".into();
            assert_eq!(
                validate_playable_source(&project, &source, &mut voices)
                    .unwrap_err()
                    .code,
                code
            );
        }
    }

    #[test]
    fn shared_voice_graph_validation_still_checks_each_pattern_and_instrument() {
        let fixture = include_str!("../../tests/fixtures/playable-chord.ir.json");
        for invalid_instrument in [false, true] {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            value["instruments"]["second"] = value["instruments"]["synth"].clone();
            value["instruments"]["second"]["id"] = json!("second");
            value["patterns"]["second"] = value["patterns"]["chord"].clone();
            value["patterns"]["second"]["id"] = json!("second");
            value["patterns"]["second"]["instrument"] = json!("second");
            if invalid_instrument {
                value["instruments"]["second"]["maxVoices"] = json!(0);
            } else {
                value["patterns"]["second"]["events"][0]["sampleIndex"] = json!(0);
            }
            let first = value["standalone"]["playable"]["sources"][0].clone();
            let mut second = first.clone();
            second["instrument"] = json!("second");
            second["pattern"] = json!("second");
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            let first = serde_json::from_value(first).unwrap();
            let second = serde_json::from_value(second).unwrap();
            let mut voices = VoiceValidation::default();
            validate_playable_source(&project, &first, &mut voices).unwrap();
            assert_eq!(voices.graphs.len(), 1);
            let error = validate_playable_source(&project, &second, &mut voices).unwrap_err();
            assert_eq!(
                error.code,
                if invalid_instrument {
                    "INVALID_INSTRUMENT"
                } else {
                    "INVALID_VARIANT_INDEX"
                }
            );
        }
    }

    #[test]
    fn sdk_effect_automation_fixture_validates_native_units_scope_profiles_and_topology() {
        let fixture = include_str!("../../tests/fixtures/arrangement-effect-controls.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        for path in [
            "/effects/controlled-eq/bands/0/frequency",
            "/effects/controlled-eq/bands/0/gain",
            "/effects/controlled-eq/bands/0/q",
            "/effects/controlled-compressor/threshold",
            "/effects/controlled-compressor/makeup",
            "/effects/controlled-delay/mix",
            "/effects/controlled-reverb/mix",
            "/effects/controlled-distortion/drive",
            "/effects/controlled-distortion/mix",
        ] {
            let mut wrong_scope: Value = serde_json::from_str(fixture).unwrap();
            wrong_scope.pointer_mut(path).unwrap()["control"]["scope"] = json!("voice");
            let wrong_scope: ProjectIr = serde_json::from_value(wrong_scope).unwrap();
            assert_eq!(
                validate_project(&wrong_scope).unwrap_err().code,
                "UNBOUND_VOICE_CONTROL",
                "{path}"
            );
            let mut extra: Value = serde_json::from_str(fixture).unwrap();
            extra.pointer_mut(path).unwrap()["inert"] = json!(true);
            let extra: ProjectIr = serde_json::from_value(extra).unwrap();
            assert_eq!(
                validate_project(&extra).unwrap_err().code,
                "INVALID_CONTROL",
                "{path}"
            );
        }
        for (name, old) in [
            ("eq", "1"),
            ("compressor", "2"),
            ("delayEffect", "1"),
            ("reverb", "1"),
            ("distortion", "2"),
        ] {
            let mut wrong: Value = serde_json::from_str(fixture).unwrap();
            wrong["engineProfile"]["dspPrimitiveVersions"][name] = json!(old);
            let wrong: ProjectIr = serde_json::from_value(wrong).unwrap();
            assert_eq!(
                validate_project(&wrong).unwrap_err().code,
                "ENGINE_PROFILE_MISMATCH"
            );
        }
        for path in [
            "/effects/controlled-delay/feedback",
            "/effects/controlled-reverb/size",
            "/effects/controlled-compressor/lookahead",
        ] {
            let mut wrong: Value = serde_json::from_str(fixture).unwrap();
            *wrong.pointer_mut(path).unwrap() = wrong["effects"]["controlled-delay"]["mix"].clone();
            let wrong: ProjectIr = serde_json::from_value(wrong).unwrap();
            assert_eq!(validate_project(&wrong).unwrap_err().code, "INVALID_IR");
        }
    }

    #[test]
    fn sample_player_sdk_fixtures_validate_source_banks_and_frozen_dependencies() {
        for fixture in [
            include_str!("../../tests/fixtures/sample-player-bank.ir.json"),
            include_str!("../../tests/fixtures/sample-player-pitched.ir.json"),
            include_str!("../../tests/fixtures/sample-player-nested.ir.json"),
            include_str!("../../tests/fixtures/sample-player-frozen-root.ir.json"),
            include_str!("../../tests/fixtures/sample-player-seeded.ir.json"),
            include_str!("../../tests/fixtures/sample-player-mixed-bank.ir.json"),
            include_str!("../../tests/fixtures/sample-player-arrangement.ir.json"),
        ] {
            let project: ProjectIr = serde_json::from_str(fixture).unwrap();
            validate_project(&project).unwrap();
        }
    }

    #[test]
    fn sample_dependency_admission_rejects_cycles_orphans_missing_assets_and_forged_seed_scope() {
        let fixture = include_str!("../../tests/fixtures/sample-player-nested.ir.json");
        let original: Value = serde_json::from_str(fixture).unwrap();
        let reject = |value: Value, code: &str, message: &str| {
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            let error = validate_project(&project).unwrap_err();
            assert_eq!(error.code, code);
            assert!(error.message.contains(message), "{}", error.message);
        };
        let mut cycle = original.clone();
        let record = cycle["materializations"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap();
        let id = record["id"].clone();
        let graph = record["graph"].as_str().unwrap().to_owned();
        let sample = cycle["dspGraphs"][&graph]["nodes"]
            .as_object_mut()
            .unwrap()
            .values_mut()
            .find(|node| node["type"] == "voice-sample-player")
            .unwrap();
        sample["parameters"]["sources"] = json!([{"materialization": id}]);
        reject(cycle, "INVALID_IR", "cycle");

        let mut missing = original.clone();
        missing["materializations"].as_object_mut().unwrap().clear();
        reject(missing, "INVALID_IR", "missing materialization");

        let mut orphan = original.clone();
        let record = orphan["materializations"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        orphan["materializations"]["unused-record"] = record;
        reject(orphan, "INVALID_IR", "inventory");

        let mut graph_orphan = original.clone();
        let graph = graph_orphan["dspGraphs"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        graph_orphan["dspGraphs"]["unused-graph"] = graph;
        reject(graph_orphan, "INVALID_IR", "inventory");

        let mut missing_asset = original.clone();
        missing_asset["assets"].as_object_mut().unwrap().clear();
        reject(missing_asset, "MISSING_SAMPLE", "not locked");

        let mut seeded: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/sample-player-seeded.ir.json"
        ))
        .unwrap();
        let sample = seeded["dspGraphs"]
            .as_object_mut()
            .unwrap()
            .values_mut()
            .flat_map(|graph| graph["nodes"].as_object_mut().unwrap().values_mut())
            .find(|node| node["type"] == "voice-sample-player")
            .unwrap();
        sample["purity"] = json!("pure");
        sample["randomStreamId"] = Value::Null;
        reject(seeded, "INVALID_IR", "purity");
    }

    #[test]
    fn native_sample_selection_rejects_missing_out_of_bank_and_synth_indices() {
        for selection in [Value::Null, json!(2), json!(usize::MAX)] {
            let mut value: Value = serde_json::from_str(include_str!(
                "../../tests/fixtures/sample-player-bank.ir.json"
            ))
            .unwrap();
            value["patterns"]["sample-part"]["events"][0]["sampleIndex"] = selection;
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            assert_eq!(
                validate_project(&project).unwrap_err().code,
                "INVALID_VARIANT_INDEX"
            );
        }
        let mut value: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json"))
                .unwrap();
        let pattern = value["patterns"]
            .as_object_mut()
            .unwrap()
            .values_mut()
            .next()
            .unwrap();
        pattern["events"][0]["sampleIndex"] = json!(0);
        let project: ProjectIr = serde_json::from_value(value).unwrap();
        assert_eq!(
            validate_project(&project).unwrap_err().code,
            "INVALID_VARIANT_INDEX"
        );
    }

    #[test]
    fn materialization_depth_refuses_before_descending_past_the_native_bound() {
        // Mutate an SDK fixture into an adversarial dependency chain. The DAG
        // admission must run before hash/template checks and before preparation.
        let mut value: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/sample-player-nested.ir.json"
        ))
        .unwrap();
        let record = value["materializations"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        let graph_id = record["graph"].as_str().unwrap();
        let graph = value["dspGraphs"][graph_id].clone();
        let first_id = value["materializations"]
            .as_object()
            .unwrap()
            .keys()
            .next()
            .unwrap()
            .clone();
        value["materializations"][&first_id]["graph"] = json!("depth-0");
        for depth in 0..65 {
            let id = format!("depth-{depth}");
            let next_id = format!("materialization-{depth:024x}");
            let mut child = graph.clone();
            child["id"] = json!(id);
            let node = child["nodes"]
                .as_object_mut()
                .unwrap()
                .values_mut()
                .find(|node| node["type"] == "voice-sample-player")
                .unwrap();
            node["parameters"]["sources"] = json!([{ "materialization": next_id }]);
            value["dspGraphs"][&id] = child;
            let mut child_record = record.clone();
            child_record["id"] = json!(next_id);
            child_record["graph"] = json!(format!("depth-{}", depth + 1));
            value["materializations"][&next_id] = child_record;
        }
        let project: ProjectIr = serde_json::from_value(value).unwrap();
        let error = validate_project(&project).unwrap_err();
        assert_eq!(error.code, "INVALID_IR");
        assert!(error.message.contains("depth 64"), "{}", error.message);
    }

    fn rehash_convolution_node(value: &mut Value) {
        let (convolve_id, structural_hash) = {
            let nodes = value["dspGraphs"]["main"]["nodes"]
                .as_object()
                .expect("fixture graph nodes");
            let (convolve_id, node) = nodes
                .iter()
                .find(|(_, node)| node["type"] == "convolve")
                .expect("fixture convolution node");
            let logical_name = node["parameters"]["impulse"]["logicalName"]
                .as_str()
                .expect("impulse logical name");
            let input_hashes = node["inputs"]
                .as_array()
                .expect("convolution inputs")
                .iter()
                .map(|input| {
                    nodes[input.as_str().expect("input ID")]["structuralHash"]
                        .as_str()
                        .expect("input structural hash")
                        .to_owned()
                })
                .collect::<Vec<_>>();
            let semantic = json!({
                "type": "convolve",
                "parameters": {
                    "impulse": {
                        "contentHash": asset_object_hash(&serde_json::from_value(value["assets"][logical_name].clone()).unwrap()).unwrap(),
                        "transforms": node["parameters"]["impulse"]["transforms"].clone(),
                    },
                    "mix": node["parameters"]["mix"].clone(),
                },
                "inputHashes": input_hashes,
            });
            (
                convolve_id.clone(),
                sha256_prefixed(canonical_json(&semantic).unwrap().as_bytes()),
            )
        };
        value["dspGraphs"]["main"]["nodes"][convolve_id]["structuralHash"] = json!(structural_hash);
    }

    #[test]
    fn parameter_values_keep_scalar_and_tagged_units_distinct() {
        assert_eq!(parameter_number(&json!(2), "scalar").unwrap(), 2.0);
        assert_eq!(
            parameter_number(&json!({ "unit": "hz", "value": 2 }), "scalar")
                .unwrap_err()
                .code,
            "UNIT_MISMATCH"
        );
        assert_eq!(
            parameter_number(&json!(2), "hz").unwrap_err().code,
            "UNIT_MISMATCH"
        );
    }

    #[test]
    fn arrangement_fixture_round_trips_through_native_ir() {
        // Generated by an ordinary SDK program, so the native side checks the
        // exact section/instance shape the compiler writes.
        let fixture = include_str!("../../tests/fixtures/arrangement-sections.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let arrangement = project.arrangements.get("song").unwrap();
        assert_eq!(arrangement.items.len(), 2);
        match &arrangement.items[1] {
            ArrangementItemIr::Section {
                instance_id,
                repeat_index,
                local_overrides,
                ..
            } => {
                assert_eq!(*repeat_index, 1);
                assert!(instance_id.starts_with("instance-"));
                assert!(local_overrides.is_empty());
            }
            _ => panic!("expected repeated section instance"),
        }
    }

    #[test]
    fn materialization_fixture_validates_the_complete_native_boundary() {
        let fixture = include_str!("../../tests/fixtures/materialization-project.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        assert_eq!(project.materializations.len(), 1);
        assert_eq!(project.standalone.source_kind, "materialization");

        let validate_mutation = |mutate: fn(&mut Value)| {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            mutate(&mut value);
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            validate_project(&project).unwrap_err().code
        };

        assert_eq!(
            validate_mutation(|value| {
                let record = value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap();
                record["durationMs"] = json!(81);
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                let graph_id = value["materializations"]
                    .as_object()
                    .unwrap()
                    .values()
                    .next()
                    .unwrap()["graph"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let root_id = value["dspGraphs"][&graph_id]["root"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let mut unreachable = value["dspGraphs"][&graph_id]["nodes"][&root_id].clone();
                unreachable["id"] = json!("unreachable-node");
                value["dspGraphs"][&graph_id]["nodes"]["unreachable-node"] = unreachable;
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                let record = value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap();
                record["structuralHash"] = json!(
                    "sha256:0000000000000000000000000000000000000000000000000000000000000000"
                );
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["standalone"]["materialization"] = json!("missing-materialization");
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["engineProfile"]["dspPrimitiveVersions"]["materializationPlayer"] =
                    json!("0");
            }),
            "ENGINE_PROFILE_MISMATCH"
        );
        assert_eq!(
            validate_mutation(|value| {
                let record = value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap();
                record["seed"] = json!(9_007_199_254_740_992_i64);
            }),
            "INVALID_UNIT_VALUE"
        );
        assert_eq!(
            validate_mutation(|value| {
                let child_graph = value["materializations"]
                    .as_object()
                    .unwrap()
                    .values()
                    .next()
                    .unwrap()["graph"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let nested = value["dspGraphs"]["main"]["nodes"]
                    .as_object()
                    .unwrap()
                    .values()
                    .next()
                    .unwrap()
                    .clone();
                value["dspGraphs"][child_graph]["nodes"]
                    .as_object_mut()
                    .unwrap()
                    .insert("nested-materialization".to_owned(), nested);
            }),
            "INVALID_IR"
        );
    }

    #[test]
    fn instrument_materialization_validates_bindings_voice_boundary_and_identity() {
        let fixture =
            include_str!("../../tests/fixtures/instrument-materialization-project.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        assert_eq!(project.instruments.len(), 1);
        assert!(project.patterns.is_empty());
        assert_eq!(
            project.materializations.values().next().unwrap().kind,
            "instrument"
        );

        let validate_mutation = |mutate: fn(&mut Value)| {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            mutate(&mut value);
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            validate_project(&project).unwrap_err().code
        };
        assert_eq!(
            validate_mutation(|value| {
                value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap()["noteHz"] = Value::Null;
            }),
            "UNBOUND_RELATIVE_CONTROL"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap()["velocity"] = json!(1.1);
            }),
            "INVALID_UNIT_VALUE"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap()["instrument"] = Value::Null;
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["instruments"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap()["randomStreamId"] = json!("changed-stream");
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap()["kind"] = json!("other");
            }),
            "INVALID_IR"
        );
    }

    #[test]
    fn instrument_materialization_parameter_bindings_are_validated_independently() {
        let fixture = include_str!(
            "../../tests/fixtures/instrument-materialization-parameter-project.ir.json"
        );
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let record = project.materializations.values().next().unwrap();
        assert_eq!(record.parameters["kind"], "parameter-binding-v1");
        assert_eq!(record.parameters["values"]["level"]["unit"], "norm");
        assert_eq!(record.parameters["values"]["level"]["value"], 0.25);

        let validate_mutation = |mutate: fn(&mut Value)| {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            mutate(&mut value);
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            validate_project(&project).unwrap_err().code
        };
        fn binding(value: &mut Value) -> &mut Value {
            &mut value["materializations"]
                .as_object_mut()
                .unwrap()
                .values_mut()
                .next()
                .unwrap()["parameters"]
        }
        assert_eq!(
            validate_mutation(|value| binding(value)["kind"] = json!("other")),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| binding(value)["extra"] = json!(true)),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| binding(value)["values"]["other"] = json!(0.25)),
            "UNKNOWN_PARAM"
        );
        assert_eq!(
            validate_mutation(|value| { binding(value)["values"]["level"]["unit"] = json!("db") }),
            "UNIT_MISMATCH"
        );
        assert_eq!(
            validate_mutation(|value| { binding(value)["values"]["level"]["extra"] = json!(true) }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| { binding(value)["values"]["level"]["value"] = json!(2) }),
            "INVALID_UNIT_VALUE"
        );
        assert_eq!(
            validate_mutation(|value| { binding(value)["values"]["level"]["value"] = json!(0.5) }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| { binding(value)["values"]["level"]["value"] = json!(0.3) }),
            "INVALID_IR",
            "a valid semantic binding change must still invalidate materialization identity"
        );
    }

    #[test]
    fn effect_fixture_validates_ids_shapes_units_hashes_references_and_reachability() {
        let fixture = include_str!("../../tests/fixtures/arrangement-eq.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        assert_eq!(project.buses["eq-main"].chain, ["cleanup", "tone"]);
        assert_eq!(project.masters["master"].chain, ["tone", "cleanup"]);

        let mut missing: Value = serde_json::from_str(fixture).unwrap();
        missing["buses"]["eq-main"]["chain"][0] = json!("missing-effect");
        let missing: ProjectIr = serde_json::from_value(missing).unwrap();
        assert_eq!(validate_project(&missing).unwrap_err().code, "INVALID_IR");

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["cleanup"]["bands"][0]["frequency"]["unit"] = json!("ms");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["tone"]["bands"][0]["gain"]["value"] = json!(6);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut orphan: Value = serde_json::from_str(fixture).unwrap();
        let mut record = orphan["effects"]["tone"].clone();
        record["id"] = json!("orphan-effect");
        orphan["effects"]["orphan-effect"] = record;
        let orphan: ProjectIr = serde_json::from_value(orphan).unwrap();
        assert_eq!(validate_project(&orphan).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["cleanup"]["bands"][0]["type"] = json!("tilt");
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());
    }

    #[test]
    fn compressor_fixture_validates_units_bounds_defaults_hash_and_exact_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-compressor.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        assert_eq!(
            project.buses["compressor-main"].chain,
            ["compressor-cleanup", "drum-compressor"]
        );

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["drum-compressor"]["threshold"]["unit"] = json!("db-gain");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut wrong_lookahead_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_lookahead_unit["effects"]["drum-compressor"]["lookahead"]["unit"] = json!("seconds");
        let wrong_lookahead_unit: ProjectIr = serde_json::from_value(wrong_lookahead_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_lookahead_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut invalid_ratio: Value = serde_json::from_str(fixture).unwrap();
        invalid_ratio["effects"]["drum-compressor"]["ratio"]["value"] = json!(0.5);
        let invalid_ratio: ProjectIr = serde_json::from_value(invalid_ratio).unwrap();
        assert_eq!(
            validate_project(&invalid_ratio).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let EffectIr::Compressor(compressor) = &project.effects["drum-compressor"] else {
            panic!("fixture effect must be a compressor");
        };
        assert_eq!(compressor.lookahead, json!({ "unit": "ms", "value": 10 }));

        let mut lookahead: Value = serde_json::from_str(fixture).unwrap();
        lookahead["effects"]["drum-compressor"]["lookahead"]["value"] = json!(60_001);
        let lookahead: ProjectIr = serde_json::from_value(lookahead).unwrap();
        assert_eq!(
            validate_project(&lookahead).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut detector: Value = serde_json::from_str(fixture).unwrap();
        detector["effects"]["drum-compressor"]["detector"] = json!("average");
        let detector: ProjectIr = serde_json::from_value(detector).unwrap();
        assert_eq!(
            validate_project(&detector).unwrap_err().code,
            "INVALID_EFFECT"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["drum-compressor"]["makeup"]["value"] = json!(3);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["drum-compressor"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());

        let mut malformed_unit: Value = serde_json::from_str(fixture).unwrap();
        malformed_unit["effects"]["drum-compressor"]["threshold"]["hidden"] = json!(true);
        let malformed_unit: ProjectIr = serde_json::from_value(malformed_unit).unwrap();
        assert_eq!(
            validate_project(&malformed_unit).unwrap_err().code,
            "INVALID_IR"
        );
    }

    #[test]
    fn limiter_fixture_validates_units_bounds_hash_and_exact_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-limiter.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let EffectIr::Limiter(limiter) = &project.effects["true-peak-limiter"] else {
            panic!("fixture effect must be a limiter");
        };
        assert_eq!(limiter.ceiling, json!({ "unit": "dbtp", "value": -3 }));
        assert_eq!(limiter.release, json!({ "unit": "ms", "value": 80 }));
        assert_eq!(limiter.lookahead, json!({ "unit": "ms", "value": 2 }));

        let mut wrong_profile: Value = serde_json::from_str(fixture).unwrap();
        wrong_profile["engineProfile"]["dspPrimitiveVersions"]["limiter"] = json!("0");
        let wrong_profile: ProjectIr = serde_json::from_value(wrong_profile).unwrap();
        assert_eq!(
            validate_project(&wrong_profile).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["true-peak-limiter"]["ceiling"]["unit"] = json!("dbfs");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut negative_release: Value = serde_json::from_str(fixture).unwrap();
        negative_release["effects"]["true-peak-limiter"]["release"]["value"] = json!(-1);
        let negative_release: ProjectIr = serde_json::from_value(negative_release).unwrap();
        assert_eq!(
            validate_project(&negative_release).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut excessive_lookahead: Value = serde_json::from_str(fixture).unwrap();
        excessive_lookahead["effects"]["true-peak-limiter"]["lookahead"]["value"] = json!(60_001);
        let excessive_lookahead: ProjectIr = serde_json::from_value(excessive_lookahead).unwrap();
        assert_eq!(
            validate_project(&excessive_lookahead).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["true-peak-limiter"]["ceiling"]["value"] = json!(-2);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["true-peak-limiter"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());
    }

    #[test]
    fn delay_effect_fixture_validates_units_tail_bounds_hash_and_exact_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-delay-effect.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let EffectIr::Delay(delay) = &project.effects["ping-pong-delay"] else {
            panic!("fixture effect must be a delay");
        };
        assert_eq!(delay.time, json!({ "unit": "beats", "value": 0.25 }));
        assert_eq!(delay.feedback, json!({ "unit": "norm", "value": 0.5 }));
        assert_eq!(delay.damping, json!({ "unit": "norm", "value": 0.35 }));
        assert_eq!(delay.stereo, "ping-pong");
        assert_eq!(delay.mix, json!({ "unit": "norm", "value": 0.4 }));
        assert_eq!(delay.max_tail, json!({ "unit": "ms", "value": 800 }));

        let mut wrong_profile: Value = serde_json::from_str(fixture).unwrap();
        wrong_profile["engineProfile"]["dspPrimitiveVersions"]["delayEffect"] = json!("0");
        let wrong_profile: ProjectIr = serde_json::from_value(wrong_profile).unwrap();
        assert_eq!(
            validate_project(&wrong_profile).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["ping-pong-delay"]["time"]["unit"] = json!("seconds");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut unbounded: Value = serde_json::from_str(fixture).unwrap();
        unbounded["effects"]["ping-pong-delay"]["feedback"]["value"] = json!(1);
        unbounded["effects"]["ping-pong-delay"]["maxTail"] = Value::Null;
        let unbounded: ProjectIr = serde_json::from_value(unbounded).unwrap();
        assert_eq!(
            validate_project(&unbounded).unwrap_err().code,
            "UNBOUNDED_EFFECT_TAIL"
        );

        let mut bad_stereo: Value = serde_json::from_str(fixture).unwrap();
        bad_stereo["effects"]["ping-pong-delay"]["stereo"] = json!("wide");
        let bad_stereo: ProjectIr = serde_json::from_value(bad_stereo).unwrap();
        assert_eq!(
            validate_project(&bad_stereo).unwrap_err().code,
            "INVALID_EFFECT"
        );

        let mut changing_tempo: Value = serde_json::from_str(fixture).unwrap();
        let second =
            json!({ "atBeats": 1, "bpm": { "unit": "bpm", "value": 90 }, "curve": "step" });
        changing_tempo["tempoMap"]["points"]
            .as_array_mut()
            .unwrap()
            .push(second);
        let changing_tempo: ProjectIr = serde_json::from_value(changing_tempo).unwrap();
        // A mapped beat delay must carry its checked project clock.
        assert_eq!(
            validate_project(&changing_tempo).unwrap_err().code,
            "INVALID_EFFECT"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["ping-pong-delay"]["mix"]["value"] = json!(0.5);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["ping-pong-delay"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());
    }

    #[test]
    fn reverb_fixture_validates_units_bounds_hash_and_exact_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-reverb.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let EffectIr::Reverb(reverb) = &project.effects["algorithmic-room"] else {
            panic!("fixture effect must be a reverb");
        };
        assert_eq!(reverb.size, json!({ "unit": "norm", "value": 0.65 }));
        assert_eq!(reverb.decay, json!({ "unit": "ms", "value": 1400 }));
        assert_eq!(reverb.damping, json!({ "unit": "norm", "value": 0.3 }));
        assert_eq!(reverb.predelay, json!({ "unit": "ms", "value": 18 }));
        assert_eq!(reverb.mix, json!({ "unit": "norm", "value": 0.45 }));
        assert_eq!(reverb.max_tail, json!({ "unit": "ms", "value": 2000 }));

        let mut wrong_profile: Value = serde_json::from_str(fixture).unwrap();
        wrong_profile["engineProfile"]["dspPrimitiveVersions"]["reverb"] = json!("0");
        let wrong_profile: ProjectIr = serde_json::from_value(wrong_profile).unwrap();
        assert_eq!(
            validate_project(&wrong_profile).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["algorithmic-room"]["decay"]["unit"] = json!("seconds");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut bad_predelay: Value = serde_json::from_str(fixture).unwrap();
        bad_predelay["effects"]["algorithmic-room"]["predelay"]["value"] = json!(-1);
        let bad_predelay: ProjectIr = serde_json::from_value(bad_predelay).unwrap();
        assert_eq!(
            validate_project(&bad_predelay).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut bad_size: Value = serde_json::from_str(fixture).unwrap();
        bad_size["effects"]["algorithmic-room"]["size"]["value"] = json!(1.1);
        let bad_size: ProjectIr = serde_json::from_value(bad_size).unwrap();
        assert_eq!(
            validate_project(&bad_size).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut bad_decay: Value = serde_json::from_str(fixture).unwrap();
        bad_decay["effects"]["algorithmic-room"]["decay"]["value"] = json!(1_800_001);
        let bad_decay: ProjectIr = serde_json::from_value(bad_decay).unwrap();
        assert_eq!(
            validate_project(&bad_decay).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut bad_tail: Value = serde_json::from_str(fixture).unwrap();
        bad_tail["effects"]["algorithmic-room"]["maxTail"]["value"] = json!(3_600_001);
        let bad_tail: ProjectIr = serde_json::from_value(bad_tail).unwrap();
        assert_eq!(
            validate_project(&bad_tail).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["algorithmic-room"]["size"]["value"] = json!(0.7);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["algorithmic-room"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());
    }

    #[test]
    fn distortion_fixture_validates_units_kind_hash_and_exact_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-distortion.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let EffectIr::Distortion(distortion) = &project.effects["tube-drive"] else {
            panic!("fixture effect must be distortion");
        };
        assert_eq!(distortion.drive, json!({ "unit": "norm", "value": 0.7 }));
        assert_eq!(distortion.kind, "tube");
        assert_eq!(distortion.mix, json!({ "unit": "norm", "value": 0.6 }));

        let mut wrong_profile: Value = serde_json::from_str(fixture).unwrap();
        wrong_profile["engineProfile"]["dspPrimitiveVersions"]["distortion"] = json!("0");
        let wrong_profile: ProjectIr = serde_json::from_value(wrong_profile).unwrap();
        assert_eq!(
            validate_project(&wrong_profile).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["effects"]["tube-drive"]["drive"]["unit"] = json!("bipolar");
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut bad_kind: Value = serde_json::from_str(fixture).unwrap();
        bad_kind["effects"]["tube-drive"]["kind"] = json!("diode");
        let bad_kind: ProjectIr = serde_json::from_value(bad_kind).unwrap();
        assert_eq!(
            validate_project(&bad_kind).unwrap_err().code,
            "INVALID_EFFECT"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["effects"]["tube-drive"]["mix"]["value"] = json!(0.7);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["effects"]["tube-drive"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());
    }

    #[test]
    fn convolution_fixture_validates_profile_buffer_shape_units_linkage_and_hash() {
        let fixture = include_str!("../../tests/fixtures/convolve-project.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        let node = project.dsp_graphs["main"]
            .nodes
            .values()
            .find(|node| node.kind == "convolve")
            .expect("fixture must contain convolution");
        assert_eq!(
            node.parameters,
            json!({
                "impulse": { "logicalName": "irs/short", "transforms": [] },
                "mix": { "unit": "norm", "value": 0.6 }
            })
        );

        let mut wrong_profile: Value = serde_json::from_str(fixture).unwrap();
        wrong_profile["engineProfile"]["dspPrimitiveVersions"]["convolve"] = json!("0");
        let wrong_profile: ProjectIr = serde_json::from_value(wrong_profile).unwrap();
        assert_eq!(
            validate_project(&wrong_profile).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );

        let convolve_id = project.dsp_graphs["main"]
            .nodes
            .iter()
            .find(|(_, node)| node.kind == "convolve")
            .map(|(id, _)| id.clone())
            .unwrap();

        let mut wrong_unit: Value = serde_json::from_str(fixture).unwrap();
        wrong_unit["dspGraphs"]["main"]["nodes"][&convolve_id]["parameters"]["mix"]["unit"] =
            json!("bipolar");
        rehash_convolution_node(&mut wrong_unit);
        let wrong_unit: ProjectIr = serde_json::from_value(wrong_unit).unwrap();
        assert_eq!(
            validate_project(&wrong_unit).unwrap_err().code,
            "UNIT_MISMATCH"
        );

        let mut extra_unit_field: Value = serde_json::from_str(fixture).unwrap();
        extra_unit_field["dspGraphs"]["main"]["nodes"][&convolve_id]["parameters"]["mix"]["hidden"] =
            json!(true);
        rehash_convolution_node(&mut extra_unit_field);
        let extra_unit_field: ProjectIr = serde_json::from_value(extra_unit_field).unwrap();
        assert_eq!(
            validate_project(&extra_unit_field).unwrap_err().code,
            "INVALID_IR"
        );

        let mut extra_impulse_field: Value = serde_json::from_str(fixture).unwrap();
        extra_impulse_field["dspGraphs"]["main"]["nodes"][&convolve_id]["parameters"]["impulse"]
            ["hidden"] = json!(true);
        let extra_impulse_field: ProjectIr = serde_json::from_value(extra_impulse_field).unwrap();
        assert_eq!(
            validate_project(&extra_impulse_field).unwrap_err().code,
            "INVALID_IR"
        );

        let mut malformed_transform: Value = serde_json::from_str(fixture).unwrap();
        malformed_transform["dspGraphs"]["main"]["nodes"][&convolve_id]["parameters"]["impulse"]
            ["transforms"] = json!([{
            "type": "slice",
            "range": {
                "kind": "time-range",
                "start": { "unit": "seconds", "value": 0, "hidden": true },
                "end": { "unit": "seconds", "value": 0.001 }
            }
        }]);
        rehash_convolution_node(&mut malformed_transform);
        let malformed_transform: ProjectIr = serde_json::from_value(malformed_transform).unwrap();
        assert_eq!(
            validate_project(&malformed_transform).unwrap_err().code,
            "INVALID_IR"
        );

        let mut missing_asset: Value = serde_json::from_str(fixture).unwrap();
        missing_asset["assets"].as_object_mut().unwrap().clear();
        let missing_asset: ProjectIr = serde_json::from_value(missing_asset).unwrap();
        assert_eq!(
            validate_project(&missing_asset).unwrap_err().code,
            "MISSING_SAMPLE"
        );

        let mut tampered: Value = serde_json::from_str(fixture).unwrap();
        tampered["dspGraphs"]["main"]["nodes"][&convolve_id]["parameters"]["mix"]["value"] =
            json!(0.7);
        let tampered: ProjectIr = serde_json::from_value(tampered).unwrap();
        assert_eq!(validate_project(&tampered).unwrap_err().code, "INVALID_IR");
    }

    #[test]
    fn send_fixture_validates_shape_level_reachability_cycles_and_dry_coverage() {
        let fixture = include_str!("../../tests/fixtures/arrangement-send.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();

        let mut missing_source: Value = serde_json::from_str(fixture).unwrap();
        missing_source["buses"]["send-return"]["inputs"][0]["source"] = json!("missing");
        let missing_source: ProjectIr = serde_json::from_value(missing_source).unwrap();
        assert_eq!(
            validate_project(&missing_source).unwrap_err().code,
            "INVALID_IR"
        );

        let mut invalid_level: Value = serde_json::from_str(fixture).unwrap();
        invalid_level["buses"]["send-return"]["inputs"][0]["levelDb"] = json!(1.0e308);
        let invalid_level: ProjectIr = serde_json::from_value(invalid_level).unwrap();
        assert_eq!(
            validate_project(&invalid_level).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut mixed_shape: Value = serde_json::from_str(fixture).unwrap();
        mixed_shape["buses"]["send-return"]["inputs"] = json!([
            { "kind": "send", "source": "send-dry", "levelDb": -6, "preFader": true },
            { "kind": "bus", "bus": "send-dry" }
        ]);
        let mixed_shape: ProjectIr = serde_json::from_value(mixed_shape).unwrap();
        assert_eq!(
            validate_project(&mixed_shape).unwrap_err().code,
            "INVALID_IR"
        );

        let mut cycle: Value = serde_json::from_str(fixture).unwrap();
        cycle["buses"]["send-return"]["inputs"][0]["source"] = json!("send-main");
        let cycle: ProjectIr = serde_json::from_value(cycle).unwrap();
        assert_eq!(
            validate_project(&cycle).unwrap_err().code,
            "INVALID_ROUTE_CYCLE"
        );

        let mut unconnected: Value = serde_json::from_str(fixture).unwrap();
        unconnected["buses"]["send-main"]["inputs"] = json!([{ "kind": "bus", "bus": "send-dry" }]);
        let unconnected: ProjectIr = serde_json::from_value(unconnected).unwrap();
        assert_eq!(
            validate_project(&unconnected).unwrap_err().code,
            "INVALID_IR"
        );

        let mut wet_only: Value = serde_json::from_str(fixture).unwrap();
        wet_only["buses"]["send-main"]["inputs"] = json!([{ "kind": "bus", "bus": "send-return" }]);
        let wet_only: ProjectIr = serde_json::from_value(wet_only).unwrap();
        assert_eq!(
            validate_project(&wet_only).unwrap_err().code,
            "UNROUTED_ARRANGEMENT_LAYER"
        );

        let mut malformed: Value = serde_json::from_str(fixture).unwrap();
        malformed["buses"]["send-return"]["inputs"][0]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(malformed).is_err());

        let mut wrong_flag: Value = serde_json::from_str(fixture).unwrap();
        wrong_flag["buses"]["send-return"]["inputs"][0]["preFader"] = json!("yes");
        assert!(serde_json::from_value::<ProjectIr>(wrong_flag).is_err());
    }

    #[test]
    fn duck_fixture_validates_exact_shape_bounds_dependencies_cycles_and_coverage() {
        let fixture = include_str!("../../tests/fixtures/arrangement-duck.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();

        let mut missing_source: Value = serde_json::from_str(fixture).unwrap();
        missing_source["buses"]["duck-bass-bus"]["duck"]["source"]["bus"] = json!("missing");
        let missing_source: ProjectIr = serde_json::from_value(missing_source).unwrap();
        assert_eq!(
            validate_project(&missing_source).unwrap_err().code,
            "INVALID_IR"
        );

        for (field, value, code) in [
            ("amountDb", json!(1), "INVALID_UNIT_VALUE"),
            ("attackMs", json!(-1), "INVALID_UNIT_VALUE"),
            ("releaseMs", json!(-1), "INVALID_UNIT_VALUE"),
            ("holdMs", json!(-1), "INVALID_UNIT_VALUE"),
            ("detector", json!("average"), "INVALID_ROUTE"),
        ] {
            let mut invalid: Value = serde_json::from_str(fixture).unwrap();
            invalid["buses"]["duck-bass-bus"]["duck"][field] = value;
            let invalid: ProjectIr = serde_json::from_value(invalid).unwrap();
            assert_eq!(validate_project(&invalid).unwrap_err().code, code);
        }

        let mut invalid_band: Value = serde_json::from_str(fixture).unwrap();
        invalid_band["buses"]["duck-bass-bus"]["duck"]["band"]["highHz"] = json!(20);
        let invalid_band: ProjectIr = serde_json::from_value(invalid_band).unwrap();
        assert_eq!(
            validate_project(&invalid_band).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut cycle: Value = serde_json::from_str(fixture).unwrap();
        cycle["buses"]["duck-bass-bus"]["duck"]["source"]["bus"] = json!("duck-main");
        let cycle: ProjectIr = serde_json::from_value(cycle).unwrap();
        assert_eq!(
            validate_project(&cycle).unwrap_err().code,
            "INVALID_ROUTE_CYCLE"
        );

        let mut detector_only: Value = serde_json::from_str(fixture).unwrap();
        detector_only["buses"]["duck-main"]["inputs"] =
            json!([{ "kind": "bus", "bus": "duck-bass-bus" }]);
        let detector_only: ProjectIr = serde_json::from_value(detector_only).unwrap();
        assert_eq!(
            validate_project(&detector_only).unwrap_err().code,
            "UNROUTED_ARRANGEMENT_LAYER"
        );

        let mut unknown: Value = serde_json::from_str(fixture).unwrap();
        unknown["buses"]["duck-bass-bus"]["duck"]["hidden"] = json!(true);
        assert!(serde_json::from_value::<ProjectIr>(unknown).is_err());

        let mut missing_slot: Value = serde_json::from_str(fixture).unwrap();
        missing_slot["buses"]["duck-main"]
            .as_object_mut()
            .unwrap()
            .remove("duck");
        assert!(serde_json::from_value::<ProjectIr>(missing_slot).is_err());

        let mut missing_band_slot: Value = serde_json::from_str(fixture).unwrap();
        missing_band_slot["buses"]["duck-bass-bus"]["duck"]
            .as_object_mut()
            .unwrap()
            .remove("band");
        assert!(serde_json::from_value::<ProjectIr>(missing_band_slot).is_err());
    }

    #[test]
    fn ghost_and_placed_pattern_detectors_validate_coordinate_subtype_and_trigger_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-ghost-duck.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();

        let mut truncated_tail: Value = serde_json::from_str(fixture).unwrap();
        truncated_tail["standalone"]["arrangement"]["tailSeconds"] = json!(0);
        let truncated_tail: ProjectIr = serde_json::from_value(truncated_tail).unwrap();
        assert_eq!(
            validate_project(&truncated_tail).unwrap_err().code,
            "INVALID_IR"
        );

        let mut missing_pattern: Value = serde_json::from_str(fixture).unwrap();
        missing_pattern["buses"]["ghost-duck-bass-bus"]["duck"]["source"]["sources"][0]["pattern"] =
            json!("missing");
        let missing_pattern: ProjectIr = serde_json::from_value(missing_pattern).unwrap();
        assert_eq!(
            validate_project(&missing_pattern).unwrap_err().code,
            "INVALID_IR"
        );

        let mut wrong_subtype: Value = serde_json::from_str(fixture).unwrap();
        wrong_subtype["patterns"]["ghost-duck-trigger"]["kind"] = json!("note-pattern");
        let wrong_subtype: ProjectIr = serde_json::from_value(wrong_subtype).unwrap();
        assert_eq!(
            validate_project(&wrong_subtype).unwrap_err().code,
            "UNSUPPORTED_SOURCE"
        );

        let mut wrong_trigger: Value = serde_json::from_str(fixture).unwrap();
        wrong_trigger["patterns"]["ghost-duck-trigger"]["events"][0]["velocity"] = json!(0.5);
        let wrong_trigger: ProjectIr = serde_json::from_value(wrong_trigger).unwrap();
        assert_eq!(
            validate_project(&wrong_trigger).unwrap_err().code,
            "INVALID_NOTE"
        );

        let mut zero_cycle: Value = serde_json::from_str(fixture).unwrap();
        zero_cycle["buses"]["ghost-duck-bass-bus"]["duck"]["source"]["sources"][0]["cycleBeats"]
            ["numerator"] = json!("0");
        let zero_cycle: ProjectIr = serde_json::from_value(zero_cycle).unwrap();
        assert_eq!(
            validate_project(&zero_cycle).unwrap_err().code,
            "INVALID_IR"
        );

        let mut falsely_placed: Value = serde_json::from_str(fixture).unwrap();
        falsely_placed["buses"]["ghost-duck-bass-bus"]["duck"]["source"] = json!({
            "kind": "placed-pattern",
            "patterns": ["ghost-duck-trigger"]
        });
        falsely_placed["standalone"]["arrangement"]["tailSeconds"] = json!(0);
        let falsely_placed: ProjectIr = serde_json::from_value(falsely_placed).unwrap();
        assert_eq!(
            validate_project(&falsely_placed).unwrap_err().code,
            "UNPLACED_BUS_INPUT"
        );

        let placed_fixture = include_str!("../../tests/fixtures/arrangement-duck.ir.json");
        let mut placed: Value = serde_json::from_str(placed_fixture).unwrap();
        placed["buses"]["duck-bass-bus"]["duck"]["source"] = json!({
            "kind": "placed-pattern",
            "patterns": ["duck-drums"]
        });
        let placed: ProjectIr = serde_json::from_value(placed).unwrap();
        validate_project(&placed).unwrap();

        let mut unknown_kind: Value = serde_json::from_str(fixture).unwrap();
        unknown_kind["buses"]["ghost-duck-bass-bus"]["duck"]["source"]["kind"] = json!("clip");
        assert!(serde_json::from_value::<ProjectIr>(unknown_kind).is_err());
    }

    #[test]
    fn arrangement_routing_rejects_missing_duplicate_and_mismatched_coverage() {
        let fixture = include_str!("../../tests/fixtures/arrangement-sections.ir.json");

        let mut missing: Value = serde_json::from_str(fixture).unwrap();
        missing["buses"]["main"]["inputs"] = json!([]);
        let missing: ProjectIr = serde_json::from_value(missing).unwrap();
        assert_eq!(
            validate_project(&missing).unwrap_err().code,
            "UNROUTED_ARRANGEMENT_LAYER"
        );

        let mut duplicate: Value = serde_json::from_str(fixture).unwrap();
        let input = duplicate["buses"]["main"]["inputs"][0].clone();
        duplicate["buses"]["main"]["inputs"] = json!([input.clone(), input]);
        let duplicate: ProjectIr = serde_json::from_value(duplicate).unwrap();
        assert_eq!(
            validate_project(&duplicate).unwrap_err().code,
            "DOUBLE_ROUTED_ARRANGEMENT_LAYER"
        );

        let mut mismatched: Value = serde_json::from_str(fixture).unwrap();
        mismatched["buses"]["main"]["inputs"][0]["arrangement"] = json!("another-song");
        let mismatched: ProjectIr = serde_json::from_value(mismatched).unwrap();
        assert_eq!(
            validate_project(&mismatched).unwrap_err().code,
            "UNPLACED_BUS_INPUT"
        );

        let mut rooted: Value = serde_json::from_str(fixture).unwrap();
        rooted["buses"]["drums"] = json!({
            "id": "drums",
            "inputs": [{ "kind": "playable", "patterns": ["arrangement-drums"] }],
            "chain": [],
            "gainDb": -3,
            "pan": 0,
            "duck": null,
            "width": null
        });
        rooted["buses"]["main"]["inputs"] = json!([{ "kind": "bus", "bus": "drums" }]);
        let rooted_project: ProjectIr = serde_json::from_value(rooted.clone()).unwrap();
        validate_project(&rooted_project).unwrap();

        let mut cycle = rooted.clone();
        cycle["buses"]["drums"]["inputs"] = json!([{ "kind": "bus", "bus": "main" }]);
        let cycle: ProjectIr = serde_json::from_value(cycle).unwrap();
        assert_eq!(
            validate_project(&cycle).unwrap_err().code,
            "INVALID_ROUTE_CYCLE"
        );

        let mut unreachable = rooted.clone();
        unreachable["buses"]["orphan"] = json!({
            "id": "orphan", "inputs": [{ "kind": "arrangement", "arrangement": "song" }],
            "chain": [], "gainDb": 0, "pan": 0, "duck": null, "width": null
        });
        let unreachable: ProjectIr = serde_json::from_value(unreachable).unwrap();
        assert_eq!(
            validate_project(&unreachable).unwrap_err().code,
            "INVALID_IR"
        );

        let mut unplaced = rooted;
        unplaced["buses"]["drums"]["inputs"][0]["patterns"] = json!(["not-arranged"]);
        let unplaced: ProjectIr = serde_json::from_value(unplaced).unwrap();
        assert_eq!(
            validate_project(&unplaced).unwrap_err().code,
            "UNPLACED_BUS_INPUT"
        );

        let mut invalid_pan: Value = serde_json::from_str(fixture).unwrap();
        invalid_pan["buses"]["main"]["pan"] = json!(2);
        let invalid_pan: ProjectIr = serde_json::from_value(invalid_pan).unwrap();
        assert_eq!(
            validate_project(&invalid_pan).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut invalid_gain: Value = serde_json::from_str(fixture).unwrap();
        invalid_gain["buses"]["main"]["gainDb"] = json!(1.0e308);
        let invalid_gain: ProjectIr = serde_json::from_value(invalid_gain).unwrap();
        assert_eq!(
            validate_project(&invalid_gain).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );
    }

    #[test]
    fn width_fixture_enforces_exact_static_bounds_and_nullable_shape() {
        let fixture = include_str!("../../tests/fixtures/arrangement-width.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();

        let mut invalid_amount: Value = serde_json::from_str(fixture).unwrap();
        invalid_amount["buses"]["width-image"]["width"]["amount"] = json!(1.1);
        let invalid_amount: ProjectIr = serde_json::from_value(invalid_amount).unwrap();
        assert_eq!(
            validate_project(&invalid_amount).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut invalid_frequency: Value = serde_json::from_str(fixture).unwrap();
        invalid_frequency["buses"]["width-image"]["width"]["monoBelowHz"] = json!(0);
        let invalid_frequency: ProjectIr = serde_json::from_value(invalid_frequency).unwrap();
        assert_eq!(
            validate_project(&invalid_frequency).unwrap_err().code,
            "INVALID_UNIT_VALUE"
        );

        let mut missing_bus_slot: Value = serde_json::from_str(fixture).unwrap();
        missing_bus_slot["buses"]["width-left-bus"]
            .as_object_mut()
            .unwrap()
            .remove("width");
        assert!(serde_json::from_value::<ProjectIr>(missing_bus_slot).is_err());

        let mut missing_nullable_field: Value = serde_json::from_str(fixture).unwrap();
        missing_nullable_field["buses"]["width-image"]["width"]
            .as_object_mut()
            .unwrap()
            .remove("monoBelowHz");
        assert!(serde_json::from_value::<ProjectIr>(missing_nullable_field).is_err());

        let mut unknown_field: Value = serde_json::from_str(fixture).unwrap();
        unknown_field["buses"]["width-image"]["width"]["mode"] = json!("wide");
        assert!(serde_json::from_value::<ProjectIr>(unknown_field).is_err());
    }

    #[test]
    fn clip_fixture_enforces_scope_bounds_and_asset_linkage() {
        let fixture = include_str!("../../tests/fixtures/arrangement-clips.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();

        let mut wrong_scope: Value = serde_json::from_str(fixture).unwrap();
        wrong_scope["clips"]["local-clip"]["coordinateScope"] = json!("arrangement");
        let wrong_scope: ProjectIr = serde_json::from_value(wrong_scope).unwrap();
        assert_eq!(
            validate_project(&wrong_scope).unwrap_err().code,
            "INVALID_IR"
        );

        let mut outside: Value = serde_json::from_str(fixture).unwrap();
        outside["clips"]["local-clip"]["timelineStart"] =
            json!({ "numerator": "2", "denominator": "1" });
        let outside: ProjectIr = serde_json::from_value(outside).unwrap();
        assert_eq!(validate_project(&outside).unwrap_err().code, "INVALID_IR");

        let mut wrong_asset: Value = serde_json::from_str(fixture).unwrap();
        wrong_asset["clips"]["local-clip"]["asset"] = json!("clips/missing");
        let wrong_asset: ProjectIr = serde_json::from_value(wrong_asset).unwrap();
        assert_eq!(
            validate_project(&wrong_asset).unwrap_err().code,
            "MISSING_SAMPLE"
        );

        let mut wrong_kind: Value = serde_json::from_str(fixture).unwrap();
        wrong_kind["clips"]["local-clip"]["sourceKind"] = json!("materialization");
        let wrong_kind: ProjectIr = serde_json::from_value(wrong_kind).unwrap();
        assert_eq!(
            validate_project(&wrong_kind).unwrap_err().code,
            "INVALID_IR"
        );
    }

    #[test]
    fn materialization_clip_fixture_validates_source_linkage_and_template_boundary() {
        let fixture =
            include_str!("../../tests/fixtures/arrangement-materialization-clips.ir.json");
        let project: ProjectIr = serde_json::from_str(fixture).unwrap();
        validate_project(&project).unwrap();
        assert_eq!(project.materializations.len(), 1);
        assert!(project.assets.is_empty());

        let validate_mutation = |mutate: fn(&mut Value)| {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            mutate(&mut value);
            let project: ProjectIr = serde_json::from_value(value).unwrap();
            validate_project(&project).unwrap_err().code
        };
        assert_eq!(
            validate_mutation(|value| {
                value["clips"]["frozen-local"]["sourceKind"] = json!("buffer")
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["clips"]["frozen-local"]["asset"] = json!("clips/source")
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["clips"]["frozen-local"]["materialization"] = Value::Null
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["clips"]["frozen-local"]["materialization"] = json!("missing")
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                let record = value["materializations"]
                    .as_object_mut()
                    .unwrap()
                    .values_mut()
                    .next()
                    .unwrap();
                record["durationMs"] = json!(81)
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                let graph_id = value["clips"]["frozen-local"]["graph"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let root_id = value["dspGraphs"][&graph_id]["root"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                value["dspGraphs"][&graph_id]["nodes"][&root_id]["parameters"]["materialization"] =
                    json!("missing")
            }),
            "INVALID_IR"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["engineProfile"]["dspPrimitiveVersions"]["clip"] = json!("1")
            }),
            "ENGINE_PROFILE_MISMATCH"
        );
        assert_eq!(
            validate_mutation(|value| {
                value["materializations"].as_object_mut().unwrap().clear()
            }),
            "INVALID_IR"
        );
    }
}
