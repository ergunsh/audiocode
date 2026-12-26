//! 12 dB/octave state-variable filter (Chamberlin topology): lowpass,
//! highpass, bandpass, notch.

use super::gain::require_input;
use super::param::ParamSource;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::string_param;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::f32::consts::PI;

#[derive(Debug, Clone, Copy)]
pub(crate) enum Mode {
    Lowpass = 0,
    Highpass = 1,
    Bandpass = 2,
    Notch = 3,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Svf12Checkpoint {
    kind: String,
    low_l: f32,
    band_l: f32,
    low_r: f32,
    band_r: f32,
}

pub(crate) struct Svf12 {
    mode: Mode,
    cutoff: ParamSource,
    q: ParamSource,
    sample_rate: u32,
    low_l: f32,
    band_l: f32,
    low_r: f32,
    band_r: f32,
}

impl Svf12 {
    pub(crate) fn new(parameters: &Value, sample_rate: u32) -> Result<Self> {
        let cutoff = ParamSource::parse(parameters, "cutoff", "hz")?;
        let q = ParamSource::parse(parameters, "q", "q")?;
        let mode = match string_param(parameters, "mode")? {
            "lowpass" => Mode::Lowpass,
            "highpass" => Mode::Highpass,
            "bandpass" => Mode::Bandpass,
            "notch" => Mode::Notch,
            _ => return Err(EngineError::new("INVALID_IR", "unknown SVF mode")),
        };
        Ok(Self {
            mode,
            cutoff,
            q,
            sample_rate,
            low_l: 0.0,
            band_l: 0.0,
            low_r: 0.0,
            band_r: 0.0,
        })
    }
}

impl Processor for Svf12 {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(1024)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.low_l = 0.0;
        self.band_l = 0.0;
        self.low_r = 0.0;
        self.band_r = 0.0;
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        #[cfg(feature = "blood")]
        {
            let mut cutoff = [0.0; crate::audio::buffer::BLOCK_SIZE];
            let mut q = [0.0; crate::audio::buffer::BLOCK_SIZE];
            for i in 0..ctx.frames {
                cutoff[i] = self.cutoff.value_at(ctx, i)? as f32;
                q[i] = self.q.value_at(ctx, i)? as f32;
            }
            let mut state = [self.low_l, self.band_l, self.low_r, self.band_r];
            super::blood::filter(
                &source.left,
                &source.right,
                &cutoff[..ctx.frames],
                &q[..ctx.frames],
                self.sample_rate as f32,
                self.mode as u32,
                &mut state,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
            [self.low_l, self.band_l, self.low_r, self.band_r] = state;
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let cutoff = self.cutoff.value_at(ctx, frame)? as f32;
            let q = self.q.value_at(ctx, frame)? as f32;
            let (f, damping) = svf_coefficients(cutoff, q, self.sample_rate);
            output.left[frame] = svf_sample(
                source.left[frame],
                f,
                damping,
                self.mode,
                &mut self.low_l,
                &mut self.band_l,
            );
            output.right[frame] = svf_sample(
                source.right[frame],
                f,
                damping,
                self.mode,
                &mut self.low_r,
                &mut self.band_r,
            );
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(Svf12Checkpoint {
            kind: "svf12-v1".into(),
            low_l: self.low_l,
            band_l: self.band_l,
            low_r: self.low_r,
            band_r: self.band_r,
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: Svf12Checkpoint = serde_json::from_value(state.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "svf12 checkpoint shape is invalid")
        })?;
        if restored.kind != "svf12-v1"
            || !restored.low_l.is_finite()
            || !restored.band_l.is_finite()
            || !restored.low_r.is_finite()
            || !restored.band_r.is_finite()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "svf12 checkpoint state is incompatible or non-finite",
            ));
        }
        self.low_l = restored.low_l;
        self.band_l = restored.band_l;
        self.low_r = restored.low_r;
        self.band_r = restored.band_r;
        Ok(())
    }
}

/// Chamberlin SVF coefficients, clamped into the region where the recurrence
/// is stable. Its state matrix has `det = 1 - f * damping` and stays inside
/// the unit circle only while `f * damping < 2` and `f^2 + 2 * f * damping < 4`,
/// so a high cutoff combined with a low Q — reachable now that both are
/// modulatable per sample — would otherwise diverge instead of filtering.
/// The bound is above `0.99` for every Q at or above `1/sqrt(2)`, so no render
/// that was already stable moves.
pub(crate) fn svf_coefficients(cutoff: f32, q: f32, sample_rate: u32) -> (f32, f32) {
    let cutoff = cutoff.clamp(1.0, sample_rate as f32 * 0.45);
    let damping = (1.0 / q.max(0.001)).clamp(0.05, 2.0);
    let stable = (damping * damping + 4.0).sqrt() - damping;
    let f = (2.0 * (PI * cutoff / sample_rate as f32).sin()).min(0.99);
    (f.min(stable * 0.98), damping)
}

pub(crate) fn svf_sample(
    input: f32,
    f: f32,
    damping: f32,
    mode: Mode,
    low: &mut f32,
    band: &mut f32,
) -> f32 {
    let high = input - *low - damping * *band;
    *band += f * high;
    *low += f * *band;
    match mode {
        Mode::Lowpass => *low,
        Mode::Highpass => high,
        Mode::Bandpass => *band,
        Mode::Notch => high + *low,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs the raw recurrence at fixed coefficients and reports whether the
    /// state stays bounded, which is what "stable" means for this filter.
    fn diverges(f: f32, damping: f32) -> bool {
        let (mut low, mut band) = (0.0, 0.0);
        for index in 0..8_000 {
            let input = if index % 2 == 0 { 1.0 } else { -1.0 };
            let out = svf_sample(input, f, damping, Mode::Lowpass, &mut low, &mut band);
            if !out.is_finite() || out.abs() > 1e3 {
                return true;
            }
        }
        false
    }

    #[test]
    fn coefficients_stay_inside_the_region_where_the_recurrence_is_bounded() {
        // A cutoff near Nyquist with no resonance is exactly the combination
        // that diverged when a filter envelope could drive cutoff per sample.
        for q in [0.01, 0.4, 0.5, 0.6, Q_BUTTERWORTH, 1.0, 4.0, 20.0, 1_000.0] {
            for cutoff in [1.0, 100.0, 1_000.0, 8_000.0, 12_800.0, 20_000.0, 30_000.0] {
                let (f, damping) = svf_coefficients(cutoff, q, 48_000);
                assert!(!diverges(f, damping), "cutoff {cutoff} q {q}");
            }
        }
    }

    #[test]
    fn a_degenerate_cutoff_or_q_is_clamped_rather_than_producing_nan() {
        for (cutoff, q) in [(0.0, 0.707), (-100.0, 0.707), (1e9, 0.707), (400.0, 0.0)] {
            let (f, damping) = svf_coefficients(cutoff, q, 48_000);
            assert!(f.is_finite() && f > 0.0, "cutoff {cutoff} q {q}: f {f}");
            assert!(damping.is_finite() && damping > 0.0);
            assert!(!diverges(f, damping));
        }
    }

    #[test]
    fn the_guard_leaves_every_already_stable_setting_untouched() {
        // Renders pinned before the guard existed used Q at or above 1/sqrt(2),
        // where the stability bound is above the 0.99 ceiling, so their
        // coefficients — and therefore their PCM — must not move.
        for cutoff in [100.0, 1_000.0, 8_000.0, 20_000.0] {
            let (f, _) = svf_coefficients(cutoff, Q_BUTTERWORTH, 48_000);
            let unguarded = (2.0 * (PI * cutoff.min(21_600.0) / 48_000.0).sin()).min(0.99);
            assert_eq!(f, unguarded, "cutoff {cutoff}");
        }
    }

    const Q_BUTTERWORTH: f32 = std::f32::consts::FRAC_1_SQRT_2;
}
