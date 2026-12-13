//! Shared stereo detector primitives for compressor and external ducking.

#[derive(Clone, Copy)]
pub(crate) enum Detector {
    Peak,
    Rms,
}

pub(crate) fn stereo_level(left: f64, right: f64, detector: Detector) -> f64 {
    match detector {
        Detector::Peak => left.abs().max(right.abs()),
        Detector::Rms => ((left * left + right * right) * 0.5).sqrt(),
    }
}

pub(crate) fn time_coefficient(milliseconds: f64, sample_rate: u32) -> f64 {
    if milliseconds == 0.0 {
        0.0
    } else {
        (-1.0 / (milliseconds * 0.001 * f64::from(sample_rate))).exp()
    }
}
