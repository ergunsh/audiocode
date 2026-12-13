//! Prospective timeline adoption uses native correspondence and moves live DSP
//! owners. It never serializes a snapshot or replays historical NoteOns.
use super::*;

type LayerMoves = Vec<(usize, usize, Arc<str>)>;
pub(crate) struct TimelineMigration {
    layers: Vec<LayerMoves>,
    ghosts: Vec<LayerMoves>,
    clips: Vec<usize>,
    pub(crate) retained_voices: usize,
    pub(crate) retired_voices: usize,
}

fn prepare_layers(
    old: &[PlayableLayer],
    new: &[PlayableLayer],
) -> Result<(Vec<LayerMoves>, usize, usize)> {
    if old.len() != new.len() {
        return Err(EngineError::new(
            "INVALID_REVISION",
            "timeline layer correspondence differs",
        ));
    }
    let mut plans = Vec::with_capacity(old.len());
    let mut retained = 0;
    let mut retired = 0;
    for (old, new) in old.iter().zip(new) {
        if old.tap_id != new.tap_id
            || old.instrument_id != new.instrument_id
            || old.choke_group != new.choke_group
            || old.gain.to_bits() != new.gain.to_bits()
            || old.output_envelope != new.output_envelope
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "timeline layer binding differs",
            ));
        }
        let mut moves = Vec::new();
        for slot in 0..old.allocator.max_voices() {
            if !old.program.slot_is_active(slot) {
                continue;
            }
            let id = old.program.slot_note_id(slot).ok_or_else(|| {
                EngineError::new("INVALID_REVISION", "active voice identity is absent")
            })?;
            // Exact placed on/off frames, pitch, gate, velocity, sample
            // selection and parameters; existing random progression survives.
            let binding = &old.values[id];
            let matching_id = new
                .values
                .get(id)
                .filter(|next| next.migration_identity == binding.migration_identity)
                .map(|next| &next.id)
                .or_else(|| {
                    old.migration_bindings
                        .get(&binding.migration_identity)
                        .and_then(Option::as_ref)
                        .and_then(|_| new.migration_bindings.get(&binding.migration_identity))
                        .and_then(Option::as_ref)
                });
            if let Some(next_id) = matching_id {
                if moves.len() >= new.allocator.max_voices() {
                    return Err(EngineError::new(
                        "RESOURCE_LIMIT",
                        "retained voices exceed candidate pool",
                    ));
                }
                moves.push((slot, moves.len(), next_id.clone()));
                retained += 1;
            } else {
                retired += 1;
            }
        }
        old.program.validate_migration(&new.program, &moves)?;
        plans.push(moves);
    }
    Ok((plans, retained, retired))
}

fn apply_layers(
    old: &mut [PlayableLayer],
    new: &mut [PlayableLayer],
    plans: &[LayerMoves],
    frame: usize,
) {
    for ((old, new), moves) in old.iter_mut().zip(new).zip(plans) {
        old.program.migrate_into(&mut new.program, moves);
        for (_, slot, id) in moves {
            // Equivalent immutable bindings belong to the candidate reservation;
            // retained voices must not keep historical parameter allocations.
            new.program
                .rebind_migrated_parameters(*slot, new.values[id.as_ref()].parameters.clone());
        }
        old.allocator.migrate_into(&mut new.allocator, moves);
        new.event_index = expected_layer_event_index(new, frame);
    }
}

impl PlayableSession {
    pub(crate) fn prepare_migration(&self, candidate: &Self) -> Result<TimelineMigration> {
        if self.sample_rate != candidate.sample_rate {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "timeline sample rate differs",
            ));
        }
        let (layers, retained_voices, retired_voices) =
            prepare_layers(&self.layers, &candidate.layers)?;
        Ok(TimelineMigration {
            layers,
            ghosts: vec![],
            clips: vec![],
            retained_voices,
            retired_voices,
        })
    }
    pub(crate) fn migrate_into(&mut self, candidate: &mut Self, plan: &TimelineMigration) {
        apply_layers(
            &mut self.layers,
            &mut candidate.layers,
            &plan.layers,
            self.cursor,
        );
        candidate.cursor = self.cursor;
    }
}

impl ArrangementSession {
    pub(crate) fn bind_clip_migration(
        &mut self,
        bindings: &BTreeMap<String, String>,
        reservation: &mut crate::render::preparation::PlanReservation,
    ) -> Result<()> {
        reservation.reserve(crate::render::preparation::multiply(self.clips.len(), 128)?)?;
        for clip in &mut self.clips {
            clip.migration_identity = Some(
                bindings
                    .get(&clip.placement.clip_id)
                    .ok_or_else(|| {
                        EngineError::new("INVALID_IR", "clip migration binding is absent")
                    })?
                    .clone(),
            );
        }
        Ok(())
    }
    pub(crate) fn prepare_migration(&self, candidate: &Self) -> Result<TimelineMigration> {
        if self.sample_rate != candidate.sample_rate
            || self.latency_frames != candidate.latency_frames
            || self.clips.len() != candidate.clips.len()
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "arrangement geometry differs",
            ));
        }
        let mut clips = Vec::new();
        for (index, (old, new)) in self.clips.iter().zip(&candidate.clips).enumerate() {
            let unchanged = old.migration_identity.is_some()
                && old.migration_identity == new.migration_identity
                && old.placement.clip_id == new.placement.clip_id
                && old.placement.start_frame == new.placement.start_frame
                && old.placement.end_frame == new.placement.end_frame
                && old.placement.preparation_frames == new.placement.preparation_frames
                && old.placement.output_envelope == new.placement.output_envelope;
            if unchanged {
                clips.push(index);
            } else if (old.placement.start_frame < self.cursor
                && old.placement.end_frame > self.cursor)
                || (new.placement.start_frame < self.cursor
                    && new.placement.end_frame > self.cursor)
            {
                return Err(EngineError::new(
                    "REVISION_INITIALIZATION_REQUIRED",
                    "changed active clip requires causal-group initialization",
                ));
            }
        }
        let (layers, held, retired) = prepare_layers(&self.layers, &candidate.layers)?;
        let (ghosts, ghost_held, ghost_retired) =
            prepare_layers(&self.ghost_layers, &candidate.ghost_layers)?;
        Ok(TimelineMigration {
            layers,
            ghosts,
            clips,
            retained_voices: held + ghost_held,
            retired_voices: retired + ghost_retired,
        })
    }
    pub(crate) fn migrate_into(&mut self, candidate: &mut Self, plan: &TimelineMigration) {
        apply_layers(
            &mut self.layers,
            &mut candidate.layers,
            &plan.layers,
            self.cursor,
        );
        apply_layers(
            &mut self.ghost_layers,
            &mut candidate.ghost_layers,
            &plan.ghosts,
            self.cursor,
        );
        for &index in &plan.clips {
            std::mem::swap(
                &mut self.clips[index].execution,
                &mut candidate.clips[index].execution,
            );
        }
        candidate.cursor = self.cursor;
    }
}
