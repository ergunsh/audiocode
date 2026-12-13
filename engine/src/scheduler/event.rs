use std::cmp::Ordering;
use std::sync::Arc;

use super::{BeatTime, ScheduleError, ScheduleResult, TempoMap};

const INVALID_NOTE: ScheduleError = ScheduleError {
    code: "INVALID_NOTE_EVENT",
    message: "a note event must have a non-empty ID, non-negative duration, and gate in [0, 1]",
};

/// Exact canonical event identity emitted by the pattern compiler.
///
/// `Arc<str>` lets event and voice state retain the string identity without a
/// heap allocation when it is copied during sample-accurate event processing.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CanonicalEventId(Arc<str>);

impl CanonicalEventId {
    pub fn new(value: impl Into<Arc<str>>) -> ScheduleResult<Self> {
        let value = value.into();
        if value.is_empty() {
            return Err(INVALID_NOTE);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Event categories in their required same-frame processing order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EventPhase {
    ExistingVoiceTermination,
    ClipEnd,
    ParameterBinding,
    ClipStart,
    NoteOn,
}

/// A scheduler event kind. The event ID in `TimedEvent` is the canonical
/// tie-breaker and, for note events, the NoteOn/NoteOff lookup identity.
///
/// The *declaration order* of these variants is the normative same-frame
/// precedence used by the derived `Ord` (see `phase`). v0.2 only ever emits
/// `NoteOff`/`NoteOn`; the clip/section/parameter kinds are retained because
/// removing them would silently drop that ordering contract, not because a
/// v0.2 code path constructs them.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EventKind {
    SectionCut,
    NoteOff,
    Choke,
    ClipEnd,
    ParameterBinding,
    ClipStart,
    NoteOn,
    Trigger,
}

impl EventKind {
    pub const fn phase(self) -> EventPhase {
        match self {
            Self::SectionCut | Self::NoteOff | Self::Choke => EventPhase::ExistingVoiceTermination,
            Self::ClipEnd => EventPhase::ClipEnd,
            Self::ParameterBinding => EventPhase::ParameterBinding,
            Self::ClipStart => EventPhase::ClipStart,
            Self::NoteOn | Self::Trigger => EventPhase::NoteOn,
        }
    }
}

/// An event whose resolved frame may still be negative while preroll is being
/// calculated. Call `clip_to_project` before emitting project audio events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEvent {
    pub frame: i64,
    pub kind: EventKind,
    pub event_id: CanonicalEventId,
}

impl ResolvedEvent {
    pub fn clip_to_project(self) -> Option<TimedEvent> {
        u64::try_from(self.frame).ok().map(|frame| TimedEvent {
            frame,
            kind: self.kind,
            event_id: self.event_id,
        })
    }
}

/// A project-audio event. `frame`, `kind`, and canonical ID form a total,
/// deterministic ordering key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimedEvent {
    pub frame: u64,
    pub kind: EventKind,
    pub event_id: CanonicalEventId,
}

impl Ord for TimedEvent {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.frame, self.kind.phase(), &self.event_id, self.kind).cmp(&(
            other.frame,
            other.kind.phase(),
            &other.event_id,
            other.kind,
        ))
    }
}

impl PartialOrd for TimedEvent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Sorts in-place and does not allocate. It is safe to use for every render
/// block because the sort key is a total order, not input-order dependent.
pub fn sort_timed_events(events: &mut [TimedEvent]) {
    events.sort_unstable();
}

/// A pattern note after its rational fields have been parsed from the canonical
/// decimal-string IR representation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteEvent {
    pub id: CanonicalEventId,
    pub onset: BeatTime,
    pub duration: BeatTime,
    /// Canonical rational `norm` gate in the inclusive range zero through one.
    pub gate: BeatTime,
}

impl NoteEvent {
    pub fn new(
        id: CanonicalEventId,
        onset: BeatTime,
        duration: BeatTime,
        gate: BeatTime,
    ) -> ScheduleResult<Self> {
        if duration.is_negative() || gate.is_negative() || gate > BeatTime::ONE {
            return Err(INVALID_NOTE);
        }
        Ok(Self {
            id,
            onset,
            duration,
            gate,
        })
    }

    pub fn note_off_beat(&self) -> ScheduleResult<BeatTime> {
        self.onset
            .checked_add(self.duration.checked_mul(self.gate)?)
    }
}

/// Resolved NoteOn/NoteOff pair. A zero-gate note produces `None` from
/// `schedule_note`, so it cannot create an ambiguous same-frame pair or occupy
/// a voice slot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduledNote {
    pub note_on: ResolvedEvent,
    pub note_off: ResolvedEvent,
}

pub fn schedule_note(
    note: &NoteEvent,
    tempo_map: &TempoMap,
    sample_rate: u32,
) -> ScheduleResult<Option<ScheduledNote>> {
    if note.gate == BeatTime::ZERO {
        return Ok(None);
    }
    Ok(Some(ScheduledNote {
        note_on: ResolvedEvent {
            frame: tempo_map.frame_at(note.onset, sample_rate)?,
            kind: EventKind::NoteOn,
            event_id: note.id.clone(),
        },
        note_off: ResolvedEvent {
            frame: tempo_map.frame_at(note.note_off_beat()?, sample_rate)?,
            kind: EventKind::NoteOff,
            event_id: note.id.clone(),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{Tempo, TempoMap};

    fn event_id(value: &str) -> CanonicalEventId {
        CanonicalEventId::new(Arc::<str>::from(value)).unwrap()
    }

    #[test]
    fn event_sort_has_documented_phase_and_id_order() {
        let mut events = vec![
            TimedEvent {
                frame: 12,
                kind: EventKind::NoteOn,
                event_id: event_id("a"),
            },
            TimedEvent {
                frame: 12,
                kind: EventKind::ClipStart,
                event_id: event_id("z"),
            },
            TimedEvent {
                frame: 12,
                kind: EventKind::NoteOff,
                event_id: event_id("z"),
            },
            TimedEvent {
                frame: 12,
                kind: EventKind::Choke,
                event_id: event_id("a"),
            },
            TimedEvent {
                frame: 12,
                kind: EventKind::NoteOff,
                event_id: event_id("a"),
            },
            TimedEvent {
                frame: 11,
                kind: EventKind::NoteOn,
                event_id: event_id("z"),
            },
        ];
        sort_timed_events(&mut events);
        assert_eq!(
            events
                .iter()
                .map(|event| (event.frame, event.kind, event.event_id.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (11, EventKind::NoteOn, "z"),
                (12, EventKind::NoteOff, "a"),
                (12, EventKind::Choke, "a"),
                (12, EventKind::NoteOff, "z"),
                (12, EventKind::ClipStart, "z"),
                (12, EventKind::NoteOn, "a"),
            ]
        );
    }

    #[test]
    fn zero_gate_is_silent_and_nonzero_gate_has_exact_rational_offbeat() {
        let map = TempoMap::constant(Tempo::new(60, 1).unwrap());
        let silent = NoteEvent::new(
            event_id("silent"),
            BeatTime::ZERO,
            BeatTime::ONE,
            BeatTime::ZERO,
        )
        .unwrap();
        assert_eq!(schedule_note(&silent, &map, 48_000).unwrap(), None);

        let note = NoteEvent::new(
            event_id("audible"),
            BeatTime::new(1, 3).unwrap(),
            BeatTime::new(2, 3).unwrap(),
            BeatTime::new(1, 2).unwrap(),
        )
        .unwrap();
        assert_eq!(note.note_off_beat().unwrap(), BeatTime::new(2, 3).unwrap());
        let scheduled = schedule_note(&note, &map, 48_000).unwrap().unwrap();
        assert_eq!(scheduled.note_on.frame, 16_000);
        assert_eq!(scheduled.note_off.frame, 32_000);
        assert_eq!(scheduled.note_on.event_id, scheduled.note_off.event_id);
    }

    #[test]
    fn negative_events_are_retained_until_project_clipping() {
        let event = ResolvedEvent {
            frame: -1,
            kind: EventKind::NoteOn,
            event_id: event_id("preroll"),
        };
        assert!(event.clip_to_project().is_none());
    }
}
