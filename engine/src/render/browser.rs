//! Single-worker, whole-master WebAssembly entry. The CLI's disk cache,
//! checkpoints, clocks and publication never participate in a web render.
use super::*;
use sha2::{Digest, Sha256};
use std::cell::RefCell;

const RATE: u32 = 48_000;
const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_FRAMES: usize = RATE as usize * 60;

// All storage is owned by this instance. JS writes only the requested input,
// then copies results before the next call. No caller-supplied raw pointers.
#[derive(Default)]
struct Exchange {
    input: Vec<u8>,
    result: Vec<u8>,
    wav: Vec<u8>,
    audio: Vec<DecodedAudio>,
}
thread_local! {
    static DATA: RefCell<Exchange> = RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn input(size: usize) -> *mut u8 {
    DATA.with_borrow_mut(|data| {
        if size > MAX_INPUT {
            data.input.clear();
            return std::ptr::null_mut();
        }
        data.input.resize(size, 0);
        data.input.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sha256() -> *const u8 {
    DATA.with_borrow_mut(|data| {
        data.result = Sha256::digest(&data.input).to_vec();
        data.result.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn result_size() -> usize {
    DATA.with_borrow(|data| data.result.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn render_master() -> *const u8 {
    DATA.with_borrow_mut(|data| {
        data.audio.clear();
        data.wav.clear();
        let reply = render_memory(data).unwrap_or_else(|e| {
            json!({
                "error": {"code":e.code,"message":e.message,"details":e.details}
            })
        });
        data.result = reply.to_string().into_bytes();
        data.result.as_ptr()
    })
}

fn limit() -> EngineError {
    EngineError::new(
        "RESOURCE_LIMIT",
        "Browser render exceeds 60 seconds or the in-memory track budget",
    )
}

fn render_memory(data: &mut Exchange) -> Result<Value> {
    crate::render::preparation::preflight_json(&data.input, None)?;
    let (project, _, hash) = crate::ir::load::decode_project(&data.input)?;
    if !project.assets.is_empty()
        || !project.materializations.is_empty()
        || !project.clips.is_empty()
    {
        return Err(EngineError::new(
            "UNSUPPORTED_WEB_SOURCE",
            "Use the native package for samples, frozen sources and audio clips",
        ));
    }
    let project = &project;
    let target = &project.roots.master;
    let master = &project.masters[target];
    let bus = &project.buses[&master.input];
    let graph = match bus.inputs.first() {
        Some(BusInputIr::Graph { graph, .. }) => project.dsp_graphs.get(graph),
        _ => project.dsp_graphs.values().next(),
    }
    .ok_or_else(|| EngineError::new("INVALID_IR", "Missing render graph"))?;
    let mut cache = CacheContext::new(Path::new("/"), &project.schema_version, "web-memory");
    let duration = resolve_duration(project, graph, &mut cache, RATE)?;
    let source =
        usize::try_from(round_ties_even(duration * f64::from(RATE))?).map_err(|_| limit())?;
    let latency = target_latency_frames(project, target, RATE)?;
    let tail = target_tail_frames(project, target, RATE, &mut cache)?;
    let frames = source.checked_add(tail).ok_or_else(limit)?;
    let end = frames.checked_add(latency).ok_or_else(limit)?;
    if source == 0
        || end > MAX_FRAMES
        || project.patterns.len() > 64
        || end.saturating_mul(project.patterns.len() + project.buses.len()) > MAX_FRAMES * 12
    {
        return Err(limit());
    }
    crate::dsp::stochastic_admission::project(project, RATE, end)?;
    let mut stems = BTreeMap::new();
    let mut graph_source = None;
    let (mut audio, mut delay, mut decay) = match project.standalone.source_kind.as_str() {
        "playable" => {
            let mut session = open_playable_session(project, RATE, 0, &mut cache)?;
            let delay = session.latency_frames();
            let block = session.advance_sources(
                (source + delay).min(end),
                None,
                SourceTapSelection::All,
            )?;
            stems = block.playable_taps;
            let mut sum = block.sum;
            pad_audio(&mut sum, end);
            (sum, delay, 0)
        }
        "arrangement" => {
            let source_delay = timeline_source_latency_frames(project)?;
            let mut sources = render_arrangement(
                project,
                RATE,
                (source + source_delay).min(end),
                0,
                &mut cache,
            )?;
            pad_arrangement_audio(&mut sources, end);
            let (routed, _) = render_authored_route_plan(
                0,
                project,
                &sources,
                &master.input,
                RATE,
                end,
                source,
                false,
            )?;
            (routed.post_fader, routed.latency_frames, routed.tail_frames)
        }
        "signal" => {
            let plan = compile_plan(graph, &graph.root)?;
            let delay = crate::dsp::graph_timing::latency_frames(&plan)?;
            let decay = graph_tail_frames(project, graph, &graph.root, RATE, &mut cache)?;
            let mut execution =
                prepare_graph_execution(plan, project, RATE, 0, source, &mut cache)?;
            let audio = execution.advance(end)?;
            graph_source = Some((audio.clone(), delay));
            (audio, delay, decay)
        }
        _ => {
            return Err(EngineError::new(
                "UNSUPPORTED_WEB_SOURCE",
                "Use a synthesized score",
            ));
        }
    };
    if project.standalone.source_kind != "arrangement" {
        let (extra, ring) = apply_effect_chain(
            0,
            project,
            &mut audio,
            &bus.chain,
            delay,
            source + delay + decay,
        )?;
        delay += extra;
        decay += ring;
        if let Some(config) = bus.width.as_ref() {
            width::process_at(0, &mut audio, config, 0, delay)?;
        }
        apply_bus_fader_and_pan(0, &mut audio, bus, delay)?;
    }
    let (extra, ring) = apply_effect_chain(
        0,
        project,
        &mut audio,
        &master.chain,
        delay,
        source + delay + decay,
    )?;
    if delay + extra != latency || decay + ring != tail || audio.frames() != end {
        return Err(EngineError::new("INVALID_IR", "Inconsistent master timing"));
    }
    for channel in &mut audio.data {
        channel.drain(..latency);
    }
    let measurements = measure(&audio, false);
    let diagnostics = check_ceiling(project, &measurements, "preview")?;
    // Preview remains available on a ceiling violation, export does not.
    if diagnostics.is_empty() {
        data.wav = encode_wav(&audio, "wav-pcm24")?;
    }
    let master_pcm = retain(data, audio, 0, frames)?;
    let mut tracks = BTreeMap::new();
    for (id, stem) in stems {
        tracks.insert(id, retain(data, stem, latency, frames)?);
    }
    let signal = graph_source
        .map(|(pcm, skip)| retain(data, pcm, skip, frames))
        .transpose()?;
    let grid = companion_grid::grid(
        project,
        &hash,
        companion_grid::GridQuery {
            version: "companion-grid-v1".into(),
            project_hash: hash.clone(),
            sample_rate: RATE,
            start_frame: 0,
            end_frame: frames as u64,
        },
    )?;
    let timeline = companion_timeline::timeline(
        project,
        &hash,
        companion_timeline::TimelineQuery {
            version: "companion-timeline-v1".into(),
            project_hash: hash.clone(),
            sample_rate: RATE,
            start_frame: 0,
            end_frame: frames as u64,
            offset: 0,
            limit: 512,
        },
    )?;
    let ids = project.patterns.keys().cloned().collect::<Vec<_>>();
    let mut notes = Vec::new();
    if !ids.is_empty() {
        let mut offset = 0;
        loop {
            let page = companion::notes(
                project,
                &hash,
                companion::NoteQuery {
                    version: "companion-notes-v1".into(),
                    project_hash: hash.clone(),
                    sample_rate: RATE,
                    source_id: None,
                    source_ids: Some(ids.clone()),
                    start_frame: 0,
                    end_frame: frames as u64,
                    offset,
                    limit: 2048,
                },
            )?;
            let value = serde_json::to_value(page)?;
            let next = value["nextOffset"].as_u64();
            notes.push(value);
            let Some(next) = next else { break };
            if next >= 16384 {
                return Err(limit());
            }
            offset = next as usize;
        }
    }
    Ok(json!({
        "projectHash":hash,"pcmHash":hash_pcm(&data.audio[0]),"frames":frames,"sampleRate":RATE,
        "peak":measurements.peak,"diagnostics":diagnostics,"master":master_pcm,
        "tracks":tracks,"signal":signal,"wav":[data.wav.as_ptr() as usize,data.wav.len()],
        "grid":grid,"timeline":timeline,"notes":notes
    }))
}

fn retain(
    data: &mut Exchange,
    audio: DecodedAudio,
    skip: usize,
    frames: usize,
) -> Result<[usize; 2]> {
    if audio.channels != 2
        || audio
            .data
            .iter()
            .any(|ch| ch.len() < skip + frames || ch.iter().any(|s| !s.is_finite()))
    {
        return Err(EngineError::new("INVALID_AUDIO", "Invalid stereo output"));
    }
    let pointers = std::array::from_fn(|i| audio.data[i][skip..].as_ptr() as usize);
    data.audio.push(audio);
    Ok(pointers)
}
