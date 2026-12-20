//! Per-preparation immutable sample storage. Reservations precede decoding or
//! nested materialization, so shared PCM and coefficient memory has one owner.

use super::buffer::DecodedAudio;
use super::sample_rate::{KernelCache, PlaybackKernel, PlaybackRate};
use crate::error::{EngineError, Result};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_PCM_BYTES: usize = 512 * 1024 * 1024;

pub(crate) struct PcmReservation {
    key: String,
    bytes: usize,
    owner: Option<std::sync::Weak<std::sync::Mutex<PlaybackCache>>>,
}

impl Drop for PcmReservation {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.take().and_then(|owner| owner.upgrade()) {
            let mut cache = owner.lock().expect("playback cache lock poisoned");
            if cache.pending.remove(&self.key) == Some(self.bytes) {
                cache.pcm_bytes -= self.bytes;
            }
        }
    }
}

/// Only the preparation worker changes this bound. A new candidate starts
/// after the previous owner retires, and shares the current asset inventory.
#[derive(Clone, Copy)]
struct LiveLimit {
    limit: usize,
    active: usize,
    preparing: usize,
}

/// Snapshot for the single preparation worker before it decodes the IR.
/// The asset inventory is stable during parsing. Check tokens locally rather
/// than taking the cache lock for every JSON value.
#[derive(Clone, Copy)]
pub(crate) struct InputBudget {
    live: LiveLimit,
    pcm: usize,
    kernels: usize,
}

impl InputBudget {
    pub(crate) fn available(self) -> usize {
        self.live.limit - self.live.active - self.pcm - self.kernels
    }

    pub(crate) fn check(self, bytes: usize) -> Result<()> {
        LiveLimit {
            preparing: bytes,
            ..self.live
        }
        .check(self.pcm, self.kernels)
    }
}

impl LiveLimit {
    fn check(&self, pcm: usize, kernels: usize) -> Result<()> {
        let total = self
            .active
            .saturating_add(self.preparing)
            .saturating_add(pcm)
            .saturating_add(kernels);
        if total <= self.limit {
            return Ok(());
        }
        Err(EngineError {
            code: "RESOURCE_LIMIT",
            message: "Interactive playback exceeds the session memory budget".into(),
            details: Some(serde_json::json!({
                "reason": "session-state-limit", "requestedBytes": total, "limitBytes": self.limit,
                "activeBytes": self.active, "preparingBytes": self.preparing,
                "preparedPcmBytes": pcm, "preparedKernelBytes": kernels
            })),
        })
    }
}

#[derive(Default)]
pub(crate) struct PlaybackCache {
    audio: BTreeMap<String, Arc<DecodedAudio>>,
    pending: BTreeMap<String, usize>,
    pcm_bytes: usize,
    kernels: KernelCache,
    live: Option<LiveLimit>,
}

/// One immutable-asset reservation owner shared by active/candidate preparation.
/// Mutex acquisition is preparation-only; audio processors retain direct Arcs.
#[derive(Clone, Default)]
pub(crate) struct SharedPlaybackCache {
    inner: Arc<std::sync::Mutex<PlaybackCache>>,
}
impl SharedPlaybackCache {
    pub(crate) fn begin_session(&self, limit: usize, active: usize) -> Result<InputBudget> {
        let mut cache = self.inner.lock().expect("playback cache lock poisoned");
        let live = LiveLimit {
            limit,
            active,
            preparing: 0,
        };
        live.check(cache.pcm_bytes, cache.kernels.bytes())?;
        cache.live = Some(live);
        Ok(InputBudget {
            live,
            pcm: cache.pcm_bytes,
            kernels: cache.kernels.bytes(),
        })
    }

    pub(crate) fn admit_private_bytes(&self, bytes: usize) -> Result<()> {
        let mut cache = self.inner.lock().expect("playback cache lock poisoned");
        let mut live = cache.live.ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "missing Interactive playback budget")
        })?;
        live.preparing = bytes;
        live.check(cache.pcm_bytes, cache.kernels.bytes())?;
        cache.live = Some(live);
        Ok(())
    }

    pub(crate) fn audio(&self, key: &str) -> Option<Arc<DecodedAudio>> {
        self.inner
            .lock()
            .expect("playback cache lock poisoned")
            .audio(key)
    }
    pub(crate) fn reserve_audio(
        &mut self,
        key: String,
        frames: usize,
        channels: usize,
    ) -> Result<PcmReservation> {
        let mut token = self
            .inner
            .lock()
            .expect("playback cache lock poisoned")
            .reserve_audio(key, frames, channels)?;
        token.owner = Some(Arc::downgrade(&self.inner));
        Ok(token)
    }
    pub(crate) fn cancel_audio(&mut self, mut reservation: PcmReservation) {
        reservation.owner = None;
        self.inner
            .lock()
            .expect("playback cache lock poisoned")
            .cancel_audio(reservation);
    }
    pub(crate) fn finish_audio(
        &mut self,
        mut reservation: PcmReservation,
        audio: DecodedAudio,
    ) -> Result<Arc<DecodedAudio>> {
        reservation.owner = None;
        self.inner
            .lock()
            .expect("playback cache lock poisoned")
            .finish_audio(reservation, audio)
    }
    pub(crate) fn kernel(&mut self, rate: PlaybackRate, sinc: bool) -> Result<Arc<PlaybackKernel>> {
        self.inner
            .lock()
            .expect("playback cache lock poisoned")
            .kernel(rate, sinc)
    }
    /// Reclaim preparation-only objects after failed/superseded candidates or
    /// retirement. Live processors hold direct Arcs and are never evicted.
    pub(crate) fn retire_unreferenced(&self) -> Result<(usize, usize)> {
        let mut cache = self.inner.lock().expect("playback cache lock poisoned");
        // Decide removal and count that exact removal together. A live Arc
        // may be dropped concurrently; two independent strong-count passes
        // could otherwise remove an object without releasing its charge.
        let mut pcm = 0_usize;
        cache.audio.retain(|_, audio| {
            if Arc::strong_count(audio) != 1 {
                return true;
            }
            pcm += audio.frames() * audio.channels * 4; // admitted <=512 MiB
            false
        });
        let kernels = cache.kernels.retire_unreferenced()?;
        cache.pcm_bytes = cache.pcm_bytes.checked_sub(pcm).ok_or_else(|| {
            EngineError::new("INVALID_ASSET", "retired PCM exceeds its reservation")
        })?;
        Ok((pcm, kernels))
    }

    pub(crate) fn reserved_bytes(&self) -> (usize, usize) {
        let cache = self.inner.lock().expect("playback cache lock poisoned");
        (cache.pcm_bytes, cache.kernels.bytes())
    }
}

impl PlaybackCache {
    pub(crate) fn audio(&self, key: &str) -> Option<Arc<DecodedAudio>> {
        self.audio.get(key).cloned()
    }

    /// Counts the source's trusted upper bound while its decoder or nested
    /// materialization runs. The token does not borrow the cache, allowing a
    /// nested source to reserve its own distinct PCM before either is loaded.
    pub(crate) fn reserve_audio(
        &mut self,
        key: String,
        frames: usize,
        channels: usize,
    ) -> Result<PcmReservation> {
        if self.pending.contains_key(&key) {
            return Err(EngineError::new(
                "INVALID_ROUTE_CYCLE",
                "sample preparation repeats an unresolved source",
            ));
        }
        if self.audio.contains_key(&key) || key.is_empty() || !(1..=2).contains(&channels) {
            return Err(EngineError::new(
                "INVALID_ASSET",
                "sample reservation requires a new identity and mono/stereo extent",
            ));
        }
        let bytes = frames
            .checked_mul(channels)
            .and_then(|value| value.checked_mul(4))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "prepared sample extent is too large")
            })?;
        let total = self
            .pcm_bytes
            .checked_add(bytes)
            .filter(|&bytes| bytes <= MAX_PCM_BYTES)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "prepared samples exceed 512 MiB"))?;
        if let Some(live) = self.live {
            live.check(total, self.kernels.bytes())?;
        }
        self.pending.insert(key.clone(), bytes);
        self.pcm_bytes = total;
        Ok(PcmReservation {
            key,
            bytes,
            owner: None,
        })
    }

    pub(crate) fn cancel_audio(&mut self, reservation: PcmReservation) {
        if self.pending.remove(&reservation.key) == Some(reservation.bytes) {
            self.pcm_bytes -= reservation.bytes;
        }
    }

    pub(crate) fn finish_audio(
        &mut self,
        reservation: PcmReservation,
        audio: DecodedAudio,
    ) -> Result<Arc<DecodedAudio>> {
        if self.pending.remove(&reservation.key) != Some(reservation.bytes) {
            return Err(EngineError::new(
                "INVALID_ASSET",
                "sample reservation is no longer active",
            ));
        }
        self.pcm_bytes -= reservation.bytes;
        let bytes = audio
            .frames()
            .checked_mul(audio.channels)
            .and_then(|value| value.checked_mul(4))
            .filter(|&bytes| bytes <= reservation.bytes)
            .ok_or_else(|| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "prepared sample exceeds its admitted extent",
                )
            })?;
        if audio.sample_rate == 0
            || !(1..=2).contains(&audio.channels)
            || audio.data.len() != audio.channels
            || audio.data.iter().any(|channel| {
                channel.len() != audio.frames() || channel.iter().any(|sample| !sample.is_finite())
            })
        {
            return Err(EngineError::new(
                "INVALID_ASSET",
                "prepared sample must contain aligned finite mono/stereo PCM",
            ));
        }
        self.pcm_bytes += bytes;
        let audio = Arc::new(audio);
        self.audio.insert(reservation.key.clone(), audio.clone());
        Ok(audio)
    }

    pub(crate) fn kernel(&mut self, rate: PlaybackRate, sinc: bool) -> Result<Arc<PlaybackKernel>> {
        self.kernels.get_checked(rate, sinc, |total| {
            if let Some(live) = self.live {
                live.check(self.pcm_bytes, total)?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_budget_counts_shared_assets_once_and_releases_retired_owners() {
        let mut assets = SharedPlaybackCache::default();
        assets.begin_session(12_000, 0).unwrap();
        assets.admit_private_bytes(4_000).unwrap();
        let token = assets.reserve_audio("shared".into(), 500, 2).unwrap();
        let retained = assets.finish_audio(token, audio(500)).unwrap();
        // Both plans have 4,000 private bytes, sharing one stereo buffer.
        assets.begin_session(12_000, 4_000).unwrap();
        assets.admit_private_bytes(4_000).unwrap();
        assert!(Arc::ptr_eq(&retained, &assets.audio("shared").unwrap()));
        let failure = assets.admit_private_bytes(4_001).unwrap_err();
        let details = failure.details.unwrap();
        assert_eq!(details["reason"], "session-state-limit");
        assert_eq!(details["requestedBytes"], 12_001);
        assert_eq!(details["limitBytes"], 12_000);
        assert!(assets.reserve_audio("extra".into(), 1, 2).is_err());
        assert_eq!(assets.reserved_bytes(), (4_000, 0));
        drop(retained);
        assert_eq!(assets.retire_unreferenced().unwrap(), (4_000, 0));
        assets.begin_session(12_000, 4_000).unwrap();
        assets.admit_private_bytes(8_000).unwrap();
    }

    fn audio(frames: usize) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate: 48000,
            data: vec![vec![0.25; frames], vec![-0.125; frames]],
        }
    }

    #[test]
    fn prepared_asset_owners_share_pcm_and_enforce_one_combined_reservation() {
        let mut active = SharedPlaybackCache::default();
        let token = active.reserve_audio("first".into(), 3, 2).unwrap();
        let audio = active.finish_audio(token, audio(3)).unwrap();
        let mut candidate = active.clone();
        assert!(Arc::ptr_eq(&audio, &candidate.audio("first").unwrap()));
        let pending = candidate
            .reserve_audio("pending".into(), (MAX_PCM_BYTES - 24) / 8, 2)
            .unwrap();
        assert_eq!(active.reserved_bytes().0, MAX_PCM_BYTES);
        assert_eq!(
            active
                .reserve_audio("overflow".into(), 1, 2)
                .err()
                .unwrap()
                .code,
            "RESOURCE_LIMIT"
        );
        candidate.cancel_audio(pending);
        assert_eq!(active.reserved_bytes().0, 24);
        let rate = PlaybackRate::new(48000, 48000, 440.0, 440.0).unwrap();
        let kernel = active.kernel(rate, true).unwrap();
        assert!(Arc::ptr_eq(&kernel, &candidate.kernel(rate, true).unwrap()));
        assert_eq!(active.reserved_bytes(), candidate.reserved_bytes());
        drop(candidate);
        assert!(Arc::ptr_eq(&audio, &active.audio("first").unwrap()));
    }

    #[test]
    fn abandoned_candidate_reservations_release_the_combined_pcm_charge() {
        let mut cache = SharedPlaybackCache::default();
        let outer = cache.reserve_audio("outer".into(), 1024, 2).unwrap();
        let inner = cache.reserve_audio("inner".into(), 16, 2).unwrap();
        assert_eq!(cache.reserved_bytes().0, 1040 * 8);
        drop(inner);
        assert_eq!(cache.reserved_bytes().0, 1024 * 8);
        drop(outer);
        assert_eq!(cache.reserved_bytes().0, 0);
        let next = cache.reserve_audio("outer".into(), 1, 2).unwrap();
        let live = cache.finish_audio(next, audio(1)).unwrap();
        assert_eq!(cache.reserved_bytes().0, 8);
        assert_eq!(live.frames(), 1);
    }

    #[test]
    fn candidate_retirement_preserves_live_assets_and_releases_unused_reservations() {
        let mut cache = SharedPlaybackCache::default();
        let token = cache.reserve_audio("active".into(), 3, 2).unwrap();
        let active = cache.finish_audio(token, audio(3)).unwrap();
        let active_kernel = cache
            .kernel(PlaybackRate::new(48000, 48000, 440.0, 440.0).unwrap(), true)
            .unwrap();
        let baseline = cache.reserved_bytes();
        for iteration in 0..100 {
            let mut candidate = cache.clone();
            let token = candidate
                .reserve_audio(format!("candidate-{iteration}"), 7, 2)
                .unwrap();
            let temporary = candidate.finish_audio(token, audio(7)).unwrap();
            let kernel = candidate
                .kernel(PlaybackRate::new(96000, 48000, 440.0, 440.0).unwrap(), true)
                .unwrap();
            assert_eq!(candidate.retire_unreferenced().unwrap(), (0, 0));
            drop(temporary);
            drop(kernel);
            let retired = candidate.retire_unreferenced().unwrap();
            assert_eq!(retired.0, 56);
            assert!(retired.1 > 0);
            assert_eq!(candidate.reserved_bytes(), baseline);
            assert!(Arc::ptr_eq(&active, &candidate.audio("active").unwrap()));
        }
        drop(active);
        drop(active_kernel);
        cache.retire_unreferenced().unwrap();
        assert_eq!(cache.reserved_bytes(), (0, 0));
    }

    #[test]
    fn shared_pcm_kernels_and_trimmed_reservations_have_one_allocation_owner() {
        let mut cache = PlaybackCache::default();
        let outer = cache.reserve_audio("outer".into(), 128, 2).unwrap();
        let inner = cache.reserve_audio("inner".into(), 512, 2).unwrap();
        assert_eq!(cache.pcm_bytes, 640 * 8);
        let shared = cache.finish_audio(inner, audio(3)).unwrap();
        assert_eq!(cache.pcm_bytes, (128 + 3) * 8);
        assert!(Arc::ptr_eq(&shared, &cache.audio("inner").unwrap()));
        cache.cancel_audio(outer);
        assert_eq!(cache.pcm_bytes, 3 * 8);
        let rate = PlaybackRate::new(96000, 48000, 440.0, 440.0).unwrap();
        let first = cache.kernel(rate, true).unwrap();
        let bytes = cache.kernels.bytes();
        assert!(Arc::ptr_eq(&first, &cache.kernel(rate, true).unwrap()));
        assert_eq!(cache.kernels.bytes(), bytes);
        assert!(!Arc::ptr_eq(&first, &cache.kernel(rate, false).unwrap()));
    }

    #[test]
    fn nested_sources_refuse_before_allocating_over_budget() {
        let mut cache = PlaybackCache::default();
        let large = cache
            .reserve_audio("large".into(), MAX_PCM_BYTES / 8, 2)
            .unwrap();
        assert_eq!(
            cache
                .reserve_audio("other".into(), 1, 1)
                .err()
                .unwrap()
                .code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(
            cache
                .reserve_audio("large".into(), 1, 1)
                .err()
                .unwrap()
                .code,
            "INVALID_ROUTE_CYCLE"
        );
        assert_eq!(cache.audio.len(), 0);
        cache.cancel_audio(large);
        assert_eq!(cache.pcm_bytes, 0);
        let small = cache.reserve_audio("small".into(), 1, 2).unwrap();
        assert_eq!(
            cache.finish_audio(small, audio(2)).err().unwrap().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(cache.pcm_bytes, 0);
    }
}
