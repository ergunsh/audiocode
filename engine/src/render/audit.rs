//! Opt-in execution diagnostics for the development-loop benchmark.
//!
//! The audit is deliberately process-local and absent unless
//! `AUDIOCODE_EXECUTION_AUDIT=1` is set. It is serialized only on the mutable
//! command response: none of these observations enter canonical IR, render
//! identity, cache objects, or immutable manifests.

use serde::Serialize;
use std::cell::RefCell;
use std::collections::BTreeMap;

pub(crate) const VERSION: &str = "execution-audit-v1";

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkCounters {
    pub graph_frames: u64,
    pub graph_node_frames: u64,
    pub timeline_frames: u64,
    pub voice_slot_frames: u64,
    pub active_voice_frames: u64,
    /// Sampled after every ordered event boundary, before processing a block.
    /// Ghost detectors execute as a separate group: their peaks are not added
    /// and mislabeled as a simultaneous whole-session population.
    pub peak_playable_voices: usize,
    pub peak_ghost_voices: usize,
    pub bus_frames: u64,
    pub effect_frames: BTreeMap<String, u64>,
    /// Nested wall-clock scopes; totals must not be added to their children.
    pub scope_ms: BTreeMap<&'static str, f64>,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StageTimings {
    pub command_setup_ms: f64,
    pub planning_and_cache_ms: f64,
    pub dsp_ms: f64,
    /// CPU across all threads during DSP. Overlaps dsp_ms and may exceed it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dsp_cpu_ms: Option<f64>,
    pub measurement_and_encoding_ms: f64,
    pub publication_ms: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecutionAudit {
    pub version: &'static str,
    pub source_duration_frames: usize,
    pub requested_start_frame: u64,
    pub requested_end_frame: u64,
    pub emitted_end_frame: usize,
    pub processing_start_frame: Option<usize>,
    pub processing_end_frame: Option<usize>,
    pub target_latency_frames: usize,
    pub tail_frames: usize,
    pub discarded_prefix_frames: usize,
    pub finalization_scope: &'static str,
    pub work: WorkCounters,
    pub stages: StageTimings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_rss_bytes: Option<u64>,
    /// Cumulative process CPU at publication, including any earlier requests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_cpu_ms: Option<f64>,
}

thread_local! {
    static ACTIVE: RefCell<Option<WorkCounters>> = const { RefCell::new(None) };
}

pub(crate) fn begin_from_environment() -> bool {
    let enabled = std::env::var_os("AUDIOCODE_EXECUTION_AUDIT").is_some_and(|value| value != "0");
    begin(enabled);
    enabled
}

pub(crate) fn begin(enabled: bool) {
    ACTIVE.with(|active| {
        *active.borrow_mut() = enabled.then(WorkCounters::default);
    });
}

fn update(mut operation: impl FnMut(&mut WorkCounters)) {
    ACTIVE.with(|active| {
        if let Some(counters) = active.borrow_mut().as_mut() {
            operation(counters);
        }
    });
}

pub(crate) fn enabled() -> bool {
    ACTIVE.with(|active| active.borrow().is_some())
}

pub(crate) fn record_graph(frames: usize, nodes: usize) {
    update(|work| {
        work.graph_frames = work.graph_frames.saturating_add(frames as u64);
        work.graph_node_frames = work
            .graph_node_frames
            .saturating_add((frames as u64).saturating_mul(nodes as u64));
    });
}

pub(crate) fn record_timeline(frames: usize) {
    update(|work| work.timeline_frames = work.timeline_frames.saturating_add(frames as u64));
}

pub(crate) fn record_voice_block(slot_frames: usize, active_frames: usize) {
    update(|work| {
        work.voice_slot_frames = work.voice_slot_frames.saturating_add(slot_frames as u64);
        work.active_voice_frames = work
            .active_voice_frames
            .saturating_add(active_frames as u64);
    });
}

pub(crate) fn record_voice_population(active: usize, ghost: bool) {
    update(|work| {
        let peak = if ghost {
            &mut work.peak_ghost_voices
        } else {
            &mut work.peak_playable_voices
        };
        *peak = (*peak).max(active);
    });
}

pub(crate) fn record_bus(frames: usize) {
    update(|work| work.bus_frames = work.bus_frames.saturating_add(frames as u64));
}

pub(crate) fn record_effect(kind: &str, frames: usize) {
    update(|work| {
        let value = work.effect_frames.entry(kind.to_owned()).or_default();
        *value = value.saturating_add(frames as u64);
    });
}

pub(crate) struct ScopeTimer {
    name: &'static str,
    start: Option<std::time::Instant>,
}
impl ScopeTimer {
    pub(crate) fn new(name: &'static str) -> Self {
        Self {
            name,
            start: enabled().then(std::time::Instant::now),
        }
    }
}
impl Drop for ScopeTimer {
    fn drop(&mut self) {
        if let Some(start) = self.start {
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            update(|work| *work.scope_ms.entry(self.name).or_default() += elapsed);
        }
    }
}

/// Isolate a borrowed job's counters and restore a parent context even when a
/// nested pool job steals this thread or unwinds.
pub(crate) fn capture<T>(
    enabled: bool,
    operation: impl FnOnce() -> T,
) -> (T, Option<WorkCounters>) {
    struct Restore(Option<WorkCounters>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE.with(|active| *active.borrow_mut() = self.0.take());
        }
    }
    let saved = ACTIVE.with(|active| active.replace(enabled.then(WorkCounters::default)));
    let restore = Restore(saved);
    let result = operation();
    let counters = finish();
    drop(restore);
    (result, counters)
}

pub(crate) fn merge(child: WorkCounters) {
    update(|work| {
        work.graph_frames += child.graph_frames;
        work.graph_node_frames += child.graph_node_frames;
        work.timeline_frames += child.timeline_frames;
        work.voice_slot_frames += child.voice_slot_frames;
        work.active_voice_frames += child.active_voice_frames;
        work.peak_playable_voices = work.peak_playable_voices.max(child.peak_playable_voices);
        work.peak_ghost_voices = work.peak_ghost_voices.max(child.peak_ghost_voices);
        work.bus_frames += child.bus_frames;
        for (kind, frames) in &child.effect_frames {
            *work.effect_frames.entry(kind.clone()).or_default() += frames;
        }
        for (name, milliseconds) in &child.scope_ms {
            *work.scope_ms.entry(name).or_default() += milliseconds;
        }
    });
}

pub(crate) fn finish() -> Option<WorkCounters> {
    ACTIVE.with(|active| active.borrow_mut().take())
}

#[cfg(unix)]
fn usage() -> Option<libc::rusage> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
    // SAFETY: getrusage initializes the supplied rusage on success.
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: the successful call above initialized the value.
    Some(unsafe { usage.assume_init() })
}

pub(crate) fn process_cpu_ms() -> Option<f64> {
    #[cfg(unix)]
    {
        let u = usage()?;
        let millis = |t: libc::timeval| t.tv_sec as f64 * 1000.0 + t.tv_usec as f64 / 1000.0;
        Some(millis(u.ru_utime) + millis(u.ru_stime))
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(target_os = "linux")]
fn high_water_bytes(status: &str) -> Option<u64> {
    let line = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))?;
    line.trim()
        .strip_suffix(" kB")?
        .trim()
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

pub(crate) fn peak_rss_bytes() -> Option<u64> {
    // Linux ru_maxrss may retain the launcher's pre-exec high-water mark.
    // VmHWM describes just the current executable's address space.
    #[cfg(target_os = "linux")]
    if let Some(bytes) = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| high_water_bytes(&status))
    {
        return Some(bytes);
    }
    #[cfg(unix)]
    {
        let maximum = u64::try_from(usage()?.ru_maxrss).ok()?;
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        return Some(maximum);
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        return maximum.checked_mul(1024);
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_peak_uses_kib_and_rejects_missing_or_invalid_fields() {
        assert_eq!(
            high_water_bytes("VmRSS: 4 kB\nVmHWM:\t  12 kB\n"),
            Some(12288)
        );
        assert_eq!(high_water_bytes("VmRSS: 4 kB"), None);
        assert_eq!(high_water_bytes("VmHWM: 12 MB"), None);
        assert_eq!(high_water_bytes("VmHWM: 18446744073709551615 kB"), None);
    }

    #[cfg(unix)]
    #[test]
    fn process_cpu_is_nonnegative_and_monotonic() {
        let start = process_cpu_ms().unwrap();
        assert!(start >= 0.0 && process_cpu_ms().unwrap() >= start);
    }

    #[test]
    fn nested_job_counters_restore_parent_context_even_on_unwind() {
        begin(true);
        record_bus(1);
        let (_, child) = capture(true, || {
            record_bus(2);
            let (_, silent) = capture(false, || record_bus(99));
            assert!(silent.is_none());
        });
        merge(child.unwrap());
        let failed = std::panic::catch_unwind(|| capture(true, || panic!("test unwind")));
        assert!(failed.is_err());
        assert_eq!(finish().unwrap().bus_frames, 3);
    }

    #[test]
    fn counters_are_opt_in_sorted_and_reset_per_render() {
        begin(false);
        record_effect("z", 9);
        assert!(finish().is_none());

        begin(true);
        record_graph(10, 3);
        record_timeline(11);
        record_voice_block(20, 7);
        record_voice_population(5, false);
        record_voice_population(3, false);
        record_voice_population(2, true);
        record_bus(12);
        record_effect("z", 9);
        record_effect("a", 4);
        record_effect("z", 1);
        let counters = finish().expect("audit was enabled");
        assert_eq!(counters.graph_frames, 10);
        assert_eq!(counters.graph_node_frames, 30);
        assert_eq!(counters.timeline_frames, 11);
        assert_eq!(counters.voice_slot_frames, 20);
        assert_eq!(counters.active_voice_frames, 7);
        assert_eq!(counters.peak_playable_voices, 5);
        assert_eq!(counters.peak_ghost_voices, 2);
        assert_eq!(counters.bus_frames, 12);
        assert_eq!(
            counters.effect_frames.keys().collect::<Vec<_>>(),
            ["a", "z"]
        );
        assert_eq!(counters.effect_frames["z"], 10);
    }
}
