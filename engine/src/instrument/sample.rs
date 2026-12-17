//! Native sample voices driven by the ordinary instrument allocator and event
//! scheduler. Prepared immutable sources and rate kernels are shared by voices.

use super::voice::NoteBinding;
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE, DecodedAudio};
use crate::audio::sample_rate::PlaybackKernel;
use crate::audio::sample_region::SampleRegion;
use crate::dsp::control::Adsr;
use crate::error::{EngineError, Result};
use crate::render::audit;
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::Value;
use std::collections::BTreeMap;
#[cfg(test)]
use std::collections::BTreeSet;
use std::sync::Arc;

#[cfg(test)]
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}

pub(crate) struct PreparedSampleEvent {
    pub(crate) binding: NoteBinding,
    pub(crate) start_frame: usize,
    pub(crate) source_index: usize,
    pub(crate) source_identity: Arc<str>,
    audio: Arc<DecodedAudio>,
    kernel: Arc<PlaybackKernel>,
    region: SampleRegion,
    note_off_frame: Option<usize>,
    frames: usize,
}

impl PreparedSampleEvent {
    pub(crate) fn new(
        binding: NoteBinding,
        start_frame: usize,
        source_index: usize,
        source_identity: Arc<str>,
        audio: Arc<DecodedAudio>,
        kernel: Arc<PlaybackKernel>,
    ) -> Result<Self> {
        binding.validate()?;
        if binding.note_id.is_empty()
            || source_identity.is_empty()
            || audio.sample_rate == 0
            || !(1..=2).contains(&audio.channels)
            || audio.data.len() != audio.channels
            || audio
                .data
                .iter()
                .any(|channel| channel.len() != audio.frames())
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample event needs aligned mono/stereo PCM and stable identities",
            ));
        }
        let frames = kernel.admit(audio.frames())?;
        Ok(Self {
            binding,
            start_frame,
            source_index,
            source_identity,
            region: SampleRegion::new(audio.frames(), None, None, 0)?,
            note_off_frame: None,
            audio,
            kernel,
            frames,
        })
    }

    pub(crate) fn with_source(
        mut self,
        region: SampleRegion,
        note_off_frame: usize,
    ) -> Result<Self> {
        if note_off_frame < self.start_frame {
            return Err(EngineError::new(
                "INVALID_IR",
                "sample note-off precedes its onset",
            ));
        }
        self.frames = self.kernel.admit(region.frames())?;
        self.region = region;
        self.note_off_frame = Some(note_off_frame);
        Ok(self)
    }

    fn amplitude(
        &self,
        envelope: Option<&Adsr>,
        rate: u32,
        frame: usize,
        release_frame: Option<usize>,
    ) -> f32 {
        envelope.map_or(1.0, |envelope| {
            envelope.value_at(
                rate,
                frame as u64,
                self.start_frame as u64,
                release_frame.map(|frame| frame as u64),
            ) as f32
        })
    }

    fn sample(&self, age: usize, envelope: f32) -> [f32; 2] {
        let gain = envelope * self.binding.velocity;
        let left = self
            .kernel
            .sample_region(&self.audio.data[0], age, &self.region)
            * gain;
        let right = if self.audio.channels == 1 {
            left
        } else {
            self.kernel
                .sample_region(&self.audio.data[1], age, &self.region)
                * gain
        };
        [left, right]
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choke {
    frame: usize,
    frames: usize,
    start_gain_bits: u32,
}

impl Choke {
    fn gain(&self, rendered_until: usize) -> f32 {
        f32::from_bits(self.start_gain_bits)
            * (1.0 - rendered_until.saturating_sub(self.frame) as f32 / self.frames as f32).max(0.0)
    }
}

#[derive(Clone)]
struct SampleVoice {
    event: usize,
    age: usize,
    choke: Option<Choke>,
    release_frame: Option<usize>,
    detector: f32,
}

#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceCheckpoint {
    note_id: String,
    source_index: usize,
    source_identity: String,
    start_frame: usize,
    age: usize,
    choke: Option<Choke>,
    release_frame: Option<usize>,
    detector_bits: u32,
}

#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SampleCheckpoint {
    version: String,
    identity: String,
    sample_rate: u32,
    frame: usize,
    source_end: Option<usize>,
    cut_frame: Option<usize>,
    gated: bool,
    voices: Vec<Option<VoiceCheckpoint>>,
    alignment: String,
}

#[derive(Clone)]
pub(crate) struct PreparedSampleLifetime {
    pub(crate) binding: NoteBinding,
    pub(crate) start: u64,
    natural_end: u64,
    gated: bool,
    release_frames: usize,
    release_frame: Option<usize>,
    sample_rate: u32,
    choke: Option<Choke>,
}

impl PreparedSampleLifetime {
    pub(crate) fn end(&self) -> u64 {
        let mut end = self.natural_end;
        if let Some(off) = self.release_frame {
            end = end.min((off as u64).saturating_add(self.release_frames as u64));
        }
        if let Some(choke) = &self.choke {
            let (mut low, mut high) = (
                choke.frame as u64,
                end.min((choke.frame as u64).saturating_add(choke.frames as u64)),
            );
            while low < high {
                let middle = low + (high - low) / 2;
                if choke.gain(middle as usize) == 0.0 {
                    high = middle;
                } else {
                    low = middle + 1;
                }
            }
            end = end.min(low);
        }
        end
    }
    pub(crate) fn is_released(&self) -> bool {
        self.release_frame.is_some() || self.choke.is_some()
    }
    pub(crate) fn note_off(&mut self, frame: u64) {
        if self.gated && frame > self.start && frame < self.end() {
            self.release_frame = Some(frame as usize);
        }
    }
    pub(crate) fn choke(&mut self, frame: u64) {
        if frame > self.start && frame < self.end() {
            let gain = self
                .choke
                .as_ref()
                .map_or(1.0, |choke| choke.gain(frame as usize));
            self.choke = Some(Choke {
                frame: frame as usize,
                frames: (0.003_f32 * self.sample_rate as f32).ceil() as usize,
                start_gain_bits: gain.to_bits(),
            });
        }
    }
}

pub(crate) struct SampleProgram {
    identity: String,
    sample_rate: u32,
    gated: bool,
    amp_envelope: Option<Arc<Adsr>>,
    release_frames: usize,
    events: Vec<PreparedSampleEvent>,
    lookup: BTreeMap<Arc<str>, usize>,
    voices: Vec<Option<SampleVoice>>,
    cursor: usize,
    source_end: Option<usize>,
    cut_frame: Option<usize>,
    alignment: Vec<[f32; 2]>,
}

impl SampleProgram {
    pub(crate) fn validate_migration(
        &self,
        candidate: &Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) -> Result<()> {
        if self.identity != candidate.identity
            || self.sample_rate != candidate.sample_rate
            || self.gated != candidate.gated
            || self.release_frames != candidate.release_frames
            || self.source_end != candidate.source_end
            || self.cut_frame != candidate.cut_frame
            || self.alignment.len() != candidate.alignment.len()
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "sample migration geometry differs",
            ));
        }
        for (old, new, next_id) in moves {
            let (old, new) = (*old, *new);
            let voice = self
                .voices
                .get(old)
                .and_then(Option::as_ref)
                .ok_or_else(|| {
                    EngineError::new("INVALID_REVISION", "sample migration voice is absent")
                })?;
            let event = &self.events[voice.event];
            let next = candidate
                .lookup
                .get(next_id.as_ref())
                .map(|&index| &candidate.events[index])
                .ok_or_else(|| {
                    EngineError::new("INVALID_REVISION", "sample migration event is absent")
                })?;
            if new >= candidate.voices.len()
                || candidate.voices[new].is_some()
                || event.binding.frequency_hz != next.binding.frequency_hz
                || event.binding.velocity != next.binding.velocity
                || event.binding.gate != next.binding.gate
                || event.binding.parameters != next.binding.parameters
                || event.start_frame != next.start_frame
                || event.source_index != next.source_index
                || event.source_identity != next.source_identity
                || event.region != next.region
                || event.note_off_frame != next.note_off_frame
                || event.frames != next.frames
                || !Arc::ptr_eq(&event.audio, &next.audio)
                || !Arc::ptr_eq(&event.kernel, &next.kernel)
            {
                return Err(EngineError::new(
                    "INVALID_REVISION",
                    "sample migration binding differs",
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn migrate_into(
        &mut self,
        candidate: &mut Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) {
        for (old, new, next_id) in moves {
            let (old, new) = (*old, *new);
            let mut voice = self.voices[old].take().expect("validated sample voice");
            voice.event = candidate.lookup[next_id.as_ref()];
            candidate.voices[new] = Some(voice);
        }
        std::mem::swap(&mut self.alignment, &mut candidate.alignment);
        candidate.cursor = self.cursor;
    }

    pub(crate) fn initialize(&mut self, frame: usize) {
        self.voices.fill(None);
        self.alignment.fill([0.0; 2]);
        self.cursor = frame;
        // Prepared events retain the shared PCM, regions and playback kernels.
    }

    pub(crate) fn new(
        identity: String,
        sample_rate: u32,
        max_voices: usize,
        gated: bool,
        cut_frame: Option<usize>,
        events: Vec<PreparedSampleEvent>,
    ) -> Result<Self> {
        if sample_rate == 0 || max_voices == 0 || identity.is_empty() {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample program requires rate, voices, and identity",
            ));
        }
        if max_voices
            .checked_mul(std::mem::size_of::<Option<SampleVoice>>())
            .is_none_or(|bytes| bytes > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES)
        {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "sample voice pool exceeds its allocation bound",
            ));
        }
        let plan_bytes = events.iter().try_fold(0_usize, |bytes, event| {
            bytes
                .checked_add(std::mem::size_of::<PreparedSampleEvent>() + 128)
                .and_then(|bytes| bytes.checked_add(event.binding.note_id.len()))
        });
        if plan_bytes.is_none_or(|bytes| bytes > 64 * 1024 * 1024) {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "prepared sample events exceed 64 MiB",
            ));
        }
        let mut lookup = BTreeMap::new();
        for (index, event) in events.iter().enumerate() {
            if lookup
                .insert(event.binding.note_id.clone(), index)
                .is_some()
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "sample program has duplicate note identities",
                ));
            }
        }
        Ok(Self {
            identity,
            sample_rate,
            gated,
            amp_envelope: None,
            release_frames: 0,
            events,
            lookup,
            voices: vec![None; max_voices],
            cursor: 0,
            source_end: None,
            cut_frame,
            alignment: Vec::new(),
        })
    }

    pub(crate) fn configure_amplitude(&mut self, control: Option<Arc<Adsr>>) -> Result<()> {
        if self.cursor != 0 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample amplitude must be prepared before playback",
            ));
        }
        self.release_frames = 0;
        if let Some(control) = &control {
            control.validate()?;
            if self.gated {
                let frames = (control.release_seconds * f64::from(self.sample_rate)).ceil();
                if !frames.is_finite() || frames >= usize::MAX as f64 {
                    return Err(EngineError::new(
                        "RESOURCE_LIMIT",
                        "sample release exceeds addressable frames",
                    ));
                }
                self.release_frames = frames as usize;
            }
        }
        self.amp_envelope = control;
        Ok(())
    }

    pub(crate) fn checkpoint_state_bytes_bound(&self, binding_bytes: usize) -> Result<usize> {
        let source_bytes = self
            .events
            .iter()
            .map(|event| event.source_identity.len())
            .max()
            .unwrap_or(0);
        binding_bytes
            .checked_add(source_bytes)
            .and_then(|value| value.checked_add(1024))
            .and_then(|value| value.checked_mul(self.voices.len()))
            .and_then(|value| value.checked_add((self.alignment.len() * 8).div_ceil(3) * 4))
            .and_then(|value| value.checked_add(self.identity.len() + 1024))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "sample state bound is too large"))
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.alignment.len()
    }

    pub(crate) fn configure_timing(&mut self, latency: usize, source_end: usize) -> Result<()> {
        if self.cursor != 0 || latency > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES / 16 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "sample timing is incompatible or exceeds its alignment bound",
            ));
        }
        for event in &self.events {
            if event.region.is_looped() {
                event
                    .kernel
                    .admit_output_frames(source_end.saturating_sub(event.start_frame))?;
            }
        }
        self.source_end = Some(source_end);
        self.alignment = vec![[0.0; 2]; latency];
        Ok(())
    }

    pub(crate) fn source_end(&self) -> Option<usize> {
        self.source_end
    }

    pub(crate) fn reuse_slot(
        &mut self,
        slot: usize,
        binding: NoteBinding,
        start_frame: u64,
    ) -> Result<()> {
        binding.validate()?;
        let event_index = *self.lookup.get(binding.note_id.as_ref()).ok_or_else(|| {
            EngineError::new("INVALID_IR", "sample note has no prepared source/rate")
        })?;
        let event = &self.events[event_index];
        if event.region.is_looped() && self.source_end.is_none() {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample loops require an admitted finite playback extent",
            ));
        }
        if event.binding != binding
            || event.start_frame as u64 != start_frame
            || self.cursor as u64 != start_frame
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "sample note binding or onset differs from its prepared event",
            ));
        }
        let voice = self.voices.get_mut(slot).ok_or_else(|| {
            EngineError::new(
                "INVALID_VOICE_SLOT",
                "sample voice slot is outside this pool",
            )
        })?;
        *voice = if event.frames == 0
            || self.cut_frame.is_some_and(|end| self.cursor >= end)
            || self.source_end.is_some_and(|end| self.cursor >= end)
        {
            None
        } else {
            Some(SampleVoice {
                event: event_index,
                age: 0,
                choke: None,
                release_frame: None,
                detector: 0.0,
            })
        };
        Ok(())
    }

    pub(crate) fn prepare_lifetime(
        &self,
        binding: &NoteBinding,
        start: u64,
        limit: u64,
    ) -> Result<PreparedSampleLifetime> {
        let natural_end = self.prepare_note_end(binding, start, None, limit)?;
        Ok(PreparedSampleLifetime {
            binding: binding.clone(),
            start,
            natural_end,
            gated: self.gated,
            release_frames: self.release_frames,
            release_frame: None,
            sample_rate: self.sample_rate,
            choke: None,
        })
    }

    pub(crate) fn chase_prepared(
        &mut self,
        slot: usize,
        lifetime: &PreparedSampleLifetime,
    ) -> Result<()> {
        if lifetime.sample_rate != self.sample_rate {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "chased sample rate differs from preparation",
            ));
        }
        self.chase_slot(slot, lifetime.binding.clone(), lifetime.start, None, None)?;
        if self.cursor as u64 >= lifetime.end() {
            self.voices[slot] = None;
        } else if let Some(voice) = &mut self.voices[slot] {
            voice.release_frame = lifetime.release_frame;
            voice.choke = lifetime.choke.clone();
        }
        Ok(())
    }

    pub(crate) fn prepare_note_end(
        &self,
        binding: &NoteBinding,
        start: u64,
        note_off: Option<u64>,
        limit: u64,
    ) -> Result<u64> {
        if self.cursor != 0 || start >= limit {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "sample support must be prepared inside its finite timeline",
            ));
        }
        let event = self
            .lookup
            .get(binding.note_id.as_ref())
            .map(|index| &self.events[*index])
            .ok_or_else(|| {
                EngineError::new("INVALID_IR", "sample support has no prepared event")
            })?;
        if event.binding != *binding || event.start_frame as u64 != start {
            return Err(EngineError::new(
                "INVALID_IR",
                "sample support differs from its prepared binding",
            ));
        }
        let mut end = limit.min(self.cut_frame.map_or(limit, |frame| frame as u64));
        if !event.region.is_looped() {
            end =
                end.min(start.checked_add(event.frames as u64).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "sample support overflow")
                })?);
        }
        if self.gated
            && let Some(off) = note_off.filter(|off| *off > start)
        {
            end = end.min(off.checked_add(self.release_frames as u64).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "sample release support overflow")
            })?);
        }
        Ok(end)
    }

    /// Position an already prepared sample voice directly at its original age.
    /// Source PCM, region/loop and resampling kernels remain ordinary owners.
    pub(crate) fn chase_slot(
        &mut self,
        slot: usize,
        binding: NoteBinding,
        start_frame: u64,
        note_off_frame: Option<u64>,
        choke_frame: Option<u64>,
    ) -> Result<()> {
        binding.validate()?;
        let anchor = self.cursor as u64;
        if start_frame >= anchor
            || note_off_frame
                .into_iter()
                .chain(choke_frame)
                .any(|frame| frame <= start_frame || frame >= anchor)
        {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "chased sample clocks must precede the initialization anchor",
            ));
        }
        let event_index = *self
            .lookup
            .get(binding.note_id.as_ref())
            .ok_or_else(|| EngineError::new("INVALID_IR", "chased sample has no prepared event"))?;
        let event = &self.events[event_index];
        if event.binding != binding || event.start_frame as u64 != start_frame {
            return Err(EngineError::new(
                "INVALID_IR",
                "chased sample binding differs from its prepared event",
            ));
        }
        let age = self.cursor - event.start_frame;
        let release_frame = self
            .gated
            .then_some(note_off_frame)
            .flatten()
            .map(|frame| frame as usize);
        let choke = choke_frame.map(|frame| Choke {
            frame: frame as usize,
            frames: (0.003_f32 * self.sample_rate as f32).ceil() as usize,
            start_gain_bits: 1.0_f32.to_bits(),
        });
        let finished = (!event.region.is_looped() && age >= event.frames)
            || release_frame.is_some_and(|off| self.cursor - off >= self.release_frames)
            || choke
                .as_ref()
                .is_some_and(|choke| choke.gain(self.cursor) == 0.0)
            || self.source_end.is_some_and(|end| self.cursor >= end)
            || self.cut_frame.is_some_and(|end| self.cursor >= end);
        let voice = self.voices.get_mut(slot).ok_or_else(|| {
            EngineError::new(
                "INVALID_VOICE_SLOT",
                "chased sample slot is outside the prepared pool",
            )
        })?;
        *voice = (!finished).then_some(SampleVoice {
            event: event_index,
            age,
            choke,
            release_frame,
            detector: 0.0,
        });
        Ok(())
    }

    pub(crate) fn note_off(&mut self, note_id: &str, frame: u64) -> bool {
        if !self.gated {
            return false;
        }
        let mut found = false;
        for voice in &mut self.voices {
            if voice
                .as_ref()
                .is_some_and(|voice| self.events[voice.event].binding.note_id.as_ref() == note_id)
            {
                if self.release_frames == 0 {
                    *voice = None;
                } else {
                    voice
                        .as_mut()
                        .expect("matched active sample voice")
                        .release_frame = Some(frame as usize);
                }
                found = true;
            }
        }
        found
    }

    pub(crate) fn choke(&mut self, release_seconds: f32, frame: u64) -> Result<()> {
        let frames = (release_seconds * self.sample_rate as f32).ceil();
        if !release_seconds.is_finite()
            || release_seconds < 0.0
            || !frames.is_finite()
            || frames as f64 >= usize::MAX as f64
            || frame != self.cursor as u64
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample choke needs a finite release at the current frame",
            ));
        }
        for slot in &mut self.voices {
            if frames == 0.0 {
                *slot = None;
                continue;
            }
            if let Some(voice) = slot {
                let gain = voice
                    .choke
                    .as_ref()
                    .map_or(1.0, |choke| choke.gain(self.cursor));
                voice.choke = Some(Choke {
                    frame: self.cursor,
                    frames: frames as usize,
                    start_gain_bits: gain.to_bits(),
                });
            }
        }
        Ok(())
    }

    /// The scheduler splits blocks at every event. With no live slots this
    /// span can only emit the old contents of its alignment delay. Check just
    /// the cells the scalar renderer would read and overwrite with +0.
    pub(crate) fn advance_silent(&mut self, frames: usize, absolute_frame: u64) -> bool {
        let Some(end) = self.cursor.checked_add(frames) else {
            return false;
        };
        if frames > BLOCK_SIZE
            || absolute_frame != self.cursor as u64
            || self.voices.iter().any(Option::is_some)
        {
            return false;
        }
        if !self.alignment.is_empty() {
            let (before, after) = self.alignment.split_at(self.cursor % self.alignment.len());
            if after
                .iter()
                .chain(before)
                .take(frames)
                .flatten()
                .any(|s| s.to_bits() != 0)
            {
                return false;
            }
        }
        self.cursor = end;
        if audit::enabled() {
            audit::record_voice_block(frames.saturating_mul(self.voices.len()), 0);
        }
        true
    }

    pub(crate) fn render_add(
        &mut self,
        output: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        self.render_add_internal(output, None, frames, gain, absolute_frame)
    }

    pub(crate) fn render_add_tapped(
        &mut self,
        output: &mut AudioBlock,
        tap: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        self.render_add_internal(output, Some(tap), frames, gain, absolute_frame)
    }

    fn render_add_internal(
        &mut self,
        output: &mut AudioBlock,
        mut tap: Option<&mut AudioBlock>,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        if frames > BLOCK_SIZE
            || absolute_frame != self.cursor as u64
            || self.cursor.checked_add(frames).is_none()
        {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "sample render block extent or cursor is incompatible",
            ));
        }
        let audit_enabled = audit::enabled();
        let mut active_voice_frames = 0_usize;
        for frame in 0..frames {
            let at = self.cursor + frame;
            let mut mixed = [0.0; 2];
            for slot in &mut self.voices {
                if self.source_end.is_some_and(|end| at >= end)
                    || self.cut_frame.is_some_and(|end| at >= end)
                {
                    *slot = None;
                }
                let Some(voice) = slot else {
                    continue;
                };
                if audit_enabled {
                    active_voice_frames += 1;
                }
                let event = &self.events[voice.event];
                let choke_gain = voice.choke.as_ref().map_or(1.0, |choke| choke.gain(at + 1));
                let amplitude = event.amplitude(
                    self.amp_envelope.as_deref(),
                    self.sample_rate,
                    at,
                    voice.release_frame,
                );
                let [left, right] = event.sample(voice.age, amplitude * choke_gain);
                if !left.is_finite() || !right.is_finite() {
                    return Err(EngineError::new(
                        "INVALID_ASSET",
                        "sample playback produced a non-finite value",
                    ));
                }
                mixed[0] += left;
                mixed[1] += right;
                voice.detector = left.abs().max(right.abs());
                voice.age += 1;
                if (!event.region.is_looped() && voice.age >= event.frames)
                    || choke_gain == 0.0
                    || voice
                        .release_frame
                        .is_some_and(|off| at + 1 >= off && at + 1 - off >= self.release_frames)
                    || self.cut_frame.is_some_and(|end| at + 1 >= end)
                    || self.source_end.is_some_and(|end| at + 1 >= end)
                {
                    *slot = None;
                }
            }
            if mixed.iter().any(|value| !value.is_finite()) {
                return Err(EngineError::new(
                    "INVALID_ASSET",
                    "sample voice mixture produced a non-finite value",
                ));
            }
            if !self.alignment.is_empty() {
                let index = at % self.alignment.len();
                std::mem::swap(&mut mixed, &mut self.alignment[index]);
            }
            let left = mixed[0] * gain;
            let right = mixed[1] * gain;
            output.left[frame] += left;
            output.right[frame] += right;
            if let Some(tap) = tap.as_deref_mut() {
                tap.left[frame] += left;
                tap.right[frame] += right;
            }
        }
        self.cursor += frames;
        if audit_enabled {
            audit::record_voice_block(
                frames.saturating_mul(self.voices.len()),
                active_voice_frames,
            );
        }
        Ok(())
    }

    pub(crate) fn slot_is_active(&self, slot: usize) -> bool {
        self.voices.get(slot).is_some_and(Option::is_some)
    }
    pub(crate) fn slot_detector_level(&self, slot: usize) -> Option<f32> {
        self.voices.get(slot)?.as_ref().map(|voice| voice.detector)
    }
    pub(crate) fn slot_binding(&self, slot: usize) -> Option<&NoteBinding> {
        self.voices
            .get(slot)?
            .as_ref()
            .map(|voice| &self.events[voice.event].binding)
    }
    pub(crate) fn slot_note_id(&self, slot: usize) -> Option<&str> {
        self.slot_binding(slot)
            .map(|binding| binding.note_id.as_ref())
    }
    #[cfg(test)]
    pub(crate) fn slot_start_frame(&self, slot: usize) -> Option<u64> {
        self.voices
            .get(slot)?
            .as_ref()
            .map(|voice| self.events[voice.event].start_frame as u64)
    }
    #[cfg(test)]
    pub(crate) fn slot_is_released(&self, slot: usize) -> bool {
        self.voices
            .get(slot)
            .and_then(Option::as_ref)
            .is_some_and(|voice| voice.choke.is_some() || voice.release_frame.is_some())
    }

    #[cfg(test)]
    pub(crate) fn checkpoint(&self) -> Result<Value> {
        Ok(serde_json::to_value(SampleCheckpoint {
            version: "sample-program-v2".into(),
            identity: self.identity.clone(),
            sample_rate: self.sample_rate,
            frame: self.cursor,
            source_end: self.source_end,
            cut_frame: self.cut_frame,
            gated: self.gated,
            voices: self
                .voices
                .iter()
                .map(|voice| {
                    voice.as_ref().map(|voice| {
                        let event = &self.events[voice.event];
                        VoiceCheckpoint {
                            note_id: event.binding.note_id.to_string(),
                            source_index: event.source_index,
                            source_identity: event.source_identity.to_string(),
                            start_frame: event.start_frame,
                            age: voice.age,
                            choke: voice.choke.clone(),
                            release_frame: voice.release_frame,
                            detector_bits: voice.detector.to_bits(),
                        }
                    })
                })
                .collect(),
            alignment: crate::dsp::state_encoding::encode(
                &self
                    .alignment
                    .iter()
                    .flat_map(|frame| {
                        frame
                            .iter()
                            .flat_map(|sample| sample.to_bits().to_le_bytes())
                    })
                    .collect::<Vec<_>>(),
            ),
        })?)
    }

    #[cfg(test)]
    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: SampleCheckpoint = serde_json::from_value(value.clone())
            .map_err(|_| invalid("sample checkpoint shape is invalid"))?;
        if state.version != "sample-program-v2"
            || state.identity != self.identity
            || state.sample_rate != self.sample_rate
            || state.frame != frame
            || state.source_end != self.source_end
            || state.cut_frame != self.cut_frame
            || state.gated != self.gated
            || state.voices.len() != self.voices.len()
        {
            return Err(invalid(
                "sample checkpoint identity, timing, mode, or pool is incompatible",
            ));
        }
        let bytes = crate::dsp::state_encoding::decode(&state.alignment, self.alignment.len() * 8)?;
        let mut alignment = Vec::with_capacity(self.alignment.len());
        for (index, pair) in bytes.chunks_exact(8).enumerate() {
            let pair = [
                f32::from_bits(u32::from_le_bytes(
                    pair[..4].try_into().expect("alignment word"),
                )),
                f32::from_bits(u32::from_le_bytes(
                    pair[4..].try_into().expect("alignment word"),
                )),
            ];
            if pair
                .iter()
                .any(|value| !value.is_finite() || (index >= frame && value.to_bits() != 0))
            {
                return Err(invalid(
                    "sample alignment is non-finite or contains unwritten state",
                ));
            }
            alignment.push(pair);
        }
        let mut voices = Vec::with_capacity(self.voices.len());
        let mut restored_notes = BTreeSet::new();
        for (current, saved) in self.voices.iter().zip(state.voices) {
            let Some(saved) = saved else {
                if current.is_some() {
                    return Err(invalid(
                        "sample checkpoint cannot clear an active fresh voice",
                    ));
                }
                voices.push(None);
                continue;
            };
            if !restored_notes.insert(saved.note_id.clone()) {
                return Err(invalid("sample checkpoint repeats an active note identity"));
            }
            let event_index = *self
                .lookup
                .get(saved.note_id.as_str())
                .ok_or_else(|| invalid("sample checkpoint note is not prepared"))?;
            let event = &self.events[event_index];
            if saved.source_index != event.source_index
                || saved.source_identity != event.source_identity.as_ref()
                || saved.start_frame != event.start_frame
                || saved.start_frame >= frame
                || saved.age != frame - saved.start_frame
                || (!event.region.is_looped() && saved.age >= event.frames)
                || self.cut_frame.is_some_and(|end| frame >= end)
                || self.source_end.is_some_and(|end| frame >= end)
            {
                return Err(invalid(
                    "sample checkpoint source, onset, age, or natural extent is incompatible",
                ));
            }
            if let Some(off) = saved.release_frame {
                if !self.gated
                    || off < saved.start_frame
                    || off > frame
                    || self.release_frames == 0
                    || frame - off >= self.release_frames
                    || event.note_off_frame.is_some_and(|expected| off != expected)
                {
                    return Err(invalid(
                        "sample checkpoint release differs from its prepared note-off or finite deadline",
                    ));
                }
            } else if self.gated && event.note_off_frame.is_some_and(|off| off < frame) {
                return Err(invalid("sample checkpoint omitted a processed note-off"));
            }
            let envelope = if let Some(choke) = &saved.choke {
                let start = f32::from_bits(choke.start_gain_bits);
                if choke.frame < saved.start_frame
                    || choke.frame >= frame
                    || choke.frames == 0
                    || frame - choke.frame >= choke.frames
                    || !start.is_finite()
                    || !(0.0..=1.0).contains(&start)
                    || start == 0.0
                {
                    return Err(invalid("sample checkpoint choke is incompatible"));
                }
                choke.gain(frame)
            } else {
                1.0
            };
            let amplitude = event.amplitude(
                self.amp_envelope.as_deref(),
                self.sample_rate,
                frame - 1,
                saved.release_frame,
            );
            let [left, right] = event.sample(saved.age - 1, amplitude * envelope);
            let detector = left.abs().max(right.abs());
            if !detector.is_finite() || saved.detector_bits != detector.to_bits() {
                return Err(invalid(
                    "sample checkpoint detector differs from its exact source position",
                ));
            }
            voices.push(Some(SampleVoice {
                event: event_index,
                age: saved.age,
                choke: saved.choke,
                release_frame: saved.release_frame,
                detector,
            }));
        }
        self.voices = voices;
        self.alignment = alignment;
        self.cursor = frame;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::sample_rate::PlaybackRate;

    #[test]
    fn sample_voice_allocation_bound_rejects_oversized_and_overflowing_pools() {
        let limit = crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES;
        let first_oversized = limit / std::mem::size_of::<Option<SampleVoice>>() + 1;
        for slots in [first_oversized, 1_000_000, usize::MAX] {
            let result = SampleProgram::new(
                "allocation-bound".into(),
                48_000,
                slots,
                false,
                None,
                vec![],
            );
            let Err(error) = result else {
                panic!("oversized pool was allocated");
            };
            assert_eq!(error.code, "RESOURCE_LIMIT");
            assert_eq!(
                error.message,
                "sample voice pool exceeds its allocation bound"
            );
        }
    }

    fn binding(id: &str, velocity: f32) -> NoteBinding {
        NoteBinding {
            note_id: Arc::from(id),
            frequency_hz: 440.0,
            velocity,
            gate: 1.0,
            random_seed: 1,
            parameters: Arc::from([]),
        }
    }

    fn program(gated: bool, cut: Option<usize>, frames: usize, latency: usize) -> SampleProgram {
        let audio = Arc::new(DecodedAudio {
            channels: 2,
            sample_rate: 48000,
            data: vec![
                (0..frames)
                    .map(|age| 0.25 * (age as f32 * 0.1).cos())
                    .collect(),
                (0..frames)
                    .map(|age| -0.125 * (age as f32 * 0.17).cos())
                    .collect(),
            ],
        });
        let kernel = Arc::new(
            PlaybackKernel::new(PlaybackRate::new(48000, 48000, 440.0, 440.0).unwrap(), true)
                .unwrap(),
        );
        let events = [
            PreparedSampleEvent::new(
                binding("first", 0.8),
                0,
                0,
                Arc::from("pcm:first"),
                audio.clone(),
                kernel.clone(),
            )
            .unwrap(),
            PreparedSampleEvent::new(
                binding("second", 0.5),
                127,
                1,
                Arc::from("pcm:first"),
                audio,
                kernel,
            )
            .unwrap(),
        ];
        let mut program = SampleProgram::new(
            "test-player".into(),
            48000,
            2,
            gated,
            cut,
            Vec::from(events),
        )
        .unwrap();
        program.configure_timing(latency, 2000).unwrap();
        program
    }

    #[test]
    fn silent_sample_spans_keep_alignment_and_future_notes_bit_exact() {
        for latency in [0, 7, 37] {
            let mut reference = program(false, None, 17, latency);
            let mut skipped = program(false, None, 17, latency);
            for player in [&mut reference, &mut skipped] {
                player.reuse_slot(0, binding("first", 0.8), 0).unwrap();
                assert!(!player.advance_silent(17, 0));
            }
            assert_eq!(
                render(&mut reference, 17, &[17]),
                render(&mut skipped, 17, &[11, 6])
            );
            assert!(!skipped.slot_is_active(0));
            if latency > 0 {
                assert!(!skipped.advance_silent(latency, 17));
                assert_eq!(
                    render(&mut reference, latency, &[5]),
                    render(&mut skipped, latency, &[3])
                );
            }
            let span = 127 - skipped.cursor;
            assert!(!skipped.advance_silent(BLOCK_SIZE + 1, skipped.cursor as u64));
            assert!(!skipped.advance_silent(span, skipped.cursor as u64 + 1));
            assert!(skipped.advance_silent(span, skipped.cursor as u64));
            assert!(
                render(&mut reference, span, &[13])
                    .iter()
                    .all(|pair| *pair == [0, 0])
            );
            assert_eq!(
                skipped.checkpoint().unwrap(),
                reference.checkpoint().unwrap()
            );
            for player in [&mut reference, &mut skipped] {
                player.reuse_slot(1, binding("second", 0.5), 127).unwrap();
            }
            assert_eq!(
                render(&mut reference, 91, &[7]),
                render(&mut skipped, 91, &[91])
            );
            assert_eq!(
                skipped.checkpoint().unwrap(),
                reference.checkpoint().unwrap()
            );
        }
    }

    #[test]
    fn prepared_voice_sample_chase_preserves_compounded_choke_release() {
        let mut chased = program(false, None, 1200, 0);
        let mut lifetime = chased
            .prepare_lifetime(&binding("first", 0.8), 0, 2000)
            .unwrap();
        lifetime.choke(100);
        let first_end = lifetime.end();
        lifetime.choke(170);
        assert!(lifetime.end() > first_end);
        assert!(lifetime.is_released());
        let mut reference = program(false, None, 1200, 0);
        reference.reuse_slot(0, binding("first", 0.8), 0).unwrap();
        render(&mut reference, 100, &[100]);
        reference.choke(0.003, 100).unwrap();
        render(&mut reference, 70, &[70]);
        reference.choke(0.003, 170).unwrap();
        render(&mut reference, 31, &[31]);
        chased.initialize(201);
        chased.chase_prepared(0, &lifetime).unwrap();
        assert_eq!(
            render(&mut chased, 127, &[17, 110]),
            render(&mut reference, 127, &[127])
        );
    }

    #[test]
    fn prepared_voice_sample_chase_positions_pcm_without_replaying_prefix() {
        for anchor in [1, 127, 997] {
            let mut reference = program(false, None, 1200, 0);
            reference.reuse_slot(0, binding("first", 0.8), 0).unwrap();
            render(&mut reference, anchor, &[17, 511]);
            let expected = render(&mut reference, 127, &[127]);
            let mut chased = program(false, None, 1200, 0);
            let pcm = Arc::as_ptr(&chased.events[0].audio);
            chased.initialize(anchor);
            chased
                .chase_slot(0, binding("first", 0.8), 0, None, None)
                .unwrap();
            assert_eq!(chased.voices[0].as_ref().unwrap().age, anchor);
            assert_eq!(render(&mut chased, 127, &[1, 17, 109]), expected);
            assert_eq!(pcm, Arc::as_ptr(&chased.events[0].audio));
        }
        let mut ended = program(true, None, 1200, 0);
        assert_eq!(
            ended
                .prepare_note_end(&binding("first", 0.8), 0, Some(500), 2000)
                .unwrap(),
            500
        );
        ended.initialize(997);
        ended
            .chase_slot(0, binding("first", 0.8), 0, Some(500), None)
            .unwrap();
        assert!(!ended.slot_is_active(0));
    }

    #[test]
    fn prepared_voice_sample_initialization_retains_assets_and_clears_aligned_history() {
        let mut used = program(true, None, 1200, 127);
        let asset = Arc::as_ptr(&used.events[0].audio);
        let kernel = Arc::as_ptr(&used.events[0].kernel);
        let slots = used.voices.as_ptr();
        for anchor in [0, 127, 48_000 * 90, 0] {
            used.initialize(0);
            used.reuse_slot(0, binding("first", 0.8), 0).unwrap();
            render(&mut used, 997, &[17, 511]);
            used.initialize(anchor);
            assert!(used.voices.iter().all(Option::is_none));
            if anchor <= 127 {
                let (id, velocity) = if anchor == 0 {
                    ("first", 0.8)
                } else {
                    ("second", 0.5)
                };
                let mut fresh = program(true, None, 1200, 127);
                fresh.initialize(anchor);
                used.reuse_slot(0, binding(id, velocity), anchor as u64)
                    .unwrap();
                fresh
                    .reuse_slot(0, binding(id, velocity), anchor as u64)
                    .unwrap();
                assert_eq!(
                    render(&mut used, 997, &[1, 17, 511]),
                    render(&mut fresh, 997, &[512])
                );
            } else {
                assert!(render(&mut used, 999, &[511]).iter().all(|x| *x == [0, 0]));
            }
            assert_eq!(asset, Arc::as_ptr(&used.events[0].audio));
            assert_eq!(kernel, Arc::as_ptr(&used.events[0].kernel));
            assert_eq!(slots, used.voices.as_ptr());
        }
    }

    fn render(program: &mut SampleProgram, frames: usize, partitions: &[usize]) -> Vec<[u32; 2]> {
        let mut result = Vec::new();
        let mut index = 0;
        while result.len() < frames {
            let length = partitions[index % partitions.len()]
                .min(frames - result.len())
                .min(BLOCK_SIZE);
            let mut output = AudioBlock::new();
            let mut tap = AudioBlock::new();
            program
                .render_add_tapped(&mut output, &mut tap, length, 0.5, program.cursor as u64)
                .unwrap();
            for frame in 0..length {
                assert_eq!(output.left[frame].to_bits(), tap.left[frame].to_bits());
                assert_eq!(output.right[frame].to_bits(), tap.right[frame].to_bits());
                result.push([output.left[frame].to_bits(), output.right[frame].to_bits()]);
            }
            index += 1;
        }
        result
    }

    fn loop_program(crossfade: usize) -> SampleProgram {
        let mut value = program(true, None, 513, 0);
        for event in &mut value.events {
            event.region =
                SampleRegion::new(513, Some([13, 501]), Some([31, 197]), crossfade).unwrap();
            event.note_off_frame = Some(1000);
        }
        // The envelope comes from an ordinary SDK fixture, including its canonical hash.
        let fixture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/playable-enveloped.ir.json"
        ))
        .unwrap();
        let envelope = fixture["dspGraphs"]
            .as_object()
            .unwrap()
            .values()
            .flat_map(|graph| graph["nodes"].as_object().unwrap().values())
            .find_map(|node| node["parameters"].get("ampEnvelope"))
            .unwrap();
        let control = crate::ir::control::parse_modulated(envelope, "norm", true).unwrap();
        value
            .configure_amplitude(Some(Arc::new(Adsr::from_control(&control).unwrap())))
            .unwrap();
        value.configure_timing(0, 20000).unwrap();
        value
    }

    #[test]
    fn loop_attack_release_and_forged_checkpoints_preserve_exact_partitioned_suffixes() {
        for fade in [0, 1, 83] {
            for checkpoint_frame in [100, 1000, 1001, 2500, 15000] {
                let mut original = loop_program(fade);
                original.reuse_slot(0, binding("first", 0.8), 0).unwrap();
                render(&mut original, checkpoint_frame.min(1000), &[1, 127, 509]);
                assert!(
                    original.slot_is_active(0),
                    "zero attack amplitude must not retire the loop"
                );
                if checkpoint_frame > 1000 {
                    assert!(original.note_off("first", 1000));
                    render(&mut original, checkpoint_frame - 1000, &[37, 511]);
                }
                let state = original.checkpoint().unwrap();
                let mut restored = loop_program(fade);
                restored
                    .restore_checkpoint(&state, checkpoint_frame)
                    .unwrap();
                assert_eq!(restored.checkpoint().unwrap(), state);
                for (key, bad) in [
                    ("age", serde_json::json!(checkpoint_frame + 1)),
                    ("releaseFrame", serde_json::json!(999)),
                    ("detectorBits", serde_json::json!(0)),
                ] {
                    let mut corrupt = state.clone();
                    corrupt["voices"][0][key] = bad;
                    assert!(
                        restored
                            .restore_checkpoint(&corrupt, checkpoint_frame)
                            .is_err()
                    );
                    assert_eq!(
                        restored.checkpoint().unwrap(),
                        state,
                        "failed restore is atomic"
                    );
                }
                if checkpoint_frame > 1000 {
                    let mut missing = state.clone();
                    missing["voices"][0]["releaseFrame"] = Value::Null;
                    assert!(
                        restored
                            .restore_checkpoint(&missing, checkpoint_frame)
                            .is_err()
                    );
                } else {
                    let until_off = 1000 - checkpoint_frame;
                    assert_eq!(
                        render(&mut original, until_off, &[512]),
                        render(&mut restored, until_off, &[13, 509])
                    );
                    original.note_off("first", 1000);
                    restored.note_off("first", 1000);
                }
                let remaining = 16000 - original.cursor;
                assert_eq!(
                    render(&mut original, remaining, &[512]),
                    render(&mut restored, remaining, &[1, 127, 509])
                );
                assert!(!original.slot_is_active(0));
                assert!(!restored.slot_is_active(0));
            }
        }
    }

    #[test]
    fn partitions_taps_and_active_then_retired_alignment_restore_exactly() {
        for cut in [None, Some(300)] {
            for latency in [0, 800] {
                let mut reference = program(false, cut, 513, latency);
                reference.reuse_slot(0, binding("first", 0.8), 0).unwrap();
                let mut prefix = render(&mut reference, 127, &[512]);
                reference
                    .reuse_slot(1, binding("second", 0.5), 127)
                    .unwrap();
                prefix.extend(render(&mut reference, 80, &[512]));
                reference.choke(0.003, 207).unwrap();
                prefix.extend(render(&mut reference, 32, &[512]));
                let state = reference.checkpoint().unwrap();
                let mut restored = program(false, cut, 513, latency);
                restored.restore_checkpoint(&state, 239).unwrap();
                assert_eq!(restored.checkpoint().unwrap(), state);
                assert_eq!(
                    render(&mut reference, 374, &[512]),
                    render(&mut restored, 374, &[1, 127, 511, 512, 513])
                );
                assert!(!reference.slot_is_active(0));
                assert!(!reference.slot_is_active(1));
                let retired = reference.checkpoint().unwrap();
                let mut restored_retired = program(false, cut, 513, latency);
                restored_retired.restore_checkpoint(&retired, 613).unwrap();
                assert_eq!(
                    render(&mut reference, 1100, &[512]),
                    render(&mut restored_retired, 1100, &[1, 127, 511, 512, 513])
                );
                assert!(
                    reference.checkpoint_state_bytes_bound(100).unwrap()
                        >= serde_json::to_vec(&retired).unwrap().len()
                );
                assert_eq!(reference.latency_frames(), latency);
                assert_eq!(reference.source_end(), Some(2000));
                assert_eq!(prefix.len(), 239);
            }
        }
    }

    #[test]
    fn one_shot_ignores_noteoff_gated_stops_and_natural_end_retires_at_boundary() {
        for gated in [false, true] {
            let mut player = program(gated, None, 3, 0);
            player.reuse_slot(0, binding("first", 0.8), 0).unwrap();
            render(&mut player, 1, &[1]);
            assert_eq!(player.note_off("first", 1), gated);
            assert_eq!(player.slot_is_active(0), !gated);
            let tail = render(&mut player, 3, &[1]);
            assert_eq!(tail[0] == [0, 0], gated);
            assert_eq!(tail[1] == [0, 0], gated);
            assert_eq!(tail[2], [0, 0]);
            assert!(!player.slot_is_active(0));
        }
        let mut empty = program(false, None, 0, 0);
        empty.reuse_slot(0, binding("first", 0.8), 0).unwrap();
        assert!(!empty.slot_is_active(0));
        assert_eq!(render(&mut empty, 513, &[127]), vec![[0, 0]; 513]);
    }

    #[test]
    fn stealing_reuses_prepared_pcm_and_choke_release_has_a_finite_endpoint() {
        let mut player = program(false, None, 1000, 0);
        assert!(Arc::ptr_eq(
            &player.events[0].audio,
            &player.events[1].audio
        ));
        assert!(Arc::ptr_eq(
            &player.events[0].kernel,
            &player.events[1].kernel
        ));
        player.reuse_slot(0, binding("first", 0.8), 0).unwrap();
        render(&mut player, 127, &[127]);
        player.reuse_slot(0, binding("second", 0.5), 127).unwrap();
        assert_eq!(player.slot_note_id(0), Some("second"));
        assert_eq!(player.slot_start_frame(0), Some(127));
        assert_eq!(player.slot_binding(0), Some(&binding("second", 0.5)));
        player.choke(0.003, 127).unwrap();
        assert!(player.slot_is_released(0));
        render(&mut player, 143, &[127]);
        assert!(player.slot_is_active(0));
        render(&mut player, 1, &[1]);
        assert!(!player.slot_is_active(0));
        assert_eq!(player.slot_detector_level(0), None);
    }

    #[test]
    fn malformed_sample_state_is_rejected_before_mutating_fresh_program() {
        let mut original = program(false, None, 1000, 800);
        original.reuse_slot(0, binding("first", 0.8), 0).unwrap();
        render(&mut original, 127, &[127]);
        let state = original.checkpoint().unwrap();
        for field in [
            "identity",
            "version",
            "sampleRate",
            "frame",
            "sourceEnd",
            "cutFrame",
            "gated",
            "alignment",
        ] {
            let mut bad = state.clone();
            bad[field] = Value::String("forged".into());
            let mut fresh = program(false, None, 1000, 800);
            assert_eq!(
                fresh.restore_checkpoint(&bad, 127).unwrap_err().code,
                "INVALID_CHECKPOINT",
                "{field}"
            );
            assert_eq!(fresh.cursor, 0);
        }
        for (field, value) in [
            ("noteId", Value::String("missing".into())),
            ("sourceIndex", Value::from(1)),
            ("sourceIdentity", Value::String("other".into())),
            ("startFrame", Value::from(1)),
            ("age", Value::from(126)),
            ("detectorBits", Value::from(0)),
            ("unknown", Value::Bool(true)),
        ] {
            let mut bad = state.clone();
            bad["voices"][0][field] = value;
            let mut fresh = program(false, None, 1000, 800);
            assert_eq!(
                fresh.restore_checkpoint(&bad, 127).unwrap_err().code,
                "INVALID_CHECKPOINT",
                "{field}"
            );
            assert_eq!(fresh.cursor, 0);
        }
        let mut duplicate = state.clone();
        duplicate["voices"][1] = duplicate["voices"][0].clone();
        assert_eq!(
            program(false, None, 1000, 800)
                .restore_checkpoint(&duplicate, 127)
                .unwrap_err()
                .code,
            "INVALID_CHECKPOINT"
        );
    }
}
