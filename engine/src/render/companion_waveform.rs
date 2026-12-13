//! Bounded authored source PCM summaries, independent of listening overrides.
use super::*;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WaveformQuery {
    pub version: String,
    pub project_hash: String,
    pub kind: String,
    pub source_id: String,
    pub sample_rate: u32,
    pub start_frame: usize,
    pub end_frame: usize,
    pub bins: usize,
}

// Count every replayed frame through every graph node, including history before
// the viewport and each overlapping placement. Source seconds alone undercount
// large graphs. One billion admits the original 207-node, 36-second flower at
// 96 kHz (715,392,000 node-frames) while retaining a finite DSP-work envelope.
const MAX_NODE_FRAMES: usize = 1_000_000_000;

#[derive(Default)]
struct WorkBudget {
    frames: usize,
    node_frames: usize,
}

impl WorkBudget {
    fn charge(&mut self, frames: usize, nodes: usize, sample_rate: u32) -> Result<()> {
        let fail = || {
            EngineError::new(
                "RESOURCE_LIMIT",
                "waveform exceeds source-history or graph-node work limit",
            )
        };
        let total_frames = self.frames.checked_add(frames).ok_or_else(fail)?;
        let total_nodes = self
            .node_frames
            .checked_add(frames.checked_mul(nodes).ok_or_else(fail)?)
            .ok_or_else(fail)?;
        if total_frames > sample_rate as usize * 600 || total_nodes > MAX_NODE_FRAMES {
            return Err(fail());
        }
        self.frames = total_frames;
        self.node_frames = total_nodes;
        Ok(())
    }
}

pub(crate) fn waveform(
    project: &ProjectIr,
    hash: &str,
    query: WaveformQuery,
    root: &Path,
) -> Result<Value> {
    crate::artifact::paths::require_absolute_root(root, "artifact root")?;
    if query.version != "companion-waveform-v1"
        || query.project_hash != hash
        || ![44100, 48000, 96000].contains(&query.sample_rate)
        || query.end_frame <= query.start_frame
        || query.end_frame as u64 > (1_u64 << 53) - 1
        || query.end_frame - query.start_frame > query.sample_rate as usize * 60
        || query.bins == 0
        || query.bins > 2048
        || query.bins > query.end_frame - query.start_frame
    {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "invalid waveform identity, rate, range or bins",
        ));
    }
    let profile = serde_json::to_value(engine_profile()?)?;
    let profile_hash = sha256_prefixed(canonical_json(&profile)?.as_bytes());
    let mut cache = CacheContext::new(root, &project.schema_version, &profile_hash);
    cache.decoded_assets_read_only = true;
    cache.preparation = Some(super::super::preparation::PlanReservation::default());
    if !["clip", "graph"].contains(&query.kind.as_str()) {
        return Err(EngineError::new(
            "INVALID_COMPANION_QUERY",
            "waveforms require a clip or standalone graph",
        ));
    }
    cache
        .preparation
        .as_mut()
        .unwrap()
        .reserve((query.end_frame - query.start_frame) * 8)?;
    let mut output = empty_audio(query.sample_rate, query.end_frame - query.start_frame);
    let mut work = WorkBudget::default();
    let mut stochastic_work = crate::dsp::stochastic_admission::Budget::default();
    let mut add = |execution: &mut runtime::RetainedGraphExecution,
                   origin: i64,
                   end: usize,
                   gain: f32,
                   envelope: Option<&SectionEnvelope>,
                   latency: usize|
     -> Result<()> {
        let needed = end.min((query.end_frame as i64 - origin).max(0) as usize);
        work.charge(needed, execution.node_count(), query.sample_rate)?;
        execution.admit_stochastic(&mut stochastic_work, needed)?;
        while execution.cursor() < needed {
            let local = execution.cursor();
            let count = (needed - local).min(crate::audio::buffer::BLOCK_SIZE);
            let audio = execution.advance(count)?;
            for index in 0..count {
                let frame = origin + (local + index) as i64;
                if frame < query.start_frame as i64 || frame >= query.end_frame as i64 {
                    continue;
                }
                let frame = frame as usize;
                let scale = gain * envelope.map_or(1.0, |envelope| envelope.gain(frame + latency));
                for channel in 0..2 {
                    output.data[channel][frame - query.start_frame] +=
                        audio.data[channel][index] * scale;
                }
            }
        }
        Ok(())
    };
    match query.kind.as_str() {
        "clip" => {
            if !project.clips.contains_key(&query.source_id) {
                return Err(EngineError::new(
                    "INVALID_COMPANION_QUERY",
                    "unknown waveform clip",
                ));
            }
            let tempo = compile_tempo_map(project)?;
            let latency = timeline_source_latency_frames(project)?;
            let mut placements = Vec::new();
            visit_arrangement_timeline(project, query.sample_rate, &tempo, |placement| {
                if let ArrangementPlacement::Clip { clip, .. } = placement
                    && clip.clip_id == query.source_id
                    && clip.start_frame < query.end_frame
                    && clip.end_frame > query.start_frame
                {
                    if placements.len() >= 512 {
                        return Err(EngineError::new(
                            "RESOURCE_LIMIT",
                            "waveform exceeds 512 clip placements",
                        ));
                    }
                    placements.push(clip);
                }
                Ok(())
            })?;
            for placement in placements {
                let mut clip = prepare_session_clip(
                    project,
                    placement,
                    latency,
                    query.sample_rate,
                    0,
                    &mut cache,
                )?;
                let origin = clip.placement.start_frame as i64 - latency as i64;
                let length = clip.placement.end_frame - clip.placement.start_frame;
                add(
                    &mut clip.execution,
                    origin,
                    length,
                    clip.gain,
                    clip.placement.output_envelope.as_ref(),
                    latency,
                )?;
            }
        }
        "graph" => {
            if query.source_id != "main"
                || !["signal", "buffer", "materialization"]
                    .contains(&project.standalone.source_kind.as_str())
            {
                return Err(EngineError::new(
                    "INVALID_COMPANION_QUERY",
                    "waveform graph must be the standalone source",
                ));
            }
            let graph = project
                .dsp_graphs
                .get(&query.source_id)
                .ok_or_else(|| EngineError::new("INVALID_IR", "waveform graph missing"))?;
            let duration = if let Some(duration) = project.standalone.duration_seconds {
                duration
            } else {
                buffer_duration_seconds_read_only(
                    root,
                    &project.schema_version,
                    &profile_hash,
                    project,
                    graph,
                )?
                .0
            };
            let frames = round_ties_even(duration * f64::from(query.sample_rate))? as usize;
            crate::dsp::stochastic_admission::project(project, query.sample_rate, frames)?;
            let plan = compile_plan(graph, &graph.root)?;
            let latency = crate::dsp::graph_timing::latency_frames(&plan)?;
            let mut execution =
                prepare_graph_execution(plan, project, query.sample_rate, 0, frames, &mut cache)?;
            add(
                &mut execution,
                -(latency as i64),
                frames.checked_add(latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "waveform duration overflow")
                })?,
                1.0,
                None,
                0,
            )?;
        }
        _ => {
            return Err(EngineError::new(
                "INVALID_COMPANION_QUERY",
                "waveforms require a clip or standalone graph",
            ));
        }
    }
    let mut channels = Vec::new();
    for samples in &output.data {
        let mut bins = Vec::new();
        for bin in 0..query.bins {
            let start = bin * samples.len() / query.bins;
            let end = (bin + 1) * samples.len() / query.bins;
            let (mut min, mut max) = (f32::INFINITY, f32::NEG_INFINITY);
            for &sample in &samples[start..end] {
                if !sample.is_finite() {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "waveform source contains non-finite PCM",
                    ));
                }
                min = min.min(sample);
                max = max.max(sample);
            }
            bins.push([min, max]);
        }
        channels.push(bins);
    }
    let identity = json!({"query":query,"engineProfileHash":profile_hash,"signal":"authored-source-pre-routing-v1","seed":0});
    Ok(
        json!({"version":"companion-waveform-v1","projectHash":hash,"kind":query.kind,"sourceId":query.source_id,
        "sampleRate":query.sample_rate,"startFrame":query.start_frame,"endFrame":query.end_frame,"bins":query.bins,
        "signal":"authored-source-pre-routing-v1","identity":sha256_prefixed(canonical_json(&identity)?.as_bytes()),
        "pcmHash":hash_pcm(&output),"channels":channels}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn companion_waveform_accounts_graph_work_before_processing() {
        let mut budget = WorkBudget::default();
        budget.charge(36 * 96000, 207, 96000).unwrap();
        assert_eq!(budget.node_frames, 715_392_000);
        assert_eq!(
            budget.charge(36 * 96000, 207, 96000).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(budget.node_frames, 715_392_000);
        let mut boundary = WorkBudget::default();
        boundary.charge(1_000_000, 1000, 48000).unwrap();
        assert_eq!(
            boundary.charge(1, 1, 48000).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        let mut history = WorkBudget::default();
        history.charge(600 * 44100, 1, 44100).unwrap();
        assert_eq!(
            history.charge(1, 1, 44100).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(
            WorkBudget::default()
                .charge(usize::MAX, 2, 96000)
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
    }

    #[test]
    fn companion_waveform_matches_native_clip_taps_at_all_rates() {
        let root = std::env::temp_dir().join(format!("companion-waveform-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        for fixture in [
            "section-transition-state-project",
            "arrangement-materialization-clips",
            "companion-waveform-transforms",
        ] {
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join(format!("tests/fixtures/{fixture}.ir.json"));
            let (project, _, hash) = crate::ir::load::load_prepared_project(&path).unwrap();
            for rate in [44100, 48000, 96000] {
                let profile = engine_profile_hash(&engine_profile().unwrap()).unwrap();
                let mut cache = CacheContext::new(&root, &project.schema_version, &profile);
                let mut reference =
                    open_arrangement_execution(&project, rate, 0, &mut cache).unwrap();
                let latency = reference.latency_frames();
                let end = (rate * 2) as usize;
                let rendered = reference.advance_with_taps(end + latency).unwrap();
                for (source, tap) in &rendered.clip_taps {
                    let query = WaveformQuery {
                        version: "companion-waveform-v1".into(),
                        project_hash: hash.clone(),
                        kind: "clip".into(),
                        source_id: source.clone(),
                        sample_rate: rate,
                        start_frame: rate as usize / 8,
                        end_frame: end,
                        bins: 37,
                    };
                    let start = query.start_frame;
                    let page = waveform(&project, &hash, query, &root).unwrap();
                    let mut cropped = empty_audio(rate, end - start);
                    for channel in 0..2 {
                        cropped.data[channel]
                            .copy_from_slice(&tap.data[channel][start + latency..end + latency]);
                    }
                    if fixture == "companion-waveform-transforms" {
                        assert!(
                            cropped.data[0].iter().any(|sample| sample.abs() > 0.01),
                            "transformed fixture source must contribute real PCM"
                        );
                    }
                    assert_eq!(
                        page["pcmHash"],
                        hash_pcm(&cropped),
                        "{fixture}:{source}:{rate}"
                    );
                    for channel in 0..2 {
                        for bin in 0..37 {
                            let values = &cropped.data[channel]
                                [bin * (end - start) / 37..(bin + 1) * (end - start) / 37];
                            assert_eq!(
                                page["channels"][channel][bin][0].as_f64().unwrap(),
                                f64::from(values.iter().copied().fold(f32::INFINITY, f32::min))
                            );
                            assert_eq!(
                                page["channels"][channel][bin][1].as_f64().unwrap(),
                                f64::from(values.iter().copied().fold(f32::NEG_INFINITY, f32::max))
                            );
                        }
                    }
                }
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn companion_waveform_rejects_forged_identity_and_unbounded_ranges() {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/silent-project.ir.json");
        let (project, _, hash) = crate::ir::load::load_prepared_project(&path).unwrap();
        let root = std::env::temp_dir();
        let request = || WaveformQuery {
            version: "companion-waveform-v1".into(),
            project_hash: hash.clone(),
            kind: "graph".into(),
            source_id: "main".into(),
            sample_rate: 48000,
            start_frame: 0,
            end_frame: 4800,
            bins: 32,
        };
        let page = waveform(&project, &hash, request(), &root).unwrap();
        assert!(
            page["channels"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|channel| channel.as_array().unwrap())
                .all(|bin| bin == &json!([0.0, 0.0]))
        );
        let mut bad = request();
        bad.project_hash = "forged".into();
        assert!(waveform(&project, &hash, bad, &root).is_err());
        let mut bad = request();
        bad.end_frame = 48000 * 61;
        assert!(waveform(&project, &hash, bad, &root).is_err());
        let mut bad = request();
        bad.bins = 2049;
        assert!(waveform(&project, &hash, bad, &root).is_err());
        let mut bad = request();
        bad.source_id = "missing".into();
        assert!(waveform(&project, &hash, bad, &root).is_err());
    }
}
