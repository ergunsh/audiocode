//! Preparation-only lifecycle simulation. The index stores analytic envelopes
//! and allocation decisions, never a DSP checkpoint or historical PCM.
use super::*;
use crate::instrument::VoiceLifetime;
use crate::render::preparation::{PlanReservation, add, multiply};
use crate::scheduler::interval::{Interval, IntervalIndex};

struct Segment {
    layer: usize,
    slot: usize,
    start: usize,
    end: usize,
    lifetime: VoiceLifetime,
}

pub(super) struct VoiceIndex {
    segments: Vec<Segment>,
    index: IntervalIndex,
    query: Vec<usize>,
}

fn push_segment(
    segments: &mut Vec<Segment>,
    value: Segment,
    reservation: &mut PlanReservation,
) -> Result<usize> {
    if segments.len() == segments.capacity() {
        let extra = segments.capacity().max(16);
        reservation.reserve(multiply(extra, std::mem::size_of::<Segment>())?)?;
        segments.reserve_exact(extra);
    }
    let index = segments.len();
    segments.push(value);
    Ok(index)
}

impl VoiceIndex {
    pub(super) fn prepare(
        layers: &mut [PlayableLayer],
        reservation: &mut PlanReservation,
    ) -> Result<Self> {
        let count = layers
            .iter()
            .try_fold(0, |n, layer| add(n, layer.timed.len()))?;
        let slots = layers
            .iter()
            .try_fold(0, |n, layer| add(n, layer.allocator.max_voices()))?;
        reservation.reserve(add(
            multiply(count, std::mem::size_of::<(u64, usize, usize)>())?,
            add(
                multiply(slots, std::mem::size_of::<Option<usize>>())?,
                multiply(layers.len(), 128)?,
            )?,
        )?)?;
        let mut events = Vec::with_capacity(count);
        // The per-layer scratch charge above covers both the active vector
        // header and this index. Keep the original layer order for ties.
        let mut choke_layers = Vec::new();
        let mut active: Vec<Vec<Option<usize>>> = layers
            .iter()
            .map(|layer| vec![None; layer.allocator.max_voices()])
            .collect();
        for (layer_index, layer) in layers.iter().enumerate() {
            if layer.choke_group.is_some() {
                choke_layers.push(layer_index);
            }
            for (event_index, event) in layer.timed.iter().enumerate() {
                if layer.event_end().is_none_or(|end| event.frame < end as u64) {
                    events.push((event.frame, layer_index, event_index));
                }
            }
        }
        events.sort_unstable();
        let mut segments: Vec<Segment> = Vec::new();
        let mut begin = 0;
        while begin < events.len() {
            let frame = events[begin].0;
            let boundary = usize::try_from(frame)
                .ok()
                .and_then(|f| f.checked_add(1))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "chase event frame is too large")
                })?;
            let end = begin + events[begin..].partition_point(|event| event.0 == frame);
            // As in ordinary rendering, every group choke precedes this frame's
            // canonical per-layer NoteOff/NoteOn sequence. No new note chokes itself.
            for &layer_index in &choke_layers {
                if layers[layer_index]
                    .event_end()
                    .is_some_and(|end| frame >= end as u64)
                {
                    continue;
                }
                let Some(group) = &layers[layer_index].choke_group else {
                    continue;
                };
                let choked = events[begin..end].iter().any(|&(_, other, event)| {
                    layers[other].choke_group.as_ref() == Some(group)
                        && layers[other].timed[event].kind == EventKind::NoteOn
                });
                if !choked {
                    continue;
                }
                for slot in 0..active[layer_index].len() {
                    let Some(old) = active[layer_index][slot] else {
                        continue;
                    };
                    if segments[old].end <= frame as usize {
                        continue;
                    }
                    let mut lifetime = segments[old].lifetime.clone();
                    lifetime.choke(frame);
                    segments[old].end = segments[old].end.min(boundary);
                    let next = push_segment(
                        &mut segments,
                        Segment {
                            layer: layer_index,
                            slot,
                            start: boundary,
                            end: lifetime.end() as usize,
                            lifetime,
                        },
                        reservation,
                    )?;
                    active[layer_index][slot] = Some(next);
                }
                let group = layers[layer_index].choke_group.clone().expect("checked");
                layers[layer_index].allocator.release_choke_group(&group);
            }
            for &(_, layer_index, event_index) in &events[begin..end] {
                let layer = &mut layers[layer_index];
                let event = &layer.timed[event_index];
                for (slot, current) in active[layer_index].iter_mut().enumerate() {
                    if current.is_some_and(|index| segments[index].end <= frame as usize) {
                        *current = None;
                        layer.allocator.retire(slot);
                    }
                }
                match event.kind {
                    EventKind::NoteOff => {
                        if let Some(slot) = (0..active[layer_index].len())
                            .find(|&slot| layer.allocator.note_id(slot) == Some(&event.event_id))
                        {
                            let old = active[layer_index][slot].expect("active allocation");
                            let mut lifetime = segments[old].lifetime.clone();
                            lifetime.note_off(frame);
                            segments[old].end = segments[old].end.min(boundary);
                            if lifetime.is_released() {
                                layer.allocator.note_off(&event.event_id);
                            }
                            let next = push_segment(
                                &mut segments,
                                Segment {
                                    layer: layer_index,
                                    slot,
                                    start: boundary,
                                    end: lifetime.end() as usize,
                                    lifetime,
                                },
                                reservation,
                            )?;
                            active[layer_index][slot] = Some(next);
                        }
                    }
                    EventKind::NoteOn => {
                        let allocation = layer.allocator.allocate(VoiceStart {
                            note_id: event.event_id.clone(),
                            onset_frame: frame,
                            choke_group: layer.choke_group.clone(),
                        });
                        let crate::scheduler::AllocationOutcome::Allocated(allocation) = allocation
                        else {
                            return Err(EngineError::new(
                                "VOICE_OVERFLOW",
                                "prepared chase polyphony exhausted with steal: none",
                            ));
                        };
                        let slot = allocation.slot;
                        if let Some(old) = active[layer_index][slot] {
                            segments[old].end = segments[old].end.min(boundary);
                        }
                        let value = layer.values.get(event.event_id.as_str()).ok_or_else(|| {
                            EngineError::new("INVALID_IR", "chase event lacks source note")
                        })?;
                        let binding = NoteBinding {
                            note_id: value.id.clone(),
                            frequency_hz: value.frequency_hz,
                            velocity: value.velocity,
                            gate: value.gate as f32,
                            random_seed: value.random_seed,
                            parameters: value.parameters.clone(),
                        };
                        let limit = layer.program.source_end().ok_or_else(|| {
                            EngineError::new(
                                "INVALID_IR",
                                "prepared chase requires finite source support",
                            )
                        })? as u64;
                        let lifetime = layer.program.prepare_lifetime(&binding, frame, limit)?;
                        let next = push_segment(
                            &mut segments,
                            Segment {
                                layer: layer_index,
                                slot,
                                start: boundary,
                                end: lifetime.end() as usize,
                                lifetime,
                            },
                            reservation,
                        )?;
                        active[layer_index][slot] = Some(next);
                    }
                    _ => {}
                }
            }
            begin = end;
        }
        // Empty intervals can arise from a zero-release off on the same frame.
        reservation.reserve(multiply(segments.len(), std::mem::size_of::<Interval>())?)?;
        let intervals = segments
            .iter()
            .enumerate()
            .map(|(value, segment)| Interval {
                start: segment.start,
                end: segment.end.max(segment.start),
                value,
            })
            .collect::<Vec<_>>();
        let index = IntervalIndex::prepare(&intervals, reservation)?;
        let query = Vec::with_capacity(index.query_capacity());
        for layer in layers {
            layer.initialize_empty(0)?;
        }
        Ok(Self {
            segments,
            index,
            query,
        })
    }

    pub(super) fn initialize(
        &mut self,
        layers: &mut [PlayableLayer],
        frame: usize,
    ) -> Result<usize> {
        let visited = self.index.query(frame, &mut self.query)?;
        for layer in layers.iter_mut() {
            layer.initialize_empty(frame)?;
        }
        for &index in &self.query {
            let segment = &self.segments[index];
            let layer = &mut layers[segment.layer];
            layer
                .program
                .chase_prepared(segment.slot, &segment.lifetime)?;
            // Only spent placements can skip a silent tail. Preserve the
            // original slot allocation for layers with future events.
            if layer.event_index == layer.timed.len()
                && let InstrumentProgram::Synth(program) = &mut layer.program
                && program.retire_silent_graph_tail(segment.slot)?
            {
                continue;
            }
            layer.allocator.chase_slot(
                segment.slot,
                VoiceStart {
                    note_id: CanonicalEventId::new(segment.lifetime.binding().note_id.clone())
                        .map_err(schedule_error)?,
                    onset_frame: segment.lifetime.start(),
                    choke_group: layer.choke_group.clone(),
                },
                segment.lifetime.is_released(),
            )?;
        }
        Ok(visited)
    }
}

/// Clip positioning uses the same half-open query, with graph recurrence reset
/// separately for the complete prepared group.
pub(super) struct ClipIndex {
    index: IntervalIndex,
    query: Vec<usize>,
}
impl ClipIndex {
    pub(super) fn prepare(
        clips: &[SessionClip],
        reservation: &mut PlanReservation,
    ) -> Result<Self> {
        reservation.reserve(multiply(clips.len(), std::mem::size_of::<Interval>())?)?;
        let intervals = clips
            .iter()
            .enumerate()
            .map(|(value, clip)| Interval {
                start: clip.placement.start_frame,
                end: clip.placement.end_frame,
                value,
            })
            .collect::<Vec<_>>();
        let index = IntervalIndex::prepare(&intervals, reservation)?;
        let query = Vec::with_capacity(index.query_capacity());
        Ok(Self { index, query })
    }
    pub(super) fn initialize(&mut self, clips: &mut [SessionClip], frame: usize) -> Result<usize> {
        let visited = self.index.query(frame, &mut self.query)?;
        for clip in clips.iter_mut() {
            clip.execution.initialize(0)?;
        }
        for &index in &self.query {
            let clip = &mut clips[index];
            clip.execution
                .initialize(frame - clip.placement.start_frame)?;
        }
        Ok(visited)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_timeline_chase_is_repeatable_at_choke_and_section_boundaries() {
        for fixture in [
            "playable-choke.ir.json",
            "section-transition-state-project.ir.json",
        ] {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures")
                .join(fixture);
            let (project, _, _) = crate::ir::load::load_project(&path).unwrap();
            let root =
                std::env::temp_dir().join(format!("audio-chase-{}-{fixture}", std::process::id()));
            std::fs::create_dir_all(&root).unwrap();
            for rate in [44_100, 48_000, 96_000] {
                let profile = engine_profile_hash(&engine_profile().unwrap()).unwrap();
                let mut cache = CacheContext::new(&root, &project.schema_version, &profile);
                cache.preparation = Some(PlanReservation::default());
                if fixture.starts_with("playable") {
                    let mut session = open_playable_session(&project, rate, 0, &mut cache).unwrap();
                    let mut anchors = vec![0, 1, rate as usize / 2, rate as usize * 3];
                    for layer in &session.layers {
                        for event in &layer.timed {
                            anchors.extend([event.frame as usize, event.frame as usize + 1]);
                        }
                    }
                    anchors.sort_unstable();
                    anchors.dedup();
                    for anchor in anchors {
                        session.initialize(anchor).unwrap();
                        let expected = session.advance(127).unwrap();
                        session.initialize(anchor).unwrap();
                        assert_eq!(
                            encode_planar_pcm(&session.advance(127).unwrap()),
                            encode_planar_pcm(&expected),
                            "{fixture} {rate} {anchor}"
                        );
                    }
                } else {
                    let mut session =
                        open_arrangement_execution(&project, rate, 0, &mut cache).unwrap();
                    for anchor in [
                        0,
                        1,
                        rate as usize,
                        rate as usize * 2,
                        rate as usize * 2 + 1,
                        rate as usize * 3,
                    ] {
                        session.initialize(anchor).unwrap();
                        let expected = session.advance_with_taps(127).unwrap();
                        session.initialize(anchor).unwrap();
                        assert_eq!(
                            encode_planar_pcm(&session.advance_with_taps(127).unwrap().sum),
                            encode_planar_pcm(&expected.sum),
                            "{fixture} {rate} {anchor}"
                        );
                    }
                }
            }
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}
