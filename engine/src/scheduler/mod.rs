//! Deterministic, allocation-free-at-render-time scheduling primitives.
//!
//! This module deliberately has no dependency on the serialized IR.  The IR
//! compiler can lower into these types once it has validated its own schema,
//! while the renderer can use the resulting events and voice allocator without
//! allocating for each audio block.

mod event;
pub(crate) mod interval;
mod time;
mod voice;

pub(crate) use event::{
    CanonicalEventId, EventKind, NoteEvent, ScheduledNote, TimedEvent, schedule_note,
    sort_timed_events,
};
pub(crate) use time::{
    BeatTime, MeterMap, MeterPoint, ScheduleError, ScheduleResult, Tempo, TempoMap, TempoPoint,
};
pub(crate) use voice::{
    AllocationOutcome, ChokeGroupId, VoiceAllocator, VoiceStart, VoiceStealingPolicy,
};
