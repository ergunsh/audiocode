//! One process-wide bounded DSP pool, shared by active and candidate work.
//! Synchronous joins retain caller ownership and bound queued work to admitted
//! source/route jobs and their bounded FIR spans.
use crate::error::{EngineError, Result};
use rayon::prelude::*;
use std::sync::OnceLock;

static POOL: OnceLock<std::result::Result<rayon::ThreadPool, String>> = OnceLock::new();

pub(crate) fn count() -> usize {
    static COUNT: OnceLock<usize> = OnceLock::new();
    *COUNT.get_or_init(|| {
        std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(4)
    })
}

pub(crate) fn in_pool() -> bool {
    POOL.get()
        .and_then(|pool| pool.as_ref().ok())
        .is_some_and(|pool| pool.current_thread_index().is_some())
}

fn pool() -> Result<&'static rayon::ThreadPool> {
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(count())
            .stack_size(2 * 1024 * 1024)
            .thread_name(|index| format!("audio-dsp-{index}"))
            .build()
            .map_err(|error| error.to_string())
    })
    .as_ref()
    .map_err(|_| EngineError::new("RESOURCE_LIMIT", "cannot start bounded DSP workers"))
}

pub(crate) fn prepare() -> Result<()> {
    pool().map(|_| ())
}

pub(crate) fn install<R: Send>(operation: impl FnOnce() -> R + Send) -> Result<R> {
    let pool = pool()?;
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pool.install(operation)))
        .map_err(|_| EngineError::new("INTERNAL_ERROR", "DSP worker failed"))
}

pub(crate) fn for_each_ordered<T: Send>(
    items: Vec<T>,
    operation: impl Fn(T) -> Result<()> + Sync + Send,
) -> Result<()> {
    let enabled = super::audit::enabled();
    let results = install(|| {
        items
            .into_par_iter()
            .map(|item| super::audit::capture(enabled, || operation(item)))
            .collect::<Vec<_>>()
    })?;
    let mut failure = None;
    // Indexed collection retains input order; join and merge every job before
    // publishing the earliest authored failure or any output.
    for (result, counters) in results {
        if let Some(counters) = counters {
            super::audit::merge(counters);
        }
        if let Err(error) = result {
            if failure.is_none() {
                failure = Some(error);
            }
        }
    }
    failure.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ordered_failures_join_all_jobs_and_preserve_parent_audit() {
        super::super::audit::begin(true);
        super::super::audit::record_bus(1);
        let error = for_each_ordered((0..8).collect(), |index| {
            super::super::audit::record_bus(1);
            if index == 1 || index == 5 {
                return Err(EngineError::new("INVALID_CONTROL", index.to_string()));
            }
            Ok(())
        })
        .unwrap_err();
        assert_eq!(error.message, "1");
        assert_eq!(super::super::audit::finish().unwrap().bus_frames, 9);
        let failed = install::<()>(|| panic!("test worker unwind")).unwrap_err();
        assert_eq!(failed.code, "INTERNAL_ERROR");
    }

    #[test]
    fn nested_work_joins_and_never_exceeds_the_fixed_pool() {
        let peak = std::sync::atomic::AtomicUsize::new(0);
        install(|| {
            (0..64).into_par_iter().for_each(|_| {
                assert!(in_pool());
                peak.fetch_max(
                    rayon::current_num_threads(),
                    std::sync::atomic::Ordering::Relaxed,
                );
                (0..8).into_par_iter().for_each(|_| assert!(in_pool()));
            })
        })
        .unwrap();
        assert_eq!(peak.load(std::sync::atomic::Ordering::Relaxed), count());
        assert!(count() <= 4);
    }
}
