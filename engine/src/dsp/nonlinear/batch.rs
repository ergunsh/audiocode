//! Stage-major FIR evaluation. Each output retains the scalar tap order;
//! independent output accumulators can execute concurrently on the CPU.
use super::{Curve, Down, History, OversampledShaper, Up};
use rayon::prelude::*;

const LANES: usize = 8;

/// Temporary per-worker storage, never part of a kernel or its checkpoint.
#[derive(Default)]
pub(in crate::dsp) struct BatchWorkspace {
    a: Vec<f64>,
    b: Vec<f64>,
    prefix: Vec<f64>,
}

impl BatchWorkspace {
    pub(in crate::dsp) fn prepared(frames: usize, factor: usize) -> Self {
        // Callers supply the fixed 128-frame batch and native 32x/512x factor.
        let capacity = frames * factor * 2;
        Self {
            a: Vec::with_capacity(capacity),
            b: Vec::with_capacity(capacity),
            prefix: Vec::with_capacity(capacity + 4096),
        }
    }
}

fn append_history<const CHANNELS: usize>(
    prefix: &mut Vec<f64>,
    left: &History,
    right: &History,
    count: usize,
    input: &[[f64; CHANNELS]],
) {
    prefix.clear();
    let left_old = left.recent(count);
    let right_old = right.recent(count);
    for (&l, &r) in left_old.iter().zip(right_old) {
        prefix.push(if left.initialized { l } else { input[0][0] });
        if CHANNELS == 2 {
            prefix.push(if right.initialized { r } else { input[0][1] });
        }
    }
    prefix.extend_from_slice(input.as_flattened());
}

// Filters read the immutable prefix above, so intermediate ring writes are
// unobservable. Keep the exact final ring, duplicate half, cursor and first-fill
// semantics while avoiding writes that would be overwritten in this batch.
fn retain_history<const CHANNELS: usize>(
    left: &mut History,
    right: &mut History,
    input: &[[f64; CHANNELS]],
) {
    fn retain<const CHANNELS: usize>(
        history: &mut History,
        input: &[[f64; CHANNELS]],
        channel: usize,
    ) {
        if input.is_empty() {
            return;
        }
        if !history.initialized {
            history.values.fill(input[0][channel]);
            history.initialized = true;
        }
        let skipped = input.len().saturating_sub(history.length);
        history.cursor = (history.cursor + skipped % history.length) % history.length;
        for sample in &input[skipped..] {
            history.push(sample[channel]);
        }
    }
    retain(left, input, 0);
    if CHANNELS == 2 {
        retain(right, input, 1);
    }
}

impl Up {
    fn process_batch<const CHANNELS: usize>(
        left: &mut Self,
        right: &mut Self,
        input: &[[f64; CHANNELS]],
        output: &mut [[f64; CHANNELS]],
        prefix: &mut Vec<f64>,
    ) {
        let radius = left.radius;
        append_history(prefix, &left.history, &right.history, radius * 2, input);
        let prefix = prefix.as_chunks::<CHANNELS>().0;
        let frames = output.len() / 2;
        let weights = &left.weights[..radius];
        if crate::render::workers::in_pool() && frames * radius >= 16_384 && frames >= LANES * 2 {
            let chunk = frames
                .div_ceil(crate::render::workers::count())
                .next_multiple_of(LANES);
            output
                .par_chunks_mut(chunk * 2)
                .enumerate()
                .for_each(|(index, output)| {
                    Self::output(weights, prefix, radius, index * chunk, output);
                });
        } else {
            Self::output(weights, prefix, radius, 0, output);
        }
        retain_history(&mut left.history, &mut right.history, input);
    }
    fn output<const CHANNELS: usize>(
        weights: &[f64],
        prefix: &[[f64; CHANNELS]],
        radius: usize,
        start: usize,
        output: &mut [[f64; CHANNELS]],
    ) {
        let batched = output.len() / 2 / LANES * LANES;
        for local in (0..batched).step_by(LANES) {
            let first = start + local;
            let mut sums = [[0.0; CHANNELS]; LANES];
            // Bound the whole sliding span once. Each window then has a
            // known width, avoiding per-tap bounds and offset checks.
            let newer = &prefix[radius + first + 1..radius * 2 + first + LANES];
            let older = &prefix[first + 1..first + radius + LANES];
            for ((&weight, newer), older) in weights
                .iter()
                .zip(newer.windows(LANES).rev())
                .zip(older.windows(LANES))
            {
                for lane in 0..LANES {
                    for channel in 0..CHANNELS {
                        sums[lane][channel] +=
                            weight * (newer[lane][channel] + older[lane][channel]);
                    }
                }
            }
            for lane in 0..LANES {
                output[(local + lane) * 2] = prefix[radius + first + lane];
                output[(local + lane) * 2 + 1] = sums[lane];
            }
        }
        for local in batched..output.len() / 2 {
            let frame = start + local;
            let mut sum = [0.0; CHANNELS];
            for (k, &weight) in weights.iter().enumerate() {
                for (channel, value) in sum.iter_mut().enumerate() {
                    *value += weight
                        * (prefix[radius * 2 + frame - k][channel]
                            + prefix[frame + 1 + k][channel]);
                }
            }
            output[local * 2] = prefix[radius + frame];
            output[local * 2 + 1] = sum;
        }
    }
}

impl Down {
    fn process_batch<const CHANNELS: usize>(
        left: &mut Self,
        right: &mut Self,
        input: &[[f64; CHANNELS]],
        output: &mut [[f64; CHANNELS]],
        prefix: &mut Vec<f64>,
    ) {
        let radius = left.radius;
        append_history(prefix, &left.history, &right.history, radius * 4, input);
        // The half-band downsampler uses one even center and only odd
        // samples in its tap sum. Copy centers first, then compact the odd
        // polyphase into the existing scratch. Adjacent outputs now read
        // contiguous lanes, without changing any output's arithmetic order.
        {
            let samples = prefix.as_chunks_mut::<CHANNELS>().0;
            for (frame, out) in output.iter_mut().enumerate() {
                *out = samples[radius * 2 + frame * 2];
            }
            for frame in 0..samples.len() / 2 {
                samples[frame] = samples[frame * 2 + 1];
            }
        }
        prefix.truncate(prefix.len() / 2);
        let prefix = prefix.as_chunks::<CHANNELS>().0;
        let frames = output.len();
        let weights = &left.weights[..radius];
        if crate::render::workers::in_pool() && frames * radius >= 16_384 && frames >= LANES * 2 {
            let chunk = frames
                .div_ceil(crate::render::workers::count())
                .next_multiple_of(LANES);
            output
                .par_chunks_mut(chunk)
                .enumerate()
                .for_each(|(index, output)| {
                    Self::output(weights, prefix, radius, index * chunk, output);
                });
        } else {
            Self::output(weights, prefix, radius, 0, output);
        }
        retain_history(&mut left.history, &mut right.history, input);
    }
    fn output<const CHANNELS: usize>(
        weights: &[f64],
        prefix: &[[f64; CHANNELS]],
        radius: usize,
        start: usize,
        output: &mut [[f64; CHANNELS]],
    ) {
        let frames = output.len();
        let batched = frames / LANES * LANES;
        for local in (0..batched).step_by(LANES) {
            let first = start + local;
            let span: &mut [[f64; CHANNELS]; LANES] =
                (&mut output[local..local + LANES]).try_into().unwrap();
            let mut sums = *span;
            let newer = &prefix[radius + first..radius * 2 + first + LANES - 1];
            let older = &prefix[first..first + radius + LANES - 1];
            for ((&weight, newer), older) in weights
                .iter()
                .zip(newer.windows(LANES).rev())
                .zip(older.windows(LANES))
            {
                for lane in 0..LANES {
                    for channel in 0..CHANNELS {
                        sums[lane][channel] +=
                            weight * (newer[lane][channel] + older[lane][channel]);
                    }
                }
            }
            for lane in 0..LANES {
                span[lane] = sums[lane].map(|value| value * 0.5);
            }
        }
        for (local, sample) in output.iter_mut().enumerate().skip(batched) {
            let frame = start + local;
            let mut sum = *sample;
            for (k, &weight) in weights.iter().enumerate() {
                for (channel, value) in sum.iter_mut().enumerate() {
                    *value += weight
                        * (prefix[radius * 2 + frame - k - 1][channel]
                            + prefix[frame + k][channel]);
                }
            }
            *sample = sum.map(|value| value * 0.5);
        }
    }
}

impl OversampledShaper {
    fn has_positive_zero_history(&self) -> bool {
        self.up.iter().all(|stage| {
            stage.history.values[..stage.history.length]
                .iter()
                .all(|x| x.to_bits() == 0)
        }) && self.down.iter().all(|stage| {
            stage.history.values[..stage.history.length]
                .iter()
                .all(|x| x.to_bits() == 0)
        })
    }

    /// Exact all-positive-zero execution: every multiply/add and admitted
    /// curve returns +0. Preserve every ring cursor and initialized flag.
    fn advance_positive_zero(&mut self, frames: usize) {
        for (index, stage) in self.up.iter_mut().enumerate() {
            let pushes = frames as u128 * (1_u128 << index);
            stage.history.cursor =
                ((stage.history.cursor as u128 + pushes) % stage.history.length as u128) as usize;
            stage.history.initialized |= pushes > 0;
        }
        for (index, stage) in self.down.iter_mut().enumerate() {
            let pushes = frames as u128 * (self.factor >> index) as u128;
            stage.history.cursor =
                ((stage.history.cursor as u128 + pushes) % stage.history.length as u128) as usize;
            stage.history.initialized |= pushes > 0;
        }
        self.frames += frames;
    }

    pub(in crate::dsp) fn process_stereo_batch(
        kernels: &mut [Self; 2],
        samples: &mut [[f64; 2]],
        curves: &[Curve],
        workspace: &mut BatchWorkspace,
    ) {
        assert_eq!(samples.len(), curves.len());
        if samples.is_empty() {
            return;
        }
        let [left, right] = kernels;
        if left.factor != right.factor {
            for (sample, curve) in samples.iter_mut().zip(curves) {
                *sample = [
                    left.process(sample[0], |x| curve.shape(x)),
                    right.process(sample[1], |x| curve.shape(x)),
                ];
            }
            return;
        }
        if samples.iter().flatten().all(|x| x.to_bits() == 0)
            && curves.iter().all(|curve| curve.shape(0.0).to_bits() == 0)
            && left.has_positive_zero_history()
            && right.has_positive_zero_history()
        {
            left.advance_positive_zero(samples.len());
            right.advance_positive_zero(samples.len());
            return;
        }
        // Sharing is valid only for identical input bits and complete retained
        // histories. Stereo resumes immediately if either channel diverges.
        if samples.iter().all(|x| x[0].to_bits() == x[1].to_bits()) && left.same_history(right) {
            Self::process_channels::<1>(left, right, samples, curves, workspace);
            right.copy_history_from(left);
        } else {
            Self::process_channels::<2>(left, right, samples, curves, workspace);
        }
    }

    fn same_history(&self, other: &Self) -> bool {
        fn same(a: &History, b: &History) -> bool {
            a.length == b.length
                && a.cursor == b.cursor
                && a.initialized == b.initialized
                && a.values.len() == b.values.len()
                && a.values
                    .iter()
                    .zip(&b.values)
                    .all(|(a, b)| a.to_bits() == b.to_bits())
        }
        self.factor == other.factor
            && self.frames == other.frames
            && self.up.len() == other.up.len()
            && self.down.len() == other.down.len()
            && self
                .up
                .iter()
                .zip(&other.up)
                .all(|(a, b)| a.radius == b.radius && same(&a.history, &b.history))
            && self
                .down
                .iter()
                .zip(&other.down)
                .all(|(a, b)| a.radius == b.radius && same(&a.history, &b.history))
    }

    fn copy_history_from(&mut self, other: &Self) {
        fn copy(to: &mut History, from: &History) {
            to.values.copy_from_slice(&from.values);
            to.cursor = from.cursor;
            to.initialized = from.initialized;
        }
        for (to, from) in self.up.iter_mut().zip(&other.up) {
            copy(&mut to.history, &from.history);
        }
        for (to, from) in self.down.iter_mut().zip(&other.down) {
            copy(&mut to.history, &from.history);
        }
        self.frames = other.frames;
    }

    fn process_channels<const CHANNELS: usize>(
        left: &mut Self,
        right: &mut Self,
        samples: &mut [[f64; 2]],
        curves: &[Curve],
        workspace: &mut BatchWorkspace,
    ) {
        let capacity = samples.len() * left.factor * CHANNELS;
        workspace.a.resize(capacity, 0.0);
        workspace.b.resize(capacity, 0.0);
        let (mut a, mut b) = (&mut workspace.a, &mut workspace.b);
        for (target, sample) in a
            .as_chunks_mut::<CHANNELS>()
            .0
            .iter_mut()
            .zip(samples.iter())
        {
            *target = std::array::from_fn(|channel| sample[channel]);
        }
        let mut count = samples.len();
        for (left, right) in left.up.iter_mut().zip(&mut right.up) {
            Up::process_batch::<CHANNELS>(
                left,
                right,
                &a.as_chunks::<CHANNELS>().0[..count],
                &mut b.as_chunks_mut::<CHANNELS>().0[..count * 2],
                &mut workspace.prefix,
            );
            count *= 2;
            std::mem::swap(&mut a, &mut b);
        }
        let factor = left.factor;
        let shape = |samples: &mut [[f64; CHANNELS]], curves: &[Curve]| {
            for (frame, curve) in samples.chunks_exact_mut(factor).zip(curves) {
                // Fold oversamples at 512x. When all magnitudes are in the
                // first linear segment, its signed result is exactly x*gain,
                // including signed zero. The FIR history still runs normally.
                if curve.kind == super::Kind::Fold {
                    let gain = 1.0 + curve.drive;
                    if frame.as_flattened().iter().all(|&x| x.abs() * gain <= 1.0) {
                        for sample in frame.as_flattened_mut() {
                            *sample *= gain;
                        }
                        continue;
                    }
                }
                for sample in frame {
                    *sample = sample.map(|x| curve.shape(x));
                }
            }
        };
        let oversampled = &mut a.as_chunks_mut::<CHANNELS>().0[..count];
        // Shaping is pure and independent for every oversampled value. Keep
        // each authored frame with its curve and join before the next FIR.
        if count >= 8192 && crate::render::workers::in_pool() {
            let chunk = curves.len().div_ceil(crate::render::workers::count());
            oversampled
                .par_chunks_mut(chunk * factor)
                .zip(curves.par_chunks(chunk))
                .for_each(|(samples, curves)| shape(samples, curves));
        } else {
            shape(oversampled, curves);
        }
        for (left, right) in left.down.iter_mut().zip(&mut right.down) {
            Down::process_batch::<CHANNELS>(
                left,
                right,
                &a.as_chunks::<CHANNELS>().0[..count],
                &mut b.as_chunks_mut::<CHANNELS>().0[..count / 2],
                &mut workspace.prefix,
            );
            count /= 2;
            std::mem::swap(&mut a, &mut b);
        }
        left.frames += samples.len();
        right.frames += samples.len();
        for (sample, result) in samples
            .iter_mut()
            .zip(&a.as_chunks::<CHANNELS>().0[..count])
        {
            *sample = std::array::from_fn(|channel| result[channel % CHANNELS]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::shaper::SaturationKind as Kind;

    #[test]
    fn prepared_zero_batches_preserve_scalar_pcm_cursors_restore_and_next_input() {
        for kind in [
            Kind::Soft,
            Kind::Tape,
            Kind::Tube,
            Kind::Transistor,
            Kind::Fold,
        ] {
            let factor = if kind == Kind::Fold { 512 } else { 32 };
            let curve = Curve::new(kind, 0.61);
            let mut scalar = [
                OversampledShaper::new(factor),
                OversampledShaper::new(factor),
            ];
            let mut batched = scalar.clone();
            let mut workspace = BatchWorkspace::prepared(128, factor);
            for frames in [1, 17, 128] {
                let mut samples = vec![[0.0; 2]; frames];
                OversampledShaper::process_stereo_batch(
                    &mut batched,
                    &mut samples,
                    &vec![curve.clone(); frames],
                    &mut workspace,
                );
                for sample in samples {
                    let expected = OversampledShaper::process_stereo(&mut scalar, [0.0; 2], |x| {
                        curve.shape(x)
                    });
                    assert_eq!(sample.map(f64::to_bits), expected.map(f64::to_bits));
                }
                for (a, b) in batched.iter().zip(&scalar) {
                    assert_eq!(a.checkpoint(), b.checkpoint());
                }
            }
            for kernel in &mut batched {
                let saved = kernel.checkpoint();
                let mut restored = OversampledShaper::new(factor);
                restored.restore_checkpoint(&saved, 146).unwrap();
                *kernel = restored;
            }
            // A nonzero sample invalidates the shortcut. Subsequent zeros
            // must execute the real finite history instead of erasing it.
            for input in [[0.2, -0.1], [0.0, 0.0], [-0.0, 0.0], [0.3, 0.4]] {
                let mut samples = [input];
                OversampledShaper::process_stereo_batch(
                    &mut batched,
                    &mut samples,
                    std::slice::from_ref(&curve),
                    &mut workspace,
                );
                let expected =
                    OversampledShaper::process_stereo(&mut scalar, input, |x| curve.shape(x));
                assert_eq!(samples[0].map(f64::to_bits), expected.map(f64::to_bits));
                for (a, b) in batched.iter().zip(&scalar) {
                    assert_eq!(a.checkpoint(), b.checkpoint());
                }
            }
        }
    }

    #[test]
    fn mono_sharing_preserves_stereo_transitions_and_every_checkpoint_bit() {
        for kind in [
            Kind::Soft,
            Kind::Tape,
            Kind::Tube,
            Kind::Transistor,
            Kind::Fold,
        ] {
            let factor = if kind == Kind::Fold { 512 } else { 32 };
            let mut scalar = std::array::from_fn::<_, 2, _>(|_| OversampledShaper::new(factor));
            let mut batched = scalar.clone();
            let mut workspace = BatchWorkspace::prepared(128, factor);
            let mut frame = 0;
            // Mono, a signed-zero mismatch, a stereo excursion and a long
            // mono return exercise admission, rejection and readmission.
            for (count, stereo) in [
                (1, false),
                (7, false),
                (8, false),
                (129, false),
                (1, true),
                (17, true),
                (128, false),
                (4096, false),
                (9, false),
            ] {
                let mut input: Vec<_> = (0..count)
                    .map(|i| {
                        let x = ((frame + i) as f64 * 0.137).sin() * 1.3;
                        if stereo && i == 0 {
                            [-0.0, 0.0]
                        } else {
                            [x, if stereo { x * -0.7 } else { x }]
                        }
                    })
                    .collect();
                let curves: Vec<_> = (frame..frame + count)
                    .map(|n| Curve::new(kind, (n % 137) as f64 / 136.0))
                    .collect();
                let expected: Vec<_> = input
                    .iter()
                    .zip(&curves)
                    .map(|(x, curve)| {
                        [
                            scalar[0].process(x[0], |x| curve.shape(x)).to_bits(),
                            scalar[1].process(x[1], |x| curve.shape(x)).to_bits(),
                        ]
                    })
                    .collect();
                // Production advances bounded chunks; differing chunk sizes
                // must not change mono detection or subsequent stereo state.
                for (audio, curves) in input.chunks_mut(128).zip(curves.chunks(128)) {
                    crate::render::workers::install(|| {
                        OversampledShaper::process_stereo_batch(
                            &mut batched,
                            audio,
                            curves,
                            &mut workspace,
                        )
                    })
                    .unwrap();
                }
                assert_eq!(
                    input
                        .iter()
                        .map(|x| x.map(f64::to_bits))
                        .collect::<Vec<_>>(),
                    expected
                );
                frame += count;
                for channel in 0..2 {
                    let checkpoint = batched[channel].checkpoint();
                    assert_eq!(
                        checkpoint,
                        scalar[channel].checkpoint(),
                        "factor={factor} frame={frame}"
                    );
                    batched[channel] = OversampledShaper::new(factor);
                    batched[channel]
                        .restore_checkpoint(&checkpoint, frame)
                        .unwrap();
                }
            }
            assert!(
                batched[0].same_history(&batched[1]),
                "finite stereo history must wash out"
            );
        }
    }

    #[test]
    fn temporal_fir_batches_preserve_scalar_bits_and_complete_restored_state() {
        for kind in [
            Kind::Soft,
            Kind::Tape,
            Kind::Tube,
            Kind::Transistor,
            Kind::Fold,
        ] {
            let factor = if kind == Kind::Fold { 512 } else { 32 };
            let mut scalar = std::array::from_fn::<_, 2, _>(|_| OversampledShaper::new(factor));
            let mut batched = scalar.clone();
            let mut workspace = BatchWorkspace::default();
            let mut frame = 0;
            let mut random = 137_u32;
            for count in [0, 1, 3, 4, 5, 127, 128, 129, 2, 511, 17, 800, 381] {
                let mut input: Vec<[f64; 2]> = (0..count)
                    .map(|i| {
                        std::array::from_fn(|channel| {
                            random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                            if frame + i == 0 {
                                return if channel == 0 { -0.0 } else { 0.0 };
                            }
                            let scale = if (frame + i) % 13 == 0 { 1e-32 } else { 2.4 };
                            (random as f64 / u32::MAX as f64 - 0.5) * scale
                        })
                    })
                    .collect();
                let curves: Vec<_> = (frame..frame + count)
                    .map(|n| Curve::new(kind, (n % 137) as f64 / 136.0))
                    .collect();
                let expected: Vec<_> = input
                    .iter()
                    .zip(&curves)
                    .map(|(input, curve)| {
                        [
                            scalar[0].process(input[0], |x| curve.shape(x)).to_bits(),
                            scalar[1].process(input[1], |x| curve.shape(x)).to_bits(),
                        ]
                    })
                    .collect();
                crate::render::workers::install(|| {
                    OversampledShaper::process_stereo_batch(
                        &mut batched,
                        &mut input,
                        &curves,
                        &mut workspace,
                    )
                })
                .unwrap();
                assert_eq!(
                    input
                        .iter()
                        .map(|x| x.map(f64::to_bits))
                        .collect::<Vec<_>>(),
                    expected,
                    "factor={factor}, frame={frame}, count={count}"
                );
                frame += count;
                for channel in 0..2 {
                    let checkpoint = batched[channel].checkpoint();
                    assert_eq!(
                        checkpoint,
                        scalar[channel].checkpoint(),
                        "factor={factor}, frame={frame}"
                    );
                    batched[channel] = OversampledShaper::new(factor);
                    batched[channel]
                        .restore_checkpoint(&checkpoint, frame)
                        .unwrap();
                }
            }
        }
        let mut scalar = [OversampledShaper::new(32), OversampledShaper::new(512)];
        let mut batched = scalar.clone();
        let curves = vec![Curve::new(Kind::Tube, 0.7); 7];
        let mut input = vec![[0.37, -0.23]; 7];
        let expected: Vec<_> = input
            .iter()
            .zip(&curves)
            .map(|(x, curve)| {
                [
                    scalar[0].process(x[0], |x| curve.shape(x)).to_bits(),
                    scalar[1].process(x[1], |x| curve.shape(x)).to_bits(),
                ]
            })
            .collect();
        OversampledShaper::process_stereo_batch(
            &mut batched,
            &mut input,
            &curves,
            &mut BatchWorkspace::default(),
        );
        assert_eq!(
            input
                .iter()
                .map(|x| x.map(f64::to_bits))
                .collect::<Vec<_>>(),
            expected
        );
        for channel in 0..2 {
            assert_eq!(batched[channel].checkpoint(), scalar[channel].checkpoint());
        }
    }
}
