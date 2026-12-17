//! Shared state-owning nonlinear oversampling.
//! Half-band interpolation and decimation preserve finite DC endpoints while
//! providing one exact 800-frame algorithmic delay for both processing factors.
use crate::dsp::shaper::SaturationKind as Kind;
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, OnceLock};
mod batch;
pub(super) use batch::BatchWorkspace;
fn i0(x: f64) -> f64 {
    let z = x * x / 4.0;
    let (mut term, mut sum) = (1.0, 1.0);
    for k in 1..80 {
        term *= z / (k * k) as f64;
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}
fn make_weights(radius: usize) -> Arc<[f64]> {
    let mut w = Vec::with_capacity(radius * 2);
    let denom = i0(14.0);
    for k in 0..radius * 2 {
        let x = k as f64 + 0.5 - radius as f64;
        let sinc = (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x);
        let window = i0(14.0 * (1.0 - (x / radius as f64).powi(2)).max(0.0).sqrt()) / denom;
        w.push(sinc * window)
    }
    let sum: f64 = w.iter().sum();
    for x in &mut w {
        *x /= sum
    }
    w.into()
}
fn odd_weights(radius: usize) -> Arc<[f64]> {
    static R16: OnceLock<Arc<[f64]>> = OnceLock::new();
    static R32: OnceLock<Arc<[f64]>> = OnceLock::new();
    static R256: OnceLock<Arc<[f64]>> = OnceLock::new();
    static R512: OnceLock<Arc<[f64]>> = OnceLock::new();
    let cell = match radius {
        16 => &R16,
        32 => &R32,
        256 => &R256,
        512 => &R512,
        _ => panic!("unsupported nonlinear filter radius"),
    };
    cell.get_or_init(|| make_weights(radius)).clone()
}
#[derive(Clone)]
struct History {
    values: Vec<f64>,
    length: usize,
    cursor: usize,
    initialized: bool,
}
impl History {
    fn new(length: usize) -> Self {
        Self {
            values: vec![0.0; length * 2],
            length,
            cursor: 0,
            initialized: false,
        }
    }
    fn push(&mut self, value: f64) {
        if !self.initialized {
            self.values.fill(value);
            self.initialized = true
        }
        self.cursor += 1;
        if self.cursor == self.length {
            self.cursor = 0;
        }
        self.values[self.cursor] = value;
        self.values[self.cursor + self.length] = value;
    }
    fn lag(&self, lag: usize) -> f64 {
        self.values[self.cursor + self.length - lag]
    }
    fn recent(&self, count: usize) -> &[f64] {
        let end = self.cursor + self.length + 1;
        &self.values[end - count..end]
    }
}
#[derive(Clone)]
struct Up {
    radius: usize,
    weights: Arc<[f64]>,
    history: History,
}
impl Up {
    fn new(radius: usize) -> Self {
        Self {
            radius,
            weights: odd_weights(radius),
            history: History::new(radius * 2 + 1),
        }
    }
    fn process(&mut self, x: f64) -> [f64; 2] {
        self.history.push(x);
        let mut odd = 0.0;
        // The duplicated ring exposes both symmetric halves as slices. Keep
        // the original tap/addition order while proving bounds once per half,
        // instead of rechecking three indexed loads for every coefficient.
        let (older, newer) = self.history.recent(self.radius * 2).split_at(self.radius);
        for ((&weight, &new), &old) in self.weights[..self.radius]
            .iter()
            .zip(newer.iter().rev())
            .zip(older)
        {
            odd += weight * (new + old);
        }
        [self.history.lag(self.radius), odd]
    }

    fn process_stereo(left: &mut Self, right: &mut Self, input: [f64; 2]) -> [[f64; 2]; 2] {
        debug_assert_eq!(left.radius, right.radius);
        left.history.push(input[0]);
        right.history.push(input[1]);
        let radius = left.radius;
        let (left_old, left_new) = left.history.recent(radius * 2).split_at(radius);
        let (right_old, right_new) = right.history.recent(radius * 2).split_at(radius);
        let mut odd = [0.0; 2];
        // Independent channel accumulators expose parallel arithmetic without
        // reassociating the sum of taps within either channel.
        for ((((&weight, &ln), &lo), &rn), &ro) in left.weights[..radius]
            .iter()
            .zip(left_new.iter().rev())
            .zip(left_old)
            .zip(right_new.iter().rev())
            .zip(right_old)
        {
            odd[0] += weight * (ln + lo);
            odd[1] += weight * (rn + ro);
        }
        [[left.history.lag(radius), right.history.lag(radius)], odd]
    }
}
#[derive(Clone)]
struct Down {
    radius: usize,
    weights: Arc<[f64]>,
    history: History,
}
impl Down {
    fn new(radius: usize) -> Self {
        Self {
            radius,
            weights: odd_weights(radius),
            history: History::new(radius * 4 + 1),
        }
    }
    fn process(&mut self, pair: [f64; 2]) -> f64 {
        self.history.push(pair[0]);
        let mut output = self.history.lag(self.radius * 2);
        let (older, newer) = self
            .history
            .recent(self.radius * 4)
            .split_at(self.radius * 2);
        for ((&weight, new), old) in self.weights[..self.radius]
            .iter()
            .zip(newer.as_chunks::<2>().0.iter().rev())
            .zip(older.as_chunks::<2>().0)
        {
            output += weight * (new[0] + old[0]);
        }
        self.history.push(pair[1]);
        output * 0.5
    }

    fn process_stereo(left: &mut Self, right: &mut Self, input: [[f64; 2]; 2]) -> [f64; 2] {
        debug_assert_eq!(left.radius, right.radius);
        left.history.push(input[0][0]);
        right.history.push(input[0][1]);
        let radius = left.radius;
        let mut output = [left.history.lag(radius * 2), right.history.lag(radius * 2)];
        let (left_old, left_new) = left.history.recent(radius * 4).split_at(radius * 2);
        let (right_old, right_new) = right.history.recent(radius * 4).split_at(radius * 2);
        for ((((&weight, ln), lo), rn), ro) in left.weights[..radius]
            .iter()
            .zip(left_new.as_chunks::<2>().0.iter().rev())
            .zip(left_old.as_chunks::<2>().0)
            .zip(right_new.as_chunks::<2>().0.iter().rev())
            .zip(right_old.as_chunks::<2>().0)
        {
            output[0] += weight * (ln[0] + lo[0]);
            output[1] += weight * (rn[0] + ro[0]);
        }
        left.history.push(input[1][0]);
        right.history.push(input[1][1]);
        output.map(|value| value * 0.5)
    }
}
#[derive(Clone)]
pub(crate) struct OversampledShaper {
    up: Vec<Up>,
    down: Vec<Down>,
    factor: usize,
    frames: usize,
    scratch_a: Vec<f64>,
    scratch_b: Vec<f64>,
}
impl OversampledShaper {
    pub(crate) fn new(factor: usize) -> Self {
        let stages = factor.ilog2() as usize;
        assert!(matches!(factor, 32 | 512));
        Self {
            factor,
            frames: 0,
            scratch_a: vec![0.0; factor],
            scratch_b: vec![0.0; factor],
            up: (0..stages)
                .map(|i| {
                    Up::new(if i == 0 {
                        256
                    } else if i + 1 == stages {
                        32
                    } else {
                        16
                    })
                })
                .collect(),
            down: (0..stages)
                .map(|i| {
                    Down::new(if i + 1 == stages {
                        512
                    } else if i == 0 {
                        32
                    } else {
                        16
                    })
                })
                .collect(),
        }
    }
    pub(crate) fn shaping_latency(&self) -> usize {
        let up: f64 = self
            .up
            .iter()
            .enumerate()
            .map(|(i, s)| s.radius as f64 / (1usize << i) as f64)
            .sum();
        assert_eq!(up.fract(), 0.0);
        up as usize
    }
    pub(crate) fn latency(&self) -> usize {
        let up = self.shaping_latency() as f64;
        let down: f64 = self
            .down
            .iter()
            .enumerate()
            .map(|(i, s)| s.radius as f64 / (self.factor >> (i + 1)) as f64)
            .sum();
        assert_eq!((up + down).fract(), 0.0);
        (up + down) as usize
    }
    pub(crate) fn process(&mut self, input: f64, curve: impl Fn(f64) -> f64) -> f64 {
        let (mut a, mut b) = (&mut self.scratch_a, &mut self.scratch_b);
        a[0] = input;
        let mut count = 1;
        for stage in &mut self.up {
            for i in 0..count {
                let pair = stage.process(a[i]);
                b[i * 2] = pair[0];
                b[i * 2 + 1] = pair[1]
            }
            count *= 2;
            std::mem::swap(&mut a, &mut b)
        }
        for sample in &mut a[..count] {
            *sample = curve(*sample)
        }
        for stage in &mut self.down {
            for i in 0..count / 2 {
                b[i] = stage.process([a[i * 2], a[i * 2 + 1]])
            }
            count /= 2;
            std::mem::swap(&mut a, &mut b)
        }
        self.frames += 1;
        a[0]
    }

    #[cfg(test)]
    pub(super) fn reconstruction_frames(&self) -> usize {
        // Sum the complete history supports through the multirate cascade,
        // with inclusive endpoint/phase padding. This includes stored slots
        // that are older than the last sample needed for immediate output.
        self.latency() * 2 + 2
    }

    #[cfg(test)]
    /// Temporary worker state only. The caller must process at least
    /// reconstruction_frames() actual inputs before using output or state.
    pub(super) fn discard_history_at(&mut self, frames: usize) {
        self.frames = frames;
        for (i, stage) in self.up.iter_mut().enumerate() {
            let pushes = frames as u128 * (1_u128 << i);
            stage.history.values.fill(0.0);
            stage.history.cursor = (pushes % stage.history.length as u128) as usize;
            stage.history.initialized = pushes > 0;
        }
        for (i, stage) in self.down.iter_mut().enumerate() {
            let pushes = frames as u128 * (self.factor >> i) as u128;
            stage.history.values.fill(0.0);
            stage.history.cursor = (pushes % stage.history.length as u128) as usize;
            stage.history.initialized = pushes > 0;
        }
    }

    pub(crate) fn process_stereo(
        kernels: &mut [Self; 2],
        input: [f64; 2],
        curve: impl Fn(f64) -> f64,
    ) -> [f64; 2] {
        let [left, right] = kernels;
        if left.factor != right.factor {
            return [
                left.process(input[0], &curve),
                right.process(input[1], curve),
            ];
        }
        let (mut la, mut lb) = (&mut left.scratch_a, &mut left.scratch_b);
        let (mut ra, mut rb) = (&mut right.scratch_a, &mut right.scratch_b);
        la[0] = input[0];
        ra[0] = input[1];
        let mut count = 1;
        for (left, right) in left.up.iter_mut().zip(&mut right.up) {
            for i in 0..count {
                let [even, odd] = Up::process_stereo(left, right, [la[i], ra[i]]);
                lb[i * 2] = even[0];
                rb[i * 2] = even[1];
                lb[i * 2 + 1] = odd[0];
                rb[i * 2 + 1] = odd[1];
            }
            count *= 2;
            std::mem::swap(&mut la, &mut lb);
            std::mem::swap(&mut ra, &mut rb);
        }
        for (left, right) in la[..count].iter_mut().zip(&mut ra[..count]) {
            *left = curve(*left);
            *right = curve(*right);
        }
        for (left, right) in left.down.iter_mut().zip(&mut right.down) {
            for i in 0..count / 2 {
                let output = Down::process_stereo(
                    left,
                    right,
                    [[la[i * 2], ra[i * 2]], [la[i * 2 + 1], ra[i * 2 + 1]]],
                );
                lb[i] = output[0];
                rb[i] = output[1];
            }
            count /= 2;
            std::mem::swap(&mut la, &mut lb);
            std::mem::swap(&mut ra, &mut rb);
        }
        left.frames += 1;
        right.frames += 1;
        [la[0], ra[0]]
    }
}

const KERNEL_VERSION: &str = "halfband-kaiser14-up256-down512-middle16-top32-v1";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryCheckpoint<Bits = Vec<u64>> {
    cursor: usize,
    initialized: bool,
    sample_bits: Bits,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KernelCheckpoint<History = HistoryCheckpoint> {
    kind: String,
    version: String,
    factor: usize,
    frames: usize,
    latency_frames: usize,
    up: Vec<History>,
    down: Vec<History>,
}
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}
impl History {
    #[cfg(test)]
    fn checkpoint(&self) -> HistoryCheckpoint {
        HistoryCheckpoint {
            cursor: self.cursor,
            initialized: self.initialized,
            sample_bits: self.values[..self.length]
                .iter()
                .map(|x| x.to_bits())
                .collect(),
        }
    }
    fn restore(&mut self, state: HistoryCheckpoint, pushes: u128) -> Result<()> {
        if state.cursor != (pushes % self.length as u128) as usize
            || state.initialized != (pushes > 0)
            || state.sample_bits.len() != self.length
        {
            return Err(invalid(
                "nonlinear history topology or progress is incompatible",
            ));
        }
        if state.sample_bits.iter().any(|bits| {
            let x = f64::from_bits(*bits);
            !x.is_finite() || x.abs() > 1e50 || (!state.initialized && *bits != 0)
        }) {
            return Err(invalid("nonlinear history contains invalid sample state"));
        }
        for (i, bits) in state.sample_bits.into_iter().enumerate() {
            let x = f64::from_bits(bits);
            self.values[i] = x;
            self.values[i + self.length] = x
        }
        self.cursor = state.cursor;
        self.initialized = state.initialized;
        Ok(())
    }
}
impl OversampledShaper {
    #[cfg(test)]
    pub(crate) fn checkpoint(&self) -> Value {
        serde_json::to_value(KernelCheckpoint {
            kind: "nonlinear-kernel".into(),
            version: KERNEL_VERSION.into(),
            factor: self.factor,
            frames: self.frames,
            latency_frames: self.latency(),
            up: self.up.iter().map(|x| x.history.checkpoint()).collect(),
            down: self.down.iter().map(|x| x.history.checkpoint()).collect(),
        })
        .expect("integer-only nonlinear state serializes")
    }
    #[cfg(test)]
    pub(crate) fn restore_checkpoint(
        &mut self,
        state: &Value,
        expected_frame: usize,
    ) -> Result<()> {
        let state: KernelCheckpoint = serde_json::from_value(state.clone())
            .map_err(|_| invalid("nonlinear kernel state is malformed"))?;
        self.restore_state(state, expected_frame)
    }
    fn restore_state(&mut self, state: KernelCheckpoint, expected_frame: usize) -> Result<()> {
        if state.kind != "nonlinear-kernel"
            || state.version != KERNEL_VERSION
            || state.factor != self.factor
            || state.frames != expected_frame
            || state.frames > i64::MAX as usize
            || state.latency_frames != self.latency()
            || state.up.len() != self.up.len()
            || state.down.len() != self.down.len()
        {
            return Err(invalid(
                "nonlinear kernel configuration or progress is incompatible",
            ));
        }
        let mut next = self.clone();
        for (i, (stage, history)) in next.up.iter_mut().zip(state.up).enumerate() {
            stage
                .history
                .restore(history, state.frames as u128 * (1u128 << i))?
        }
        for (i, (stage, history)) in next.down.iter_mut().zip(state.down).enumerate() {
            stage
                .history
                .restore(history, state.frames as u128 * (self.factor >> i) as u128)?
        }
        next.frames = state.frames;
        *self = next;
        Ok(())
    }
    /// Compact histories share the same topology/progress/sample validation as
    /// the established effect format. The effect serialization stays unchanged.
    pub(crate) fn reset(&mut self) {
        self.frames = 0;
        for history in self
            .up
            .iter_mut()
            .map(|stage| &mut stage.history)
            .chain(self.down.iter_mut().map(|stage| &mut stage.history))
        {
            history.values.fill(0.0);
            history.cursor = 0;
            history.initialized = false;
        }
        // Every scratch position is overwritten before it is read.
    }
    pub(crate) fn compact_checkpoint(&self) -> Value {
        let pack = |history: &History| HistoryCheckpoint {
            cursor: history.cursor,
            initialized: history.initialized,
            sample_bits: super::state_encoding::encode(
                &history.values[..history.length]
                    .iter()
                    .flat_map(|value| value.to_bits().to_le_bytes())
                    .collect::<Vec<_>>(),
            ),
        };
        serde_json::to_value(KernelCheckpoint {
            kind: "nonlinear-kernel-packed-le64".into(),
            version: KERNEL_VERSION.into(),
            factor: self.factor,
            frames: self.frames,
            latency_frames: self.latency(),
            up: self.up.iter().map(|stage| pack(&stage.history)).collect(),
            down: self.down.iter().map(|stage| pack(&stage.history)).collect(),
        })
        .expect("packed integer-only nonlinear state serializes")
    }
    pub(crate) fn restore_compact_checkpoint(
        &mut self,
        value: &Value,
        expected_frame: usize,
    ) -> Result<()> {
        let state: KernelCheckpoint<HistoryCheckpoint<String>> =
            serde_json::from_value(value.clone())
                .map_err(|_| invalid("packed nonlinear kernel state is malformed"))?;
        if state.kind != "nonlinear-kernel-packed-le64"
            || state.up.len() != self.up.len()
            || state.down.len() != self.down.len()
        {
            return Err(invalid("packed nonlinear kernel topology is incompatible"));
        }
        let unpack = |state: HistoryCheckpoint<String>,
                      length: usize|
         -> Result<HistoryCheckpoint> {
            let bytes = super::state_encoding::decode(&state.sample_bits, length * 8)?;
            Ok(HistoryCheckpoint {
                cursor: state.cursor,
                initialized: state.initialized,
                sample_bits: bytes
                    .chunks_exact(8)
                    .map(|word| u64::from_le_bytes(word.try_into().expect("decoded word extent")))
                    .collect(),
            })
        };
        let decoded = KernelCheckpoint {
            kind: "nonlinear-kernel".into(),
            version: state.version,
            factor: state.factor,
            frames: state.frames,
            latency_frames: state.latency_frames,
            up: state
                .up
                .into_iter()
                .zip(&self.up)
                .map(|(state, stage)| unpack(state, stage.history.length))
                .collect::<Result<_>>()?,
            down: state
                .down
                .into_iter()
                .zip(&self.down)
                .map(|(state, stage)| unpack(state, stage.history.length))
                .collect::<Result<_>>()?,
        };
        self.restore_state(decoded, expected_frame)
    }
    pub(crate) fn last_input(&self) -> f64 {
        if self.frames == 0 {
            0.0
        } else {
            self.up[0].history.lag(0)
        }
    }
    #[cfg(test)]
    fn state_sample_count(&self) -> usize {
        self.up.iter().map(|x| x.history.length).sum::<usize>()
            + self.down.iter().map(|x| x.history.length).sum::<usize>()
    }
}
fn stable_tanh(x: f64, drive: f64, denominator: f64) -> f64 {
    let z = x * drive;
    if drive < 1e-4 && z.abs() < 1e-4 {
        let ratio = |v: f64| 1.0 - v * v / 3.0 + 2.0 * v.powi(4) / 15.0;
        x * ratio(z) / ratio(drive)
    } else {
        z.tanh() / denominator
    }
}
fn stable_atan(x: f64, drive: f64, denominator: f64) -> f64 {
    let z = x * drive;
    if drive < 1e-4 && z.abs() < 1e-4 {
        let ratio = |v: f64| 1.0 - v * v / 3.0 + v.powi(4) / 5.0;
        x * ratio(z) / ratio(drive)
    } else {
        z.atan() / denominator
    }
}
#[derive(Clone)]
pub(crate) struct Curve {
    kind: Kind,
    drive: f64,
    denominator: f64,
    negative_denominator: f64,
}
impl Curve {
    pub(crate) fn new(kind: Kind, amount: f64) -> Self {
        let drive = amount * 12.0;
        let denominator = if kind == Kind::Tape {
            drive.atan()
        } else {
            drive.tanh()
        };
        Self {
            kind,
            drive,
            denominator,
            negative_denominator: (drive * 0.6).tanh(),
        }
    }
    pub(crate) fn shape(&self, x: f64) -> f64 {
        match self.kind {
            Kind::Soft => stable_tanh(x, self.drive, self.denominator),
            Kind::Tape => stable_atan(x, self.drive, self.denominator),
            Kind::Tube => {
                if x < 0.0 {
                    stable_tanh(x, self.drive * 0.6, self.negative_denominator)
                } else {
                    stable_tanh(x, self.drive, self.denominator)
                }
            }
            Kind::Transistor => x * (1.0 + self.drive) / (1.0 + self.drive * x.abs()),
            Kind::Fold => {
                let p = (x.abs() * (1.0 + self.drive)).rem_euclid(4.0);
                x.signum()
                    * if p <= 1.0 {
                        p
                    } else if p <= 3.0 {
                        2.0 - p
                    } else {
                        p - 4.0
                    }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn curve(x: f64) -> f64 {
        (x * 9.6).tanh() / 9.6_f64.tanh()
    }
    #[test]
    fn symmetric_fir_slices_match_direct_finite_history_bits() {
        let mut random = 137_u32;
        let samples: Vec<f64> = (0..4200)
            .map(|_| {
                random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                random as f64 / u32::MAX as f64 * 1.6 - 0.8
            })
            .collect();
        for radius in [16, 32, 256, 512] {
            let mut up = Up::new(radius);
            let mut down = Down::new(radius);
            for n in 0_usize..2100 {
                let lag = |k: usize| samples[n.saturating_sub(k)];
                let mut odd = 0.0;
                for k in 0..radius {
                    odd += up.weights[k] * (lag(k) + lag(radius * 2 - 1 - k));
                }
                let actual = up.process(samples[n]);
                assert_eq!(
                    actual.map(f64::to_bits),
                    [lag(radius), odd].map(f64::to_bits)
                );
                let lag = |k: usize| samples[(n * 2).saturating_sub(k)];
                let mut expected = lag(radius * 2);
                for k in 0..radius {
                    expected += down.weights[k] * (lag(k * 2 + 1) + lag(radius * 4 - k * 2 - 1));
                }
                assert_eq!(
                    down.process([samples[n * 2], samples[n * 2 + 1]]).to_bits(),
                    (expected * 0.5).to_bits()
                );
                assert_eq!(up.history.cursor, (n + 1) % up.history.length);
                assert_eq!(down.history.cursor, (n + 1) * 2 % down.history.length);
            }
        }
    }

    #[test]
    fn stereo_kernel_preserves_scalar_output_and_complete_state() {
        for (factor, kind) in [
            (32, Kind::Soft),
            (32, Kind::Tape),
            (32, Kind::Tube),
            (32, Kind::Transistor),
            (512, Kind::Fold),
        ] {
            let mut scalar = [
                OversampledShaper::new(factor),
                OversampledShaper::new(factor),
            ];
            let mut paired = scalar.clone();
            let mut random = 137_u32;
            for n in 0..2111 {
                let input = std::array::from_fn(|_| {
                    random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    random as f64 / u32::MAX as f64 * 2.4 - 1.2
                });
                let curve = Curve::new(kind, (n % 137) as f64 / 136.0);
                let expected = [
                    scalar[0].process(input[0], |x| curve.shape(x)),
                    scalar[1].process(input[1], |x| curve.shape(x)),
                ];
                let actual =
                    OversampledShaper::process_stereo(&mut paired, input, |x| curve.shape(x));
                assert_eq!(
                    actual.map(f64::to_bits),
                    expected.map(f64::to_bits),
                    "factor={factor}, frame={n}"
                );
                if [0, 1, 511, 800, 1003, 2110].contains(&n) {
                    for channel in 0..2 {
                        assert_eq!(paired[channel].checkpoint(), scalar[channel].checkpoint());
                    }
                }
                if n == 1003 {
                    for channel in 0..2 {
                        let state = scalar[channel].checkpoint();
                        paired[channel] = OversampledShaper::new(factor);
                        paired[channel].restore_checkpoint(&state, n + 1).unwrap();
                    }
                }
            }
        }
        let mut scalar = [OversampledShaper::new(32), OversampledShaper::new(512)];
        let mut paired = scalar.clone();
        for n in 0..33 {
            let input = [n as f64 * 0.017, n as f64 * -0.013];
            let expected = [
                scalar[0].process(input[0], curve),
                scalar[1].process(input[1], curve),
            ];
            assert_eq!(
                OversampledShaper::process_stereo(&mut paired, input, curve).map(f64::to_bits),
                expected.map(f64::to_bits)
            );
        }
    }

    #[test]
    fn finite_history_reconstruction_preserves_complete_kernel_bits() {
        // Each interpolation history retains at most 2r base-stage lags and
        // each decimation history 4r. Convert those supports to render-rate
        // frames and add them through the cascade: twice the total latency.
        // Two extra frames cover inclusive endpoints and phase alignment.
        // This proof includes every stored slot, not merely the emitted PCM.
        fn input(frame: usize) -> [f64; 2] {
            std::array::from_fn(|channel| {
                let bits = (frame as u32)
                    .wrapping_mul(1_664_525)
                    .wrapping_add(1_013_904_223_u32.wrapping_mul(channel as u32 + 1));
                bits as f64 / u32::MAX as f64 * 3.0 - 1.5
            })
        }
        for (factor, kind) in [
            (32, Kind::Soft),
            (32, Kind::Tape),
            (32, Kind::Tube),
            (32, Kind::Transistor),
            (512, Kind::Fold),
        ] {
            let mut serial = [
                OversampledShaper::new(factor),
                OversampledShaper::new(factor),
            ];
            let replay_frames = serial[0].latency() * 2 + 2;
            assert_eq!(replay_frames, 1602);
            let checkpoints = [1, 800, 1602, 2111, 4097];
            let mut states = Vec::new();
            let mut outputs = Vec::new();
            for frame in 0..4130 {
                if checkpoints.contains(&frame) {
                    states.push(serial.each_ref().map(|kernel| kernel.checkpoint()));
                }
                let curve = Curve::new(kind, (frame % 137) as f64 / 136.0);
                outputs.push(
                    OversampledShaper::process_stereo(&mut serial, input(frame), |x| {
                        curve.shape(x)
                    })
                    .map(f64::to_bits),
                );
            }
            for (&target, expected) in checkpoints.iter().zip(states) {
                let start = target.saturating_sub(replay_frames);
                let mut rebuilt = [
                    OversampledShaper::new(factor),
                    OversampledShaper::new(factor),
                ];
                if start > 0 {
                    for (channel, kernel) in rebuilt.iter_mut().enumerate() {
                        kernel.frames = start;
                        for (stage, up) in kernel.up.iter_mut().enumerate() {
                            let pushes = start as u128 * (1_u128 << stage);
                            up.history.cursor = (pushes % up.history.length as u128) as usize;
                            up.history.initialized = true;
                            up.history.values.fill(17.0 + channel as f64);
                        }
                        for (stage, down) in kernel.down.iter_mut().enumerate() {
                            let pushes = start as u128 * (factor >> stage) as u128;
                            down.history.cursor = (pushes % down.history.length as u128) as usize;
                            down.history.initialized = true;
                            down.history.values.fill(-19.0 - channel as f64);
                        }
                    }
                }
                for (frame, expected_output) in
                    outputs.iter().enumerate().take(target + 33).skip(start)
                {
                    if frame == target {
                        assert_eq!(
                            rebuilt.each_ref().map(|kernel| kernel.checkpoint()),
                            expected,
                            "complete state: factor={factor}, target={target}"
                        );
                    }
                    let curve = Curve::new(kind, (frame % 137) as f64 / 136.0);
                    let actual =
                        OversampledShaper::process_stereo(&mut rebuilt, input(frame), |x| {
                            curve.shape(x)
                        });
                    if frame >= target {
                        assert_eq!(
                            actual.map(f64::to_bits),
                            *expected_output,
                            "output: factor={factor}, target={target}, frame={frame}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn exact_restored_suffix_and_invalid_state_is_atomic() {
        for factor in [32, 512] {
            let mut uninterrupted = OversampledShaper::new(factor);
            let input: Vec<f64> = (0..2048).map(|n| (n as f64 * 0.417).sin() * 0.8).collect();
            for x in &input[..517] {
                uninterrupted.process(*x, curve);
            }
            let state = uninterrupted.checkpoint();
            let encoded = serde_json::to_vec(&state).unwrap();
            let state = serde_json::from_slice(&encoded).unwrap();
            let expected: Vec<u64> = input[517..]
                .iter()
                .map(|x| uninterrupted.process(*x, curve).to_bits())
                .collect();
            let mut restored = OversampledShaper::new(factor);
            restored.restore_checkpoint(&state, 517).unwrap();
            let actual: Vec<u64> = input[517..]
                .iter()
                .map(|x| restored.process(*x, curve).to_bits())
                .collect();
            assert_eq!(actual, expected);
            for mode in 0..6 {
                let mut bad = state.clone();
                match mode {
                    0 => bad["factor"] = serde_json::json!(4),
                    1 => bad["frames"] = serde_json::json!(518),
                    2 => bad["up"][0]["cursor"] = serde_json::json!(usize::MAX),
                    3 => bad["down"][0]["sampleBits"][0] = serde_json::json!(f64::NAN.to_bits()),
                    4 => bad["down"][0]["sampleBits"][0] = serde_json::json!(1e100_f64.to_bits()),
                    _ => bad["down"][0]["initialized"] = serde_json::json!(false),
                }
                let before = restored.checkpoint();
                assert!(restored.restore_checkpoint(&bad, 517).is_err());
                assert_eq!(restored.checkpoint(), before)
            }
            assert_eq!(restored.latency(), 800);
            assert!(restored.state_sample_count() < 4096);
        }
    }
    #[test]
    fn compact_state_preserves_bits_and_semantic_validation_and_reset_reuses_buffers() {
        for factor in [32, 512] {
            let mut source = OversampledShaper::new(factor);
            for frame in 0..1301 {
                source.process((frame as f64 * 0.17).sin(), curve);
            }
            let state = source.compact_checkpoint();
            let mut restored = OversampledShaper::new(factor);
            restored.restore_compact_checkpoint(&state, 1301).unwrap();
            assert_eq!(source.checkpoint(), restored.checkpoint());
            for frame in 1301..1407 {
                let input = (frame as f64 * 0.17).sin();
                assert_eq!(
                    source.process(input, curve).to_bits(),
                    restored.process(input, curve).to_bits()
                );
            }
            for mode in 0..5 {
                let mut bad = state.clone();
                match mode {
                    0 => bad["up"][0]["cursor"] = serde_json::json!(99),
                    1 => {
                        bad["up"][0]["sampleBits"] =
                            serde_json::json!(super::super::state_encoding::encode(
                                &f64::INFINITY.to_bits().to_le_bytes().repeat(513)
                            ))
                    }
                    2 => bad["up"][0]["sampleBits"] = serde_json::json!("AA=="),
                    3 => bad["factor"] = serde_json::json!(4),
                    _ => bad["extra"] = serde_json::json!(true),
                }
                let before = restored.checkpoint();
                assert!(restored.restore_compact_checkpoint(&bad, 1301).is_err());
                assert_eq!(restored.checkpoint(), before);
            }
            let pointer = source.up[0].history.values.as_ptr();
            source.reset();
            assert_eq!(source.up[0].history.values.as_ptr(), pointer);
            assert_eq!(
                source.checkpoint(),
                OversampledShaper::new(factor).checkpoint()
            );
        }
    }
    #[test]
    fn scratch_buffers_are_not_recurrence_state() {
        for factor in [32, 512] {
            let mut clean = OversampledShaper::new(factor);
            let mut poisoned = clean.clone();
            for n in 0..1024 {
                poisoned.scratch_a.fill(f64::NAN);
                poisoned.scratch_b.fill(f64::INFINITY);
                let x = (n as f64 * 0.721).sin();
                assert_eq!(
                    clean.process(x, curve).to_bits(),
                    poisoned.process(x, curve).to_bits()
                );
            }
            assert_eq!(clean.checkpoint(), poisoned.checkpoint());
        }
    }
    #[test]
    fn held_constant_initialization_and_zero_state_restore() {
        for factor in [32, 512] {
            for value in [-0.25, 0.125] {
                let mut s = OversampledShaper::new(factor);
                let zero = s.checkpoint();
                s.restore_checkpoint(&zero, 0).unwrap();
                for _ in 0..700 {
                    assert!((s.process(value, curve) - curve(value)).abs() < 1e-12)
                }
            }
        }
    }
}
