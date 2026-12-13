//! Per-preparation immutable sample storage. Reservations precede decoding or
//! nested materialization, so shared PCM and coefficient memory has one owner.

use super::buffer::DecodedAudio;
use super::sample_rate::{PlaybackKernel, PlaybackRate};
use crate::error::{EngineError, Result};
use std::collections::BTreeMap;
use std::sync::Arc;

const MAX_PCM_BYTES: usize = 512 * 1024 * 1024;
const MAX_KERNEL_BYTES: usize = 64 * 1024 * 1024;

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

#[derive(Default)]
pub(crate) struct PlaybackCache {
    audio: BTreeMap<String, Arc<DecodedAudio>>,
    pending: BTreeMap<String, usize>,
    pcm_bytes: usize,
    kernels: BTreeMap<(PlaybackRate, bool), Arc<PlaybackKernel>>,
    kernel_bytes: usize,
}

/// One immutable-asset reservation owner shared by active/candidate preparation.
/// Mutex acquisition is preparation-only; audio processors retain direct Arcs.
#[derive(Clone, Default)]
pub(crate) struct SharedPlaybackCache {
    inner: Arc<std::sync::Mutex<PlaybackCache>>,
}
impl SharedPlaybackCache {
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
        let mut kernels = 0_usize;
        cache.kernels.retain(|(rate, sinc), kernel| {
            if Arc::strong_count(kernel) != 1 {
                return true;
            }
            kernels += if *sinc {
                rate.kernel_bytes_bound().expect("admitted kernel geometry")
            } else {
                0
            } + std::mem::size_of::<PlaybackKernel>();
            false
        });
        let remaining_pcm = cache.pcm_bytes.checked_sub(pcm).ok_or_else(|| {
            EngineError::new("INVALID_ASSET", "retired PCM exceeds its reservation")
        })?;
        let remaining_kernels = cache.kernel_bytes.checked_sub(kernels).ok_or_else(|| {
            EngineError::new("INVALID_ASSET", "retired kernels exceed their reservation")
        })?;
        cache.pcm_bytes = remaining_pcm;
        cache.kernel_bytes = remaining_kernels;
        Ok((pcm, kernels))
    }

    pub(crate) fn reserved_bytes(&self) -> (usize, usize) {
        let cache = self.inner.lock().expect("playback cache lock poisoned");
        (cache.pcm_bytes, cache.kernel_bytes)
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
        if let Some(kernel) = self.kernels.get(&(rate, sinc)) {
            return Ok(kernel.clone());
        }
        let bytes = if sinc { rate.kernel_bytes_bound()? } else { 0 }
            .checked_add(std::mem::size_of::<PlaybackKernel>())
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "sample kernel extent is too large")
            })?;
        let total = self
            .kernel_bytes
            .checked_add(bytes)
            .filter(|&bytes| bytes <= MAX_KERNEL_BYTES)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "prepared sample kernels exceed 64 MiB")
            })?;
        let kernel = Arc::new(PlaybackKernel::shared(rate, sinc, self.kernels.values())?);
        self.kernels.insert((rate, sinc), kernel.clone());
        self.kernel_bytes = total;
        Ok(kernel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let bytes = cache.kernel_bytes;
        assert!(Arc::ptr_eq(&first, &cache.kernel(rate, true).unwrap()));
        assert_eq!(cache.kernel_bytes, bytes);
        assert!(!Arc::ptr_eq(&first, &cache.kernel(rate, false).unwrap()));
    }

    #[test]
    fn nested_sources_and_tables_refuse_before_allocating_over_budget() {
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
        cache.kernel_bytes = MAX_KERNEL_BYTES;
        assert_eq!(
            cache
                .kernel(PlaybackRate::new(96000, 48000, 440.0, 440.0).unwrap(), true)
                .err()
                .unwrap()
                .code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(cache.kernels.len(), 0);
    }
}
