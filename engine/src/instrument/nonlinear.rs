//! A slot's delayed nonlinear output survives release and immediate slot reuse.
//! Authored oscillators/envelopes stop on logical time. Only the kernel is
//! drained with the last valid input, and the old output remains in this slot.
use crate::dsp::graph_nonlinear::LATENCY;
use crate::dsp::nonlinear::{Curve, OversampledShaper};
use crate::dsp::shaper::SaturationKind;
#[cfg(test)]
use crate::dsp::state_encoding::{decode, encode};
use crate::error::{EngineError, Result};
#[cfg(test)]
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::Value;

#[cfg(test)]
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}
fn discontinuity() -> EngineError {
    EngineError::new(
        "SESSION_DISCONTINUITY",
        "voice nonlinear output has incompatible logical progress",
    )
}

// Fixed 32x packed kernel histories, three 800-f32 rings, validity and
// worst-case scalar metadata. The bound is independent of note duration.
pub(super) const STATE_BYTES_BOUND: usize = 52 * 1024;

pub(super) struct VoiceOutput {
    kernel: OversampledShaper,
    curve: Curve,
    amount: f32,
    cursor: usize,
    start: Option<usize>,
    age: usize,
    last: f32,
    amplitude: Vec<f32>,
    dry: Vec<f32>,
    pending: Vec<f32>,
    valid: Vec<bool>,
}
#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    kind: String,
    version: String,
    frame: usize,
    start: Option<usize>,
    age: usize,
    amount_bits: u32,
    last_bits: u32,
    kernel: Option<Value>,
    amplitude: Option<String>,
    dry: Option<String>,
    pending: String,
    valid: String,
}
#[cfg(test)]
fn pack(values: &[f32]) -> String {
    encode(
        &values
            .iter()
            .flat_map(|value| value.to_bits().to_le_bytes())
            .collect::<Vec<_>>(),
    )
}
#[cfg(test)]
fn unpack(text: &str) -> Result<Vec<f32>> {
    decode(text, LATENCY * 4)?
        .chunks_exact(4)
        .map(|bytes| {
            let value = f32::from_bits(u32::from_le_bytes(
                bytes.try_into().expect("decoded word extent"),
            ));
            if value.is_finite() {
                Ok(value)
            } else {
                Err(invalid("voice output history must be finite"))
            }
        })
        .collect()
}
impl VoiceOutput {
    pub(super) fn initialize(&mut self, frame: usize) {
        self.kernel.reset();
        self.cursor = frame;
        self.start = None;
        self.age = 0;
        self.amount = 0.0;
        self.last = 0.0;
        self.amplitude.fill(0.0);
        self.dry.fill(0.0);
        self.pending.fill(0.0);
        self.valid.fill(false);
    }

    pub(super) fn new() -> Self {
        Self {
            kernel: OversampledShaper::new(32),
            curve: Curve::new(SaturationKind::Soft, 0.0),
            amount: 0.0,
            cursor: 0,
            start: None,
            age: 0,
            last: 0.0,
            amplitude: vec![0.0; LATENCY],
            dry: vec![0.0; LATENCY],
            pending: vec![0.0; LATENCY],
            valid: vec![false; LATENCY],
        }
    }
    pub(super) fn start(&mut self, frame: usize, amount: f32) -> Result<()> {
        if frame != self.cursor || !amount.is_finite() || !(0.0..=1.0).contains(&amount) {
            return Err(discontinuity());
        }
        self.retire(frame)?;
        self.start = Some(frame);
        self.amount = amount;
        self.curve = Curve::new(SaturationKind::Soft, f64::from(amount));
        Ok(())
    }
    fn push(&mut self, input: f32, amplitude: f32) -> f32 {
        let index = self.age % LATENCY;
        let delayed_amplitude = self.amplitude[index];
        self.amplitude[index] = amplitude;
        let dry = self.dry[index];
        self.dry[index] = input;
        let shaped = if self.amount == 0.0 {
            dry
        } else {
            self.kernel
                .process(f64::from(input), |value| self.curve.shape(value)) as f32
        };
        self.age += 1;
        shaped * delayed_amplitude
    }
    pub(super) fn retire(&mut self, frame: usize) -> Result<()> {
        if frame != self.cursor {
            return Err(discontinuity());
        }
        let Some(start) = self.start else {
            return Ok(());
        };
        if self.age != frame - start {
            return Err(discontinuity());
        }
        // No source/control/envelope/allocator is advanced during this drain.
        for offset in 0..LATENCY {
            let value = self.push(self.last, 0.0);
            if frame + offset >= start + LATENCY {
                let index = (frame + offset) % LATENCY;
                if self.valid[index] {
                    return Err(discontinuity());
                }
                if !value.is_finite() {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "voice nonlinear output is not finite",
                    ));
                }
                self.pending[index] = value;
                self.valid[index] = true;
            }
        }
        self.kernel.reset();
        self.amplitude.fill(0.0);
        self.dry.fill(0.0);
        self.start = None;
        self.age = 0;
        self.amount = 0.0;
        self.last = 0.0;
        Ok(())
    }
    // An inactive output with no pending samples is exactly silent. The
    // constructor, process and checkpoint reader guarantee invalid slots are +0.
    pub(super) fn can_advance_silent(&self, frame: usize, end: usize) -> bool {
        self.cursor == frame
            && end <= i64::MAX as usize - LATENCY
            && self.start.is_none()
            && !self.valid.iter().any(|valid| *valid)
    }

    pub(super) fn advance_silent(&mut self, end: usize) {
        self.cursor = end;
    }

    pub(super) fn process(&mut self, frame: usize, authored: Option<(f32, f32)>) -> Result<f32> {
        if frame != self.cursor || frame > i64::MAX as usize - LATENCY {
            return Err(discontinuity());
        }
        if authored.is_none() {
            self.retire(frame)?;
        }
        let index = frame % LATENCY;
        let mut output = if self.valid[index] {
            self.pending[index]
        } else {
            0.0
        };
        if let Some((input, amplitude)) = authored {
            let start = self.start.ok_or_else(discontinuity)?;
            if !input.is_finite() || !amplitude.is_finite() {
                return Err(EngineError::new(
                    "NON_FINITE_AUDIO",
                    "voice nonlinear input is not finite",
                ));
            }
            self.last = input;
            let shaped = self.push(input, amplitude);
            if frame >= start + LATENCY {
                if self.valid[index] {
                    return Err(discontinuity());
                }
                output = shaped;
            }
        }
        if !output.is_finite() {
            return Err(EngineError::new(
                "NON_FINITE_AUDIO",
                "voice nonlinear output is not finite",
            ));
        }
        self.pending[index] = 0.0;
        self.valid[index] = false;
        self.cursor += 1;
        Ok(output)
    }
    #[cfg(test)]
    pub(super) fn checkpoint(&self) -> Result<Value> {
        Ok(serde_json::to_value(Checkpoint {
            kind: "voice-nonlinear-output".into(),
            version: "1".into(),
            frame: self.cursor,
            start: self.start,
            age: self.age,
            amount_bits: self.amount.to_bits(),
            last_bits: self.last.to_bits(),
            kernel: (self.start.is_some() && self.amount > 0.0)
                .then(|| self.kernel.compact_checkpoint()),
            amplitude: self.start.map(|_| pack(&self.amplitude)),
            dry: self.start.map(|_| pack(&self.dry)),
            pending: pack(&self.pending),
            valid: encode(
                &self
                    .valid
                    .iter()
                    .map(|value| u8::from(*value))
                    .collect::<Vec<_>>(),
            ),
        })?)
    }
    #[cfg(test)]
    pub(super) fn restore(
        &mut self,
        value: &Value,
        frame: usize,
        active: Option<(usize, f32)>,
    ) -> Result<()> {
        let state: Checkpoint = serde_json::from_value(value.clone())
            .map_err(|_| invalid("voice nonlinear state is malformed"))?;
        let expected_start = active.map(|(start, _)| start);
        let expected_amount = active.map_or(0.0, |(_, amount)| amount);
        if state.kind != "voice-nonlinear-output"
            || state.version != "1"
            || state.frame != frame
            || frame > i64::MAX as usize - LATENCY
            || state.start != expected_start
            || state.start.is_some_and(|start| start >= frame)
            || state.age != state.start.map_or(0, |start| frame.saturating_sub(start))
            || state.amount_bits != expected_amount.to_bits()
            || state.kernel.is_some() != (active.is_some() && expected_amount > 0.0)
            || state.amplitude.is_some() != active.is_some()
            || state.dry.is_some() != active.is_some()
        {
            return Err(invalid(
                "voice nonlinear configuration or progress is incompatible",
            ));
        }
        let last = f32::from_bits(state.last_bits);
        if !last.is_finite() || active.is_none() && state.last_bits != 0 {
            return Err(invalid("voice nonlinear last input is incompatible"));
        }
        let amplitude = state.amplitude.as_deref().map(unpack).transpose()?;
        let dry = state.dry.as_deref().map(unpack).transpose()?;
        if let (Some(amplitude), Some(dry)) = (&amplitude, &dry) {
            if state.age < LATENCY
                && amplitude[state.age..]
                    .iter()
                    .chain(&dry[state.age..])
                    .any(|v| v.to_bits() != 0)
            {
                return Err(invalid("voice nonlinear unwritten history must be zero"));
            }
            if dry[(state.age - 1) % LATENCY].to_bits() != state.last_bits {
                return Err(invalid(
                    "voice nonlinear dry history and last input disagree",
                ));
            }
        }
        let pending = unpack(&state.pending)?;
        let valid = decode(&state.valid, LATENCY)?;
        for (index, (&sample, &valid)) in pending.iter().zip(&valid).enumerate() {
            let at = frame + (index + LATENCY - frame % LATENCY) % LATENCY;
            if valid > 1
                || valid == 0 && sample.to_bits() != 0
                || valid == 1 && state.start.is_some_and(|start| at >= start + LATENCY)
            {
                return Err(invalid(
                    "voice nonlinear pending output overlaps the active voice or unused state",
                ));
            }
        }
        let mut kernel = OversampledShaper::new(32);
        if let Some(state_kernel) = state.kernel {
            kernel.restore_compact_checkpoint(&state_kernel, state.age)?;
            if kernel.last_input().to_bits() != f64::from(last).to_bits() {
                return Err(invalid("voice nonlinear kernel and last input disagree"));
            }
        }
        self.kernel = kernel;
        self.curve = Curve::new(SaturationKind::Soft, f64::from(expected_amount));
        self.amount = expected_amount;
        self.cursor = frame;
        self.start = state.start;
        self.age = state.age;
        self.last = last;
        self.amplitude = amplitude.unwrap_or_else(|| vec![0.0; LATENCY]);
        self.dry = dry.unwrap_or_else(|| vec![0.0; LATENCY]);
        self.pending = pending;
        self.valid = valid.into_iter().map(|v| v == 1).collect();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::graph_nonlinear::{GraphShaper, Transfer};
    use serde_json::json;

    #[derive(Clone, Copy)]
    struct Note {
        start: usize,
        end: usize,
        amount: f32,
        id: usize,
    }
    fn input(note: Note, age: usize) -> f32 {
        ((age as f64 * (0.17 + note.id as f64 * 0.011)).sin() * 0.3) as f32
    }
    fn amplitude(note: Note, age: usize) -> f32 {
        (0.35 + ((age + note.id * 7) % 113) as f32 / 400.0)
            * if note.id.is_multiple_of(3) { -1.0 } else { 1.0 }
    }
    fn reference(notes: &[Note], frames: usize) -> Vec<f32> {
        let mut output = vec![0.0; frames];
        for (index, &note) in notes.iter().enumerate() {
            let end = notes
                .get(index + 1)
                .map_or(note.end, |next| note.end.min(next.start));
            let count = end - note.start;
            if note.amount == 0.0 {
                for age in 0..count {
                    output[note.start + LATENCY + age] = input(note, age) * amplitude(note, age);
                }
            } else {
                // Independent finite graph owner; it has no voice/pending rings.
                let mut graph = GraphShaper::new(Transfer::Saturate {
                    kind: SaturationKind::Soft,
                    amount: note.amount,
                })
                .unwrap();
                graph.set_input_end(Some(count)).unwrap();
                let mut left: Vec<f32> = (0..count + LATENCY)
                    .map(|age| if age < count { input(note, age) } else { 0.0 })
                    .collect();
                let mut right = left.clone();
                graph.process(&mut left, &mut right, 0).unwrap();
                for age in 0..count {
                    output[note.start + LATENCY + age] = left[LATENCY + age] * amplitude(note, age);
                }
            }
        }
        output
    }
    #[test]
    fn short_notes_and_rapid_reuse_preserve_every_finite_note_sample_and_restore() {
        for offset in [0, 1, 127, 511, 799, 800, 801] {
            let mut notes = Vec::new();
            let mut start = offset;
            for (id, length) in [1, 7, 17, 79, 799, 800, 801, 1307, 33, 2]
                .into_iter()
                .enumerate()
            {
                notes.push(Note {
                    start,
                    end: start + length + if id % 2 == 0 { 900 } else { 0 },
                    amount: if id % 4 == 0 { 0.0 } else { 0.8 },
                    id,
                });
                start += length + if id % 3 == 0 { 3 } else { 0 };
            }
            let frames = notes.iter().map(|note| note.end).max().unwrap() + LATENCY + 1;
            let expected = reference(&notes, frames);
            let mut state = VoiceOutput::new();
            let mut active: Option<Note> = None;
            for (frame, expected) in expected.into_iter().enumerate() {
                if [0, 1, 127, 799, 800, 801, 1777, 2400, 4096].contains(&frame)
                    || notes
                        .iter()
                        .any(|note| note.start == frame || note.end == frame)
                {
                    let saved = state.checkpoint().unwrap();
                    let mut restored = VoiceOutput::new();
                    restored
                        .restore(&saved, frame, active.map(|note| (note.start, note.amount)))
                        .unwrap();
                    assert_eq!(restored.checkpoint().unwrap(), saved);
                    state = restored;
                }
                if active.is_some_and(|note| note.end == frame) {
                    state.retire(frame).unwrap();
                    active = None;
                }
                if let Some(note) = notes.iter().find(|note| note.start == frame) {
                    state.start(frame, note.amount).unwrap();
                    active = Some(*note);
                }
                let authored = active.map(|note| {
                    (
                        input(note, frame - note.start),
                        amplitude(note, frame - note.start),
                    )
                });
                let actual = state.process(frame, authored).unwrap();
                assert_eq!(
                    actual.to_bits(),
                    expected.to_bits(),
                    "offset={offset} frame={frame}"
                );
            }
            assert!(state.valid.iter().all(|valid| !valid));
        }
    }
    #[test]
    fn malformed_voice_state_is_rejected_atomically_and_encoded_bound_covers_256_slots() {
        let mut state = VoiceOutput::new();
        state.start(0, 0.8).unwrap();
        for frame in 0..1301 {
            state
                .process(frame, Some(((frame as f32 * 0.17).sin(), 0.7)))
                .unwrap();
        }
        let good = state.checkpoint().unwrap();
        let bytes = serde_json::to_vec(&good).unwrap().len();
        assert!(bytes < STATE_BYTES_BOUND, "per-slot bytes={bytes}");
        assert!(bytes * 256 < 14 * 1024 * 1024);
        for mode in 0..10 {
            let mut bad = good.clone();
            match mode {
                0 => bad["frame"] = json!(1302),
                1 => bad["start"] = json!(1),
                2 => bad["amountBits"] = json!(0.5_f32.to_bits()),
                3 => bad["lastBits"] = json!(f32::INFINITY.to_bits()),
                4 => bad["amplitude"] = json!("AA=="),
                5 => bad["kernel"]["up"][0]["cursor"] = json!(99),
                6 => bad["valid"] = json!(encode(&vec![2; LATENCY])),
                7 => bad["pending"] = json!(pack(&vec![1.0; LATENCY])),
                8 => bad["dry"] = json!(pack(&vec![0.0; LATENCY])),
                _ => bad["extra"] = json!(true),
            }
            assert!(
                state.restore(&bad, 1301, Some((0, 0.8))).is_err(),
                "accepted mode {mode}"
            );
            assert_eq!(state.checkpoint().unwrap(), good);
        }
    }
}
