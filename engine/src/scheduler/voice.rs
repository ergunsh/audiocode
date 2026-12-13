use std::collections::BTreeMap;
use std::sync::Arc;

use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::CanonicalEventId;

/// A NoteOn/NoteOff identity. It is the exact canonical pattern event ID, not
/// a temporary slot number or a query-local counter.
pub type NoteId = CanonicalEventId;

/// A canonical instrument choke-group name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ChokeGroupId(Arc<str>);

impl ChokeGroupId {
    pub fn new(value: impl Into<Arc<str>>) -> Option<Self> {
        let value = value.into();
        (!value.is_empty()).then_some(Self(value))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// The configured response when all voice slots are occupied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VoiceStealingPolicy {
    #[default]
    Oldest,
    Quietest,
    None,
}

/// The observable lifecycle of one voice slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceState {
    Idle,
    Held,
    Releasing,
}

impl VoiceState {
    const fn is_active(self) -> bool {
        !matches!(self, Self::Idle)
    }
}

/// Data required to bind a fresh NoteOn to a voice slot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceStart {
    pub note_id: NoteId,
    pub onset_frame: u64,
    pub choke_group: Option<ChokeGroupId>,
}

/// A successful allocation. `stolen_note` is present only if an active voice
/// had to be replaced, so callers can execute its termination before resetting
/// the slot for the incoming note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Allocation {
    pub slot: usize,
    pub stolen_note: Option<NoteId>,
}

/// Result of attempting a NoteOn allocation. `Overflow` corresponds to the
/// `none` policy and should be reported as the IR/runtime diagnostic.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllocationOutcome {
    Allocated(Allocation),
    Overflow,
}

#[derive(Debug, Clone)]
struct VoiceSlot {
    state: VoiceState,
    note_id: Option<NoteId>,
    onset_frame: u64,
    choke_group: Option<ChokeGroupId>,
    detector_level: f32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceSlotCheckpoint {
    state: String,
    note_id: Option<String>,
    onset_frame: u64,
    choke_group: Option<String>,
    detector_level_bits: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceAllocatorCheckpoint {
    version: String,
    policy: String,
    slots: Vec<VoiceSlotCheckpoint>,
}

fn policy_name(policy: VoiceStealingPolicy) -> &'static str {
    match policy {
        VoiceStealingPolicy::Oldest => "oldest",
        VoiceStealingPolicy::Quietest => "quietest",
        VoiceStealingPolicy::None => "none",
    }
}

fn state_name(state: VoiceState) -> &'static str {
    match state {
        VoiceState::Idle => "idle",
        VoiceState::Held => "held",
        VoiceState::Releasing => "releasing",
    }
}

impl VoiceSlot {
    const fn idle() -> Self {
        Self {
            state: VoiceState::Idle,
            note_id: None,
            onset_frame: 0,
            choke_group: None,
            detector_level: f32::INFINITY,
        }
    }
}

/// Fixed-polyphony deterministic allocator.
///
/// Construction allocates the slot storage once. All NoteOn, NoteOff, level,
/// choke, and retirement methods operate in-place and allocate no heap memory.
#[derive(Debug, Clone)]
pub struct VoiceAllocator {
    policy: VoiceStealingPolicy,
    slots: Vec<VoiceSlot>,
}

impl VoiceAllocator {
    /// Moves validated live allocation metadata, preserving release/onset and
    /// the quietest detector. Destination slots are a compact ascending prefix.
    pub(crate) fn migrate_into(
        &mut self,
        candidate: &mut Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) {
        for (old, new, next_id) in moves {
            let (old, new) = (*old, *new);
            candidate.slots[new] = std::mem::replace(&mut self.slots[old], VoiceSlot::idle());
            candidate.slots[new].note_id =
                Some(CanonicalEventId::new(next_id.clone()).expect("validated event identity"));
        }
    }
    /// Clear allocation metadata in place before transport voice chasing.
    pub(crate) fn initialize(&mut self) {
        self.slots.fill(VoiceSlot::idle());
    }

    /// Restore one prepared allocation into its original slot with a restarted
    /// detector. This is analytic chase metadata, not an exact checkpoint.
    pub(crate) fn chase_slot(
        &mut self,
        index: usize,
        start: VoiceStart,
        released: bool,
    ) -> Result<()> {
        let slot = self.slots.get_mut(index).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "chased voice slot exceeds prepared pool")
        })?;
        if slot.state.is_active() {
            return Err(EngineError::new(
                "INVALID_IR",
                "chase intervals overlap one voice slot",
            ));
        }
        *slot = VoiceSlot {
            state: if released {
                VoiceState::Releasing
            } else {
                VoiceState::Held
            },
            note_id: Some(start.note_id),
            onset_frame: start.onset_frame,
            choke_group: start.choke_group,
            detector_level: f32::INFINITY,
        };
        Ok(())
    }

    /// Preparation-only proof of a reachable prefix of the authored pool.
    /// Lowest-free-slot allocation cannot reach beyond all NoteOns, or beyond
    /// their peak overlapping lifetimes when the source supplies a valid fixed
    /// release bound. One whole processing block of slack covers retirement.
    /// This does not alter authored polyphony or overflow/stealing policy.
    pub(crate) fn reachable_capacity(
        authored: usize,
        timed: &[super::TimedEvent],
        release_frames: Option<u64>,
    ) -> usize {
        let count = timed
            .iter()
            .filter(|event| event.kind == super::EventKind::NoteOn)
            .count();
        let event_bound = count.max(1).min(authored);
        let Some(release) = release_frames else {
            return event_bound;
        };
        let offs = timed
            .iter()
            .filter(|event| event.kind == super::EventKind::NoteOff)
            .map(|event| (event.event_id.as_str(), event.frame))
            .collect::<BTreeMap<_, _>>();
        let mut boundaries = Vec::with_capacity(count.saturating_mul(2));
        for event in timed
            .iter()
            .filter(|event| event.kind == super::EventKind::NoteOn)
        {
            // Same-frame NoteOff precedes NoteOn: the new voice remains held.
            let end = offs
                .get(event.event_id.as_str())
                .filter(|&&off| off > event.frame)
                .map_or(u64::MAX, |off| {
                    off.saturating_add(release)
                        .saturating_add(crate::audio::buffer::BLOCK_SIZE as u64)
                });
            boundaries.push((event.frame, 1_i64));
            boundaries.push((end, -1_i64));
        }
        boundaries.sort_unstable();
        let (mut current, mut peak) = (0_i64, 0_i64);
        for (_, change) in boundaries {
            current += change;
            peak = peak.max(current);
        }
        event_bound.min((peak as usize).max(1))
    }

    pub fn new(max_voices: usize, policy: VoiceStealingPolicy) -> Self {
        Self {
            policy,
            slots: vec![VoiceSlot::idle(); max_voices],
        }
    }

    pub fn max_voices(&self) -> usize {
        self.slots.len()
    }

    pub fn state(&self, slot: usize) -> Option<VoiceState> {
        self.slots.get(slot).map(|voice| voice.state)
    }

    pub(crate) fn note_id(&self, slot: usize) -> Option<&NoteId> {
        self.slots.get(slot)?.note_id.as_ref()
    }

    pub(crate) fn slot_is_active(&self, slot: usize) -> bool {
        self.slots
            .get(slot)
            .is_some_and(|voice| voice.state.is_active())
    }

    pub(crate) fn slot_is_releasing(&self, slot: usize) -> bool {
        self.slots
            .get(slot)
            .is_some_and(|voice| voice.state == VoiceState::Releasing)
    }

    pub(crate) fn slot_onset_frame(&self, slot: usize) -> Option<u64> {
        self.slots
            .get(slot)
            .filter(|voice| voice.state.is_active())
            .map(|voice| voice.onset_frame)
    }

    pub(crate) fn slot_choke_group(&self, slot: usize) -> Option<&str> {
        self.slots
            .get(slot)
            .filter(|voice| voice.state.is_active())?
            .choke_group
            .as_ref()
            .map(ChokeGroupId::as_str)
    }

    pub(crate) fn slot_detector_bits(&self, slot: usize) -> Option<u32> {
        self.slots
            .get(slot)
            .filter(|voice| voice.state.is_active())
            .map(|voice| voice.detector_level.to_bits())
    }

    pub(crate) fn checkpoint(&self) -> Result<Value> {
        Ok(serde_json::to_value(VoiceAllocatorCheckpoint {
            version: "voice-allocator-v1".into(),
            policy: policy_name(self.policy).into(),
            slots: self
                .slots
                .iter()
                .map(|slot| VoiceSlotCheckpoint {
                    state: state_name(slot.state).into(),
                    note_id: slot.note_id.as_ref().map(|id| id.as_str().to_owned()),
                    onset_frame: slot.onset_frame,
                    choke_group: slot
                        .choke_group
                        .as_ref()
                        .map(|group| group.as_str().to_owned()),
                    detector_level_bits: slot.detector_level.to_bits(),
                })
                .collect(),
        })?)
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: VoiceAllocatorCheckpoint =
            serde_json::from_value(value.clone()).map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "voice allocator checkpoint shape is invalid",
                )
            })?;
        if state.version != "voice-allocator-v1"
            || state.policy != policy_name(self.policy)
            || state.slots.len() != self.slots.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "voice allocator checkpoint policy or extent is incompatible",
            ));
        }
        let frame = u64::try_from(frame).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "voice allocator frame is too large")
        })?;
        for (slot, restored) in self.slots.iter_mut().zip(state.slots) {
            let detector_level = f32::from_bits(restored.detector_level_bits);
            let restored_state = match restored.state.as_str() {
                "idle" => VoiceState::Idle,
                "held" => VoiceState::Held,
                "releasing" => VoiceState::Releasing,
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "voice allocator checkpoint state is incompatible",
                    ));
                }
            };
            if detector_level.is_nan()
                || detector_level.is_sign_negative()
                || (restored_state == VoiceState::Idle
                    && (restored.note_id.is_some()
                        || restored.onset_frame != 0
                        || restored.choke_group.is_some()
                        || detector_level != f32::INFINITY))
                || (restored_state != VoiceState::Idle
                    && (restored.note_id.as_deref().is_none_or(str::is_empty)
                        || restored.onset_frame >= frame))
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "voice allocator checkpoint slot is incompatible",
                ));
            }
            let note_id = restored
                .note_id
                .map(|value| CanonicalEventId::new(Arc::<str>::from(value)))
                .transpose()
                .map_err(|_| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "voice allocator checkpoint note identity is invalid",
                    )
                })?;
            let choke_group = match restored.choke_group {
                Some(value) => {
                    Some(ChokeGroupId::new(Arc::<str>::from(value)).ok_or_else(|| {
                        EngineError::new(
                            "INVALID_CHECKPOINT",
                            "voice allocator checkpoint choke identity is invalid",
                        )
                    })?)
                }
                None => None,
            };
            *slot = VoiceSlot {
                state: restored_state,
                note_id,
                onset_frame: restored.onset_frame,
                choke_group,
                detector_level,
            };
        }
        Ok(())
    }

    /// Allocates the lowest idle slot, or deterministically steals according to
    /// the configured policy. This reset happens only after the chosen
    /// `stolen_note` identity has been returned to the caller.
    pub fn allocate(&mut self, start: VoiceStart) -> AllocationOutcome {
        let selection = self
            .slots
            .iter()
            .position(|slot| slot.state == VoiceState::Idle)
            .map(Some)
            .unwrap_or_else(|| self.steal_candidate());
        let Some(slot_index) = selection else {
            return AllocationOutcome::Overflow;
        };

        let slot = &mut self.slots[slot_index];
        let stolen_note = slot.note_id.clone();
        *slot = VoiceSlot {
            state: VoiceState::Held,
            note_id: Some(start.note_id),
            onset_frame: start.onset_frame,
            choke_group: start.choke_group,
            detector_level: f32::INFINITY,
        };
        AllocationOutcome::Allocated(Allocation {
            slot: slot_index,
            stolen_note,
        })
    }

    /// Starts release for the voice bound to this exact NoteOff identity.
    pub fn note_off(&mut self, note_id: &NoteId) -> Option<usize> {
        let slot_index = self.slots.iter().position(|slot| {
            slot.state.is_active()
                && slot
                    .note_id
                    .as_ref()
                    .is_some_and(|active| active == note_id)
        })?;
        self.slots[slot_index].state = VoiceState::Releasing;
        Some(slot_index)
    }

    /// Ends all currently active members of `group` in deterministic slot order.
    /// The returned count can exceed `output.len()`; callers that need each slot
    /// should supply an output slice at least `max_voices()` long.
    #[cfg(test)]
    pub fn choke_group_slots(&self, group: &ChokeGroupId, output: &mut [usize]) -> usize {
        let mut count = 0;
        for (slot_index, slot) in self.slots.iter().enumerate() {
            if slot.state.is_active() && slot.choke_group.as_ref() == Some(group) {
                if let Some(destination) = output.get_mut(count) {
                    *destination = slot_index;
                }
                count += 1;
            }
        }
        count
    }

    /// Performs the choke transition for all matching active slots. Voices stay
    /// allocated while their release tail is rendered; call `retire` once their
    /// instrument program reports silence or reaches its explicit tail bound.
    pub fn release_choke_group(&mut self, group: &ChokeGroupId) -> usize {
        let mut count = 0;
        for slot in &mut self.slots {
            if slot.state.is_active() && slot.choke_group.as_ref() == Some(group) {
                slot.state = VoiceState::Releasing;
                count += 1;
            }
        }
        count
    }

    /// Updates the versioned detector level used by `quietest` stealing. A
    /// non-finite level is made loudest (`+∞`) so malformed measurements cannot
    /// introduce platform-specific NaN ordering.
    pub fn set_detector_level(&mut self, slot: usize, level: f32) -> bool {
        let Some(voice) = self.slots.get_mut(slot) else {
            return false;
        };
        voice.detector_level = if level.is_finite() {
            level
        } else {
            f32::INFINITY
        };
        true
    }

    /// Marks a released or stolen voice as reusable. The caller must only do so
    /// after ending its DSP state; this method intentionally does not infer a
    /// tail duration.
    pub fn retire(&mut self, slot: usize) -> bool {
        let Some(voice) = self.slots.get_mut(slot) else {
            return false;
        };
        *voice = VoiceSlot::idle();
        true
    }

    fn steal_candidate(&self) -> Option<usize> {
        match self.policy {
            VoiceStealingPolicy::None => None,
            VoiceStealingPolicy::Oldest => self
                .slots
                .iter()
                .enumerate()
                .filter(|(_, slot)| slot.state.is_active())
                .min_by_key(|(index, slot)| (slot.onset_frame, *index))
                .map(|(index, _)| index),
            VoiceStealingPolicy::Quietest => self
                .slots
                .iter()
                .enumerate()
                .filter(|(_, slot)| slot.state.is_active())
                .min_by(|(left_index, left), (right_index, right)| {
                    left.detector_level
                        .total_cmp(&right.detector_level)
                        .then_with(|| left.onset_frame.cmp(&right.onset_frame))
                        .then_with(|| left_index.cmp(right_index))
                })
                .map(|(index, _)| index),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(value: &str) -> NoteId {
        CanonicalEventId::new(Arc::<str>::from(value)).unwrap()
    }

    fn start(id_value: &str, onset_frame: u64, group: Option<&str>) -> VoiceStart {
        VoiceStart {
            note_id: id(id_value),
            onset_frame,
            choke_group: group.and_then(|value| ChokeGroupId::new(Arc::<str>::from(value))),
        }
    }

    fn lifetime_events(notes: &[(u64, Option<u64>)]) -> Vec<super::super::TimedEvent> {
        notes
            .iter()
            .enumerate()
            .flat_map(|(index, &(on, off))| {
                let mut events = vec![super::super::TimedEvent {
                    frame: on,
                    kind: super::super::EventKind::NoteOn,
                    event_id: id(&index.to_string()),
                }];
                if let Some(off) = off {
                    events.push(super::super::TimedEvent {
                        frame: off,
                        kind: super::super::EventKind::NoteOff,
                        event_id: id(&index.to_string()),
                    });
                }
                events
            })
            .collect()
    }

    #[test]
    fn reachable_capacity_preserves_release_retirement_and_authored_limits() {
        let notes = lifetime_events(&[(0, Some(100)), (611, Some(700)), (1212, Some(1300))]);
        // 512-frame retirement slack overlaps the first two and last two.
        assert_eq!(VoiceAllocator::reachable_capacity(1024, &notes, Some(0)), 2);
        assert_eq!(
            VoiceAllocator::reachable_capacity(1024, &notes, Some(1000)),
            3
        );
        assert_eq!(VoiceAllocator::reachable_capacity(1, &notes, Some(1000)), 1);
        assert_eq!(VoiceAllocator::reachable_capacity(1024, &notes, None), 3);
        assert_eq!(VoiceAllocator::reachable_capacity(1024, &[], Some(0)), 1);
    }

    #[test]
    fn reachable_capacity_keeps_same_frame_and_missing_off_notes_held() {
        let notes = lifetime_events(&[
            (0, Some(0)),
            (1000, None),
            (2000, Some(2000)),
            (3000, Some(3001)),
        ]);
        assert_eq!(VoiceAllocator::reachable_capacity(1024, &notes, Some(0)), 4);
        assert_eq!(VoiceAllocator::reachable_capacity(2, &notes, Some(0)), 2);
    }

    #[test]
    fn allocation_uses_lowest_free_slot_then_oldest_with_slot_tie_break() {
        let mut allocator = VoiceAllocator::new(3, VoiceStealingPolicy::Oldest);
        assert_eq!(
            allocator.allocate(start("a", 10, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 0,
                stolen_note: None
            })
        );
        assert_eq!(
            allocator.allocate(start("b", 8, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 1,
                stolen_note: None
            })
        );
        assert_eq!(
            allocator.allocate(start("c", 8, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 2,
                stolen_note: None
            })
        );
        assert_eq!(
            allocator.allocate(start("d", 20, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 1,
                stolen_note: Some(id("b"))
            })
        );
        assert_eq!(allocator.note_id(1), Some(&id("d")));
    }

    #[test]
    fn quietest_uses_level_then_oldest_then_slot() {
        let mut allocator = VoiceAllocator::new(3, VoiceStealingPolicy::Quietest);
        for (name, onset) in [("a", 5), ("b", 4), ("c", 4)] {
            assert!(matches!(
                allocator.allocate(start(name, onset, None)),
                AllocationOutcome::Allocated(_)
            ));
        }
        allocator.set_detector_level(0, 0.2);
        allocator.set_detector_level(1, 0.1);
        allocator.set_detector_level(2, 0.1);
        assert_eq!(
            allocator.allocate(start("d", 9, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 1,
                stolen_note: Some(id("b"))
            })
        );
        allocator.set_detector_level(1, f32::NAN);
        assert_eq!(
            allocator.allocate(start("e", 10, None)),
            AllocationOutcome::Allocated(Allocation {
                slot: 2,
                stolen_note: Some(id("c"))
            })
        );
    }

    #[test]
    fn none_policy_reports_overflow_and_noteoff_keeps_slot_for_release() {
        let mut allocator = VoiceAllocator::new(1, VoiceStealingPolicy::None);
        assert!(matches!(
            allocator.allocate(start("a", 0, None)),
            AllocationOutcome::Allocated(_)
        ));
        assert_eq!(
            allocator.allocate(start("b", 1, None)),
            AllocationOutcome::Overflow
        );
        assert_eq!(allocator.note_off(&id("a")), Some(0));
        assert_eq!(allocator.state(0), Some(VoiceState::Releasing));
        assert!(allocator.retire(0));
        assert!(matches!(
            allocator.allocate(start("b", 1, None)),
            AllocationOutcome::Allocated(_)
        ));
    }

    #[test]
    fn choke_selection_and_release_are_slot_stable() {
        let mut allocator = VoiceAllocator::new(4, VoiceStealingPolicy::Oldest);
        allocator.allocate(start("open-1", 1, Some("hats")));
        allocator.allocate(start("kick", 2, Some("kicks")));
        allocator.allocate(start("open-2", 3, Some("hats")));
        let hats = ChokeGroupId::new(Arc::<str>::from("hats")).unwrap();
        let mut slots = [usize::MAX; 4];
        assert_eq!(allocator.choke_group_slots(&hats, &mut slots), 2);
        assert_eq!(&slots[..2], &[0, 2]);
        assert_eq!(allocator.release_choke_group(&hats), 2);
        assert_eq!(allocator.state(0), Some(VoiceState::Releasing));
        assert_eq!(allocator.state(1), Some(VoiceState::Held));
        assert_eq!(allocator.state(2), Some(VoiceState::Releasing));
    }
}
