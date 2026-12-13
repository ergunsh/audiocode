//! Finite or causally continuing stereo graph shapers using the shared kernel.
use super::nonlinear::BatchWorkspace;
use super::nonlinear::{Curve, OversampledShaper};
use super::shaper::SaturationKind;
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const LATENCY: usize = 800;
const BATCH_FRAMES: usize = 32;
pub(crate) const SATURATION_BATCH_BYTES: usize = (BATCH_FRAMES * 32 * 3 + 2048)
    * std::mem::size_of::<[f64; 2]>()
    + BATCH_FRAMES * (std::mem::size_of::<Curve>() + std::mem::size_of::<[f64; 2]>())
    + 256;
struct GraphBatch {
    fir: BatchWorkspace,
    samples: [[f64; 2]; BATCH_FRAMES],
    curves: Vec<Curve>,
}
#[derive(Clone)]
pub(crate) enum Transfer {
    Saturate { kind: SaturationKind, amount: f32 },
    Clip { ceiling: f32, soft: bool },
}
impl Transfer {
    fn identity(&self) -> Value {
        match self {
            Self::Saturate { kind, amount } => {
                json!({"kind":format!("{kind:?}"),"amountBits":amount.to_bits()})
            }
            Self::Clip { ceiling, soft } => {
                json!({"kind":"clip","ceilingBits":ceiling.to_bits(),"soft":soft})
            }
        }
    }
    fn active(&self) -> bool {
        !matches!(self, Self::Saturate { amount, .. } if *amount == 0.0)
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    kind: String,
    version: String,
    transfer: Value,
    input_end: Option<usize>,
    frame: usize,
    last_bits: [u32; 2],
    kernels: [Value; 2],
}
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}

pub(crate) struct GraphShaper {
    transfer: Transfer,
    curve: Option<Curve>,
    kernels: Option<[OversampledShaper; 2]>,
    input_end: Option<usize>,
    cursor: usize,
    last: [f32; 2],
    batch: Option<GraphBatch>,
}
impl GraphShaper {
    pub(crate) fn prepared_state_bytes_bound(&self) -> usize {
        if self.kernels.is_some() {
            80 * 1024
                + if self.batch.is_some() {
                    SATURATION_BATCH_BYTES
                } else {
                    0
                }
        } else {
            0
        }
    }

    pub(crate) fn new(transfer: Transfer) -> Result<Self> {
        let curve = match transfer {
            Transfer::Saturate { kind, amount } => {
                if !amount.is_finite() || !(0.0..=1.0).contains(&amount) {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "graph saturation amount must be normalized",
                    ));
                }
                (amount > 0.0).then(|| Curve::new(kind, f64::from(amount)))
            }
            Transfer::Clip { ceiling, .. } => {
                if !ceiling.is_finite() || ceiling <= 0.0 {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "graph clip threshold must be finite and positive",
                    ));
                }
                None
            }
        };
        let kernels = transfer
            .active()
            .then(|| std::array::from_fn(|_| OversampledShaper::new(32)));
        let batch = curve.as_ref().map(|curve| GraphBatch {
            fir: BatchWorkspace::prepared(BATCH_FRAMES, 32),
            samples: [[0.0; 2]; BATCH_FRAMES],
            curves: vec![curve.clone(); BATCH_FRAMES],
        });
        Ok(Self {
            batch,
            transfer,
            curve,
            kernels,
            input_end: None,
            cursor: 0,
            last: [0.0; 2],
        })
    }
    pub(crate) fn initialize(&mut self, frame: usize) {
        if let Some(kernels) = &mut self.kernels {
            for kernel in kernels {
                kernel.reset();
            }
        }
        self.cursor = frame;
        self.last = [0.0; 2];
    }
    pub(crate) fn set_input_end(&mut self, end: Option<usize>) -> Result<()> {
        if self.cursor != 0 {
            return Err(invalid(
                "graph shaper extent must be prepared before execution",
            ));
        }
        if end.is_some_and(|end| end > i64::MAX as usize - LATENCY) {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "graph shaper extent is too large",
            ));
        }
        self.input_end = end;
        Ok(())
    }
    pub(crate) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frame: usize,
    ) -> Result<()> {
        if left.len() != right.len() {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "graph shaper requires stereo blocks",
            ));
        }
        let Some(kernels) = &mut self.kernels else {
            return Ok(());
        };
        if frame != self.cursor {
            return Err(EngineError::new(
                "INVALID_SESSION_RANGE",
                "graph shaper blocks must be contiguous",
            ));
        }
        let end = frame
            .checked_add(left.len())
            .filter(|end| *end <= i64::MAX as usize)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "graph shaper cursor is too large")
            })?;
        if let Some(batch) = &mut self.batch {
            let active = self.input_end.map_or(left.len(), |input_end| {
                (input_end + LATENCY).saturating_sub(frame).min(left.len())
            });
            let mut offset = 0;
            while offset < active {
                let limit = BATCH_FRAMES.min(active - offset);
                let mut count = 0;
                for index in 0..limit {
                    let absolute = frame + offset + index;
                    if self.input_end.is_none_or(|end| absolute < end) {
                        self.last = [left[offset + index], right[offset + index]];
                    }
                    if self.last.iter().any(|value| !value.is_finite()) {
                        break;
                    }
                    batch.samples[index] = self.last.map(f64::from);
                    count += 1;
                }
                OversampledShaper::process_stereo_batch(
                    kernels,
                    &mut batch.samples[..count],
                    &batch.curves[..count],
                    &mut batch.fir,
                );
                for index in 0..count {
                    let values = batch.samples[index].map(|value| value as f32);
                    if values.iter().any(|value| !value.is_finite()) {
                        return Err(EngineError::new(
                            "NON_FINITE_AUDIO",
                            "graph shaper output exceeds finite PCM",
                        ));
                    }
                    let values = if frame + offset + index >= LATENCY {
                        values
                    } else {
                        [0.0; 2]
                    };
                    left[offset + index] = values[0];
                    right[offset + index] = values[1];
                }
                if count < limit {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "graph shaper input must be finite",
                    ));
                }
                offset += count;
            }
            left[active..].fill(0.0);
            right[active..].fill(0.0);
            self.cursor = end;
            return Ok(());
        }
        for offset in 0..left.len() {
            let absolute = frame + offset;
            if self.input_end.is_some_and(|end| absolute >= end + LATENCY) {
                left[offset] = 0.0;
                right[offset] = 0.0;
                continue;
            }
            if self.input_end.is_none_or(|end| absolute < end) {
                self.last = [left[offset], right[offset]];
            }
            if self.last.iter().any(|value| !value.is_finite()) {
                return Err(EngineError::new(
                    "NON_FINITE_AUDIO",
                    "graph shaper input must be finite",
                ));
            }
            let mut output = [0.0; 2];
            for channel in 0..2 {
                output[channel] =
                    kernels[channel].process(f64::from(self.last[channel]), |sample| {
                        match &self.transfer {
                            Transfer::Saturate { .. } => self
                                .curve
                                .as_ref()
                                .expect("active saturation has a curve")
                                .shape(sample),
                            Transfer::Clip { ceiling, soft } => {
                                let ceiling = f64::from(*ceiling);
                                if *soft {
                                    (sample / ceiling).tanh() * ceiling
                                } else {
                                    sample.clamp(-ceiling, ceiling)
                                }
                            }
                        }
                    }) as f32;
                if !output[channel].is_finite() {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "graph shaper output exceeds finite PCM",
                    ));
                }
            }
            left[offset] = if absolute >= LATENCY { output[0] } else { 0.0 };
            right[offset] = if absolute >= LATENCY { output[1] } else { 0.0 };
        }
        self.cursor = end;
        Ok(())
    }
    #[cfg(test)]
    fn process_scalar(&mut self, left: &mut [f32], right: &mut [f32], frame: usize) -> Result<()> {
        if left.len() != right.len() {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "graph shaper requires stereo blocks",
            ));
        }
        let Some(kernels) = &mut self.kernels else {
            return Ok(());
        };
        if frame != self.cursor {
            return Err(EngineError::new(
                "INVALID_SESSION_RANGE",
                "graph shaper blocks must be contiguous",
            ));
        }
        let end = frame
            .checked_add(left.len())
            .filter(|end| *end <= i64::MAX as usize)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "graph shaper cursor is too large")
            })?;
        for offset in 0..left.len() {
            let absolute = frame + offset;
            if self.input_end.is_some_and(|end| absolute >= end + LATENCY) {
                left[offset] = 0.0;
                right[offset] = 0.0;
                continue;
            }
            if self.input_end.is_none_or(|end| absolute < end) {
                self.last = [left[offset], right[offset]];
            }
            if self.last.iter().any(|value| !value.is_finite()) {
                return Err(EngineError::new(
                    "NON_FINITE_AUDIO",
                    "graph shaper input must be finite",
                ));
            }
            let mut output = [0.0; 2];
            for channel in 0..2 {
                output[channel] =
                    kernels[channel].process(f64::from(self.last[channel]), |sample| {
                        match &self.transfer {
                            Transfer::Saturate { .. } => self
                                .curve
                                .as_ref()
                                .expect("active saturation has a curve")
                                .shape(sample),
                            Transfer::Clip { ceiling, soft } => {
                                let ceiling = f64::from(*ceiling);
                                if *soft {
                                    (sample / ceiling).tanh() * ceiling
                                } else {
                                    sample.clamp(-ceiling, ceiling)
                                }
                            }
                        }
                    }) as f32;
                if !output[channel].is_finite() {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "graph shaper output exceeds finite PCM",
                    ));
                }
            }
            left[offset] = if absolute >= LATENCY { output[0] } else { 0.0 };
            right[offset] = if absolute >= LATENCY { output[1] } else { 0.0 };
        }
        self.cursor = end;
        Ok(())
    }
    pub(crate) fn checkpoint(&self, frame: usize) -> Result<Option<Value>> {
        let Some(kernels) = &self.kernels else {
            return Ok(None);
        };
        if frame != self.cursor {
            return Err(invalid(
                "graph shaper checkpoint cursor differs from execution",
            ));
        }
        Ok(Some(serde_json::to_value(Checkpoint {
            kind: "graph-nonlinear".into(),
            version: "1".into(),
            transfer: self.transfer.identity(),
            input_end: self.input_end,
            frame,
            last_bits: self.last.map(f32::to_bits),
            kernels: kernels.each_ref().map(|kernel| kernel.compact_checkpoint()),
        })?))
    }
    pub(crate) fn restore(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: Checkpoint = serde_json::from_value(value.clone())
            .map_err(|_| invalid("graph shaper state is malformed"))?;
        if self.kernels.is_none()
            || state.kind != "graph-nonlinear"
            || state.version != "1"
            || state.transfer != self.transfer.identity()
            || state.input_end != self.input_end
            || state.frame != frame
            || frame > i64::MAX as usize
        {
            return Err(invalid(
                "graph shaper configuration or progress is incompatible",
            ));
        }
        let consumed = self.input_end.map_or(frame, |end| frame.min(end + LATENCY));
        let last = state.last_bits.map(f32::from_bits);
        if last.iter().any(|value| !value.is_finite())
            || (frame == 0 || self.input_end == Some(0)) && state.last_bits != [0; 2]
        {
            return Err(invalid("graph shaper input history is invalid"));
        }
        let mut kernels = self
            .kernels
            .as_ref()
            .expect("active kernel was checked")
            .clone();
        for channel in 0..2 {
            kernels[channel].restore_compact_checkpoint(&state.kernels[channel], consumed)?;
            if kernels[channel].last_input().to_bits() != f64::from(last[channel]).to_bits() {
                return Err(invalid("graph shaper kernel and finite-end input disagree"));
            }
        }
        self.kernels = Some(kernels);
        self.last = last;
        self.cursor = frame;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn shaper(end: Option<usize>) -> GraphShaper {
        let mut state = GraphShaper::new(Transfer::Saturate {
            kind: SaturationKind::Soft,
            amount: 0.8,
        })
        .unwrap();
        state.set_input_end(end).unwrap();
        state
    }
    fn advance(
        state: &mut GraphShaper,
        start: usize,
        end: usize,
        source_end: usize,
    ) -> Vec<[u32; 2]> {
        let mut result = Vec::new();
        let mut frame = start;
        while frame < end {
            let frames = (end - frame).min([1, 127, 511, 17][frame % 4]);
            let mut left = (frame..frame + frames)
                .map(|n| {
                    if n < source_end {
                        ((n % 31) as f32 - 15.0) / 32.0
                    } else {
                        0.0
                    }
                })
                .collect::<Vec<_>>();
            let mut right = left.iter().map(|x| -*x * 0.5).collect::<Vec<_>>();
            state.process(&mut left, &mut right, frame).unwrap();
            result.extend(
                left.iter()
                    .zip(right)
                    .map(|(a, b)| [a.to_bits(), b.to_bits()]),
            );
            frame += frames;
        }
        result
    }
    #[test]
    fn graph_saturation_batches_preserve_scalar_pcm_and_complete_states() {
        for kind in [
            SaturationKind::Soft,
            SaturationKind::Tape,
            SaturationKind::Tube,
            SaturationKind::Transistor,
            SaturationKind::Fold,
        ] {
            for end in [Some(0), Some(17), Some(801), None] {
                let transfer = Transfer::Saturate { kind, amount: 0.67 };
                let mut batch = GraphShaper::new(transfer.clone()).unwrap();
                let mut scalar = GraphShaper::new(transfer.clone()).unwrap();
                batch.set_input_end(end).unwrap();
                scalar.set_input_end(end).unwrap();
                let mut frame = 0;
                for count in [1, 17, 32, 131, 617, 1, 811] {
                    let mut left = (frame..frame + count)
                        .map(|i| match i % 7 {
                            0 => -0.0,
                            1 => f32::from_bits(1),
                            _ => (i as f32 * 0.37).sin() * 0.71,
                        })
                        .collect::<Vec<_>>();
                    let mut right = left.iter().map(|v| -*v * 0.73).collect::<Vec<_>>();
                    let (mut expected_left, mut expected_right) = (left.clone(), right.clone());
                    batch.process(&mut left, &mut right, frame).unwrap();
                    scalar
                        .process_scalar(&mut expected_left, &mut expected_right, frame)
                        .unwrap();
                    frame += count;
                    assert_eq!(
                        left.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                        expected_left
                            .iter()
                            .map(|v| v.to_bits())
                            .collect::<Vec<_>>()
                    );
                    assert_eq!(
                        right.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                        expected_right
                            .iter()
                            .map(|v| v.to_bits())
                            .collect::<Vec<_>>()
                    );
                    assert_eq!(
                        batch.checkpoint(frame).unwrap(),
                        scalar.checkpoint(frame).unwrap()
                    );
                    let checkpoint = batch.checkpoint(frame).unwrap().unwrap();
                    let mut restored = GraphShaper::new(transfer.clone()).unwrap();
                    restored.set_input_end(end).unwrap();
                    restored.restore(&checkpoint, frame).unwrap();
                    batch = restored;
                }
            }
        }
    }

    #[test]
    fn prepared_graph_shaper_initialization_discards_history_and_retains_extent() {
        let mut used = shaper(Some(48_000 * 200));
        advance(&mut used, 0, 1500, 1500);
        for anchor in [0, 17, 48_000 * 90] {
            used.initialize(anchor);
            let mut fresh = shaper(Some(48_000 * 200));
            fresh.initialize(anchor);
            assert_eq!(
                advance(&mut used, anchor, anchor + 1701, usize::MAX),
                advance(&mut fresh, anchor, anchor + 1701, usize::MAX)
            );
            assert_eq!(used.input_end, Some(48_000 * 200));
        }
    }
    #[test]
    fn finite_dc_keeps_every_authored_frame_and_has_no_appended_tail() {
        for frames in [1, 17, 801] {
            let mut state = shaper(Some(frames));
            let mut left = vec![0.15_f32; frames + LATENCY + 13];
            let mut right = vec![-0.3_f32; left.len()];
            state.process(&mut left, &mut right, 0).unwrap();
            let drive = f64::from(0.8_f32) * 12.0;
            for (channel, input) in [(&left, 0.15_f32), (&right, -0.3_f32)] {
                let expected = ((f64::from(input) * drive).tanh() / drive.tanh()) as f32;
                assert!(channel[..LATENCY].iter().all(|x| *x == 0.0));
                assert!(
                    channel[LATENCY..LATENCY + frames]
                        .iter()
                        .all(|x| *x == expected)
                );
                assert!(channel[LATENCY + frames..].iter().all(|x| *x == 0.0));
            }
        }
    }
    #[test]
    fn finite_and_continuing_states_restore_across_latency_and_end() {
        for end in [Some(17), Some(801), None] {
            for frame in [0, 1, 799, 800, 801, 1500, 1601, 4096] {
                let mut state = shaper(end);
                advance(&mut state, 0, frame, 801);
                let checkpoint = state.checkpoint(frame).unwrap().unwrap();
                let expected = advance(&mut state, frame, frame + 83, 801);
                let mut restored = shaper(end);
                restored.restore(&checkpoint, frame).unwrap();
                assert_eq!(advance(&mut restored, frame, frame + 83, 801), expected);
            }
        }
    }
    #[test]
    fn bypass_preserves_signed_zero_subnormal_and_large_finite_bits_without_state() {
        let mut state = GraphShaper::new(Transfer::Saturate {
            kind: SaturationKind::Tube,
            amount: 0.0,
        })
        .unwrap();
        let mut left = vec![0.0, -0.0, f32::from_bits(1), f32::MIN, f32::MAX];
        let mut right = left.clone();
        let expected = left.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
        state.process(&mut left, &mut right, 0).unwrap();
        assert_eq!(
            left.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            expected
        );
        assert_eq!(
            right.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            expected
        );
        assert!(state.checkpoint(5).unwrap().is_none());
    }
    #[test]
    fn restore_rejects_mismatched_extent_transfer_frame_and_last_input() {
        let mut source = shaper(Some(17));
        advance(&mut source, 0, 801, 17);
        let good = source.checkpoint(801).unwrap().unwrap();
        for mode in 0..5 {
            let mut bad = good.clone();
            match mode {
                0 => bad["inputEnd"] = json!(18),
                1 => bad["frame"] = json!(800),
                2 => bad["transfer"]["amountBits"] = json!(0.5_f32.to_bits()),
                3 => bad["lastBits"][0] = json!(0),
                _ => bad["extra"] = json!(1),
            }
            let mut state = shaper(Some(17));
            assert!(state.restore(&bad, 801).is_err());
            assert_eq!(
                state.checkpoint(0).unwrap(),
                shaper(Some(17)).checkpoint(0).unwrap()
            );
        }
    }
}
