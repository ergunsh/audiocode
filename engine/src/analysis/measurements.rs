//! Typed basic/full measurements over emitted native PCM. Exact-zero silence
//! detection preserves finite metrics for every nonzero f32 level. Standards
//! such as the integrated loudness gate apply their own explicit thresholds.

use super::envelope;
use super::loudness;
use super::spectrum;
use super::stereo;
use super::transients;
use super::true_peak::true_peak_4x;
use crate::audio::buffer::DecodedAudio;
use serde::Serialize;

#[derive(Debug, Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisVersions {
    pub peak: &'static str,
    pub true_peak: &'static str,
    pub crest: &'static str,
    pub loudness: &'static str,
    pub spectrum: &'static str,
    pub stereo: &'static str,
    pub envelope: &'static str,
    pub transients: &'static str,
    pub tap_artifact: &'static str,
}

pub const ANALYSIS_VERSIONS: AnalysisVersions = AnalysisVersions {
    peak: "2",
    true_peak: "windowed-sinc-4x-24tap-v2",
    crest: "2",
    loudness: "itu-r-bs.1770-4-ebu-tech-3342-v2",
    spectrum: "radix2-periodic-hann4096-hop2048-power-v2",
    stereo: "whole-buffer-orthonormal-ms-v2",
    envelope: "stereo-rms50ms-hop10ms-crossings-v1",
    transients: "energy-flux10ms-baseline100ms-refractory50ms-v1",
    tap_artifact: super::tap::VERSION,
};

#[derive(Debug, Serialize, Clone, Copy)]
pub struct MeasurementAnalysisVersions {
    pub peak: &'static str,
    pub true_peak: &'static str,
    pub crest: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spectrum: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stereo: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub envelope: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transients: Option<&'static str>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Metric<T: Serialize + Clone> {
    pub value: Option<T>,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

impl<T: Serialize + Clone> Metric<T> {
    pub(super) fn unavailable(reason: &'static str) -> Self {
        Self {
            value: None,
            status: "unavailable",
            reason: Some(reason),
        }
    }
    pub(super) fn ok(value: T) -> Self {
        Self {
            value: Some(value),
            status: "ok",
            reason: None,
        }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct UnitValue {
    pub unit: &'static str,
    pub value: f64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness_standard: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness_range_standard: Option<&'static str>,
    pub true_peak_oversample: u32,
    pub algorithm_versions: MeasurementAnalysisVersions,
}

#[derive(Debug, Serialize, Clone)]
pub struct Peak {
    pub sample: Metric<UnitValue>,
    #[serde(rename = "truePeak")]
    pub true_peak: Metric<UnitValue>,
}

#[derive(Debug, Serialize, Clone)]
pub struct MsValue {
    pub unit: &'static str,
    pub value: f64,
}

#[derive(Debug, Serialize, Clone)]
pub struct Clipping {
    pub samples: u64,
    #[serde(rename = "firstAt")]
    pub first_at: Option<MsValue>,
}

#[derive(Debug, Serialize, Clone)]
pub struct MetricSeries<T: Serialize + Clone> {
    pub values: Vec<Option<T>>,
    pub start: MsValue,
    pub window: MsValue,
    pub hop: MsValue,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Loudness {
    pub integrated: Metric<UnitValue>,
    pub short_term: MetricSeries<UnitValue>,
    pub momentary: MetricSeries<UnitValue>,
    pub range: Metric<UnitValue>,
}

#[derive(Debug, Serialize, Clone)]
pub struct FrequencyBand {
    pub kind: &'static str,
    pub low: UnitValue,
    pub high: UnitValue,
}

#[derive(Debug, Serialize, Clone)]
pub struct SpectrumBand {
    pub band: FrequencyBand,
    pub energy: Metric<UnitValue>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Spectrum {
    pub centroid: Metric<UnitValue>,
    pub bands: Vec<SpectrumBand>,
    pub tilt_per_octave: Metric<UnitValue>,
    pub flatness: Metric<UnitValue>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Stereo {
    pub correlation: Metric<f64>,
    pub width: Metric<UnitValue>,
    pub mid_side_balance: Metric<UnitValue>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Envelope {
    pub rms: MetricSeries<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attack: Option<MsValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decay: Option<MsValue>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Transients {
    pub count: u64,
    pub density_per_second: f64,
    pub positions: Vec<MsValue>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Measurements {
    pub detail: &'static str,
    pub profile: Profile,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loudness: Option<Loudness>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spectrum: Option<Spectrum>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stereo: Option<Stereo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub envelope: Option<Envelope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transients: Option<Transients>,
    pub peak: Peak,
    pub crest_factor: Metric<f64>,
    pub clipping: Clipping,
}

fn level_metric(linear: f32, unit: &'static str) -> Metric<UnitValue> {
    if linear == 0.0 {
        Metric::unavailable("silence")
    } else {
        Metric::ok(UnitValue {
            unit,
            value: 20.0 * f64::from(linear).log10(),
        })
    }
}

pub(crate) fn measure(audio: &DecodedAudio, full: bool) -> Measurements {
    let mut peak = 0.0_f32;
    let mut true_peak = 0.0_f32;
    let mut sum_squares = 0.0_f64;
    let mut clipping = 0_u64;
    let mut first_clip = None;
    for channel in &audio.data {
        for (index, &sample) in channel.iter().enumerate() {
            let absolute = sample.abs();
            peak = peak.max(absolute);
            sum_squares += f64::from(sample) * f64::from(sample);
            if absolute >= 1.0 {
                clipping += 1;
                first_clip = Some(first_clip.map_or(index, |previous: usize| previous.min(index)));
            }
        }
        true_peak = true_peak.max(true_peak_4x(channel));
    }
    let count = audio.frames() * audio.channels;
    let rms = if count == 0 {
        0.0
    } else {
        (sum_squares / count as f64).sqrt()
    };
    let crest_factor = if rms == 0.0 {
        Metric::unavailable("silence")
    } else {
        Metric::ok(f64::from(peak) / rms)
    };
    Measurements {
        detail: if full { "full" } else { "basic" },
        profile: Profile {
            loudness_standard: full.then_some("ITU-R-BS.1770-4"),
            loudness_range_standard: full.then_some("EBU-Tech-3342"),
            true_peak_oversample: 4,
            algorithm_versions: MeasurementAnalysisVersions {
                peak: ANALYSIS_VERSIONS.peak,
                true_peak: ANALYSIS_VERSIONS.true_peak,
                crest: ANALYSIS_VERSIONS.crest,
                loudness: full.then_some(ANALYSIS_VERSIONS.loudness),
                spectrum: full.then_some(ANALYSIS_VERSIONS.spectrum),
                stereo: full.then_some(ANALYSIS_VERSIONS.stereo),
                envelope: full.then_some(ANALYSIS_VERSIONS.envelope),
                transients: full.then_some(ANALYSIS_VERSIONS.transients),
            },
        },
        loudness: full.then(|| loudness::measure(audio, peak == 0.0)),
        spectrum: full.then(|| spectrum::measure(audio, peak == 0.0)),
        stereo: full.then(|| stereo::measure(audio, peak == 0.0)),
        envelope: full.then(|| envelope::measure(audio)),
        transients: full.then(|| transients::measure(audio)),
        peak: Peak {
            sample: level_metric(peak, "dbfs"),
            true_peak: level_metric(true_peak, "dbtp"),
        },
        crest_factor,
        clipping: Clipping {
            samples: clipping,
            first_at: first_clip.map(|frame| MsValue {
                unit: "ms",
                value: frame as f64 / f64::from(audio.sample_rate) * 1000.0,
            }),
        },
    }
}

#[cfg(test)]
mod availability_tests {
    use super::*;
    fn audio(samples: Vec<f32>) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![samples.clone(), samples],
        }
    }
    #[test]
    fn nonzero_pcm_has_finite_levels_and_scale_independent_crest_and_stereo() {
        for amplitude in [
            1.0_f32,
            f32::EPSILON * 2.0,
            f32::EPSILON,
            f32::EPSILON / 2.0,
            f64::EPSILON as f32,
            f32::from_bits(1 << 19),
            f32::from_bits(1),
        ] {
            assert!(amplitude > 0.0);
            let input = audio(vec![amplitude; 17]);
            for full in [false, true] {
                let result = measure(&input, full);
                let peak = result
                    .peak
                    .sample
                    .value
                    .as_ref()
                    .expect("nonzero PCM is measurable");
                assert_eq!(peak.value, 20.0 * f64::from(amplitude).log10());
                assert!(
                    result
                        .peak
                        .true_peak
                        .value
                        .as_ref()
                        .unwrap()
                        .value
                        .is_finite()
                );
                assert!(result.peak.true_peak.value.as_ref().unwrap().value >= peak.value - 1e-12);
                assert_eq!(result.crest_factor.value, Some(1.0));
                if full {
                    let stereo = result.stereo.as_ref().unwrap();
                    assert!((stereo.correlation.value.unwrap() - 1.0).abs() < 1e-14);
                    assert_eq!(stereo.width.value.as_ref().unwrap().value, 0.0);
                    assert_eq!(stereo.mid_side_balance.reason, Some("zero-variance"));
                    assert_eq!(
                        result.loudness.as_ref().unwrap().integrated.reason,
                        Some("insufficient-duration")
                    );
                    assert_eq!(
                        result.spectrum.as_ref().unwrap().centroid.reason,
                        Some("insufficient-duration")
                    );
                }
                serde_json::to_vec(&result).unwrap();
            }
        }
    }
    #[test]
    fn empty_and_signed_zero_pcm_remain_silent() {
        for samples in [vec![], vec![0.0; 17], vec![-0.0; 4096]] {
            let result = measure(&audio(samples), true);
            assert_eq!(result.peak.sample.reason, Some("silence"));
            assert_eq!(result.peak.true_peak.reason, Some("silence"));
            assert_eq!(result.crest_factor.reason, Some("silence"));
            assert_eq!(result.stereo.unwrap().width.reason, Some("silence"));
        }
    }
    #[test]
    fn quiet_spectrum_and_ungated_loudness_keep_values_below_the_integrated_gate() {
        let samples = (0..19_200)
            .map(|frame| {
                let phase = frame % 64;
                if phase % 32 == 0 {
                    0.0
                } else {
                    (0.5 * (2.0 * std::f64::consts::PI * phase as f64 / 64.0).sin()) as f32
                }
            })
            .collect::<Vec<_>>();
        let scale = 2.0_f32.powi(-80);
        let normal = measure(&audio(samples.clone()), true);
        let quiet = measure(
            &audio(samples.iter().map(|sample| sample * scale).collect()),
            true,
        );
        let difference = 20.0 * f64::from(scale).log10();
        let normal_spectrum = normal.spectrum.unwrap();
        let quiet_spectrum = quiet.spectrum.unwrap();
        assert!(
            (normal_spectrum.centroid.value.unwrap().value
                - quiet_spectrum.centroid.value.unwrap().value)
                .abs()
                < 1e-9
        );
        for (normal_band, quiet_band) in normal_spectrum.bands.iter().zip(&quiet_spectrum.bands) {
            if let Some(reference) = &normal_band.energy.value {
                assert!(
                    (quiet_band.energy.value.as_ref().unwrap().value
                        - reference.value
                        - difference)
                        .abs()
                        < 1e-9
                );
            }
        }
        let normal_loudness = normal.loudness.unwrap();
        let quiet_loudness = quiet.loudness.unwrap();
        assert_eq!(quiet_loudness.integrated.reason, Some("silence"));
        for (normal, quiet) in normal_loudness
            .momentary
            .values
            .iter()
            .zip(&quiet_loudness.momentary.values)
        {
            assert!(
                (quiet.as_ref().unwrap().value - normal.as_ref().unwrap().value - difference).abs()
                    < 1e-9
            );
        }
    }
    #[test]
    fn first_clipping_position_is_the_earliest_across_channels() {
        let mut left = vec![0.0; 17];
        let mut right = vec![0.0; 17];
        left[10] = 1.0;
        right[2] = -1.0;
        let result = measure(
            &DecodedAudio {
                channels: 2,
                sample_rate: 48_000,
                data: vec![left, right],
            },
            false,
        );
        assert_eq!(result.clipping.samples, 2);
        assert_eq!(
            result.clipping.first_at.unwrap().value,
            2.0 / 48_000.0 * 1000.0
        );
    }
}
