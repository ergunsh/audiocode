//! Bus-sourced stereo-linked ducking. Detector audio is evaluated as a
//! dependency, optionally band-limited, and never summed into the program.

use super::detector::{Detector, stereo_level, time_coefficient};
use super::eq;
use crate::audio::buffer::DecodedAudio;
use crate::dsp::eq::EqEffectProcessor;
use crate::dsp::processor::EffectProcessor;
use crate::error::{EngineError, Result};
use crate::ir::types::DuckIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DuckCheckpoint {
    kind: String,
    version: String,
    hold_remaining: usize,
    envelope_bits: String,
    band: Option<Value>,
}

fn aligned(program: &DecodedAudio, detector: &DecodedAudio) -> bool {
    program.channels == 2
        && detector.channels == 2
        && program.sample_rate == detector.sample_rate
        && program.data.len() == 2
        && detector.data.len() == 2
        && program.data[0].len() == program.data[1].len()
        && detector.data[0].len() == detector.data[1].len()
        && program.frames() == detector.frames()
}

pub(crate) fn process(
    program: &mut DecodedAudio,
    detector_audio: &DecodedAudio,
    duck: &DuckIr,
) -> Result<()> {
    DuckProcessor::new(duck, program.sample_rate)?.process(program, detector_audio)
}

pub(crate) struct DuckProcessor {
    duck: DuckIr,
    detector: Detector,
    band: Option<EqEffectProcessor>,
    attack: f64,
    release: f64,
    hold_frames: usize,
    hold_remaining: usize,
    envelope: f64,
}

impl DuckProcessor {
    pub(crate) fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        if let Some(band) = &mut self.band {
            band.initialize(absolute_frame)?;
        }
        self.hold_remaining = 0;
        self.envelope = 0.0;
        Ok(())
    }
    pub(crate) fn new(duck: &DuckIr, sample_rate: u32) -> Result<Self> {
        let detector = match duck.detector.as_str() {
            "peak" => Detector::Peak,
            "rms" => Detector::Rms,
            _ => {
                return Err(EngineError::new(
                    "INVALID_ROUTE",
                    "duck detector must be peak or rms",
                ));
            }
        };
        let band = duck
            .band
            .as_ref()
            .map(|band| eq::band_limit_processor(band.low_hz, band.high_hz, sample_rate))
            .transpose()?;
        Ok(Self {
            duck: duck.clone(),
            detector,
            band,
            attack: time_coefficient(duck.attack_ms, sample_rate),
            release: time_coefficient(duck.release_ms, sample_rate),
            hold_frames: (duck.hold_ms * 0.001 * f64::from(sample_rate)).round() as usize,
            hold_remaining: 0,
            envelope: 0.0,
        })
    }

    pub(crate) fn process(
        &mut self,
        program: &mut DecodedAudio,
        detector_audio: &DecodedAudio,
    ) -> Result<()> {
        if !aligned(program, detector_audio) {
            return Err(EngineError::new(
                "INVALID_IR",
                "duck program and detector must be aligned stereo audio",
            ));
        }
        let mut filtered = detector_audio.clone();
        if let Some(band) = &mut self.band {
            let frames = filtered.frames();
            band.process_range(&mut filtered, 0, frames)?;
        }
        for frame in 0..program.frames() {
            let detected = stereo_level(
                f64::from(filtered.data[0][frame]),
                f64::from(filtered.data[1][frame]),
                self.detector,
            );
            if detected >= self.envelope {
                self.envelope = self.attack * self.envelope + (1.0 - self.attack) * detected;
                self.hold_remaining = self.hold_frames;
            } else if self.hold_remaining > 0 {
                self.hold_remaining -= 1;
            } else {
                self.envelope = self.release * self.envelope + (1.0 - self.release) * detected;
            }
            let gain = 10.0_f64.powf(self.duck.amount_db * self.envelope.clamp(0.0, 1.0) / 20.0);
            for channel in 0..2 {
                let output = f64::from(program.data[channel][frame]) * gain;
                if !output.is_finite() {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "duck output became non-finite",
                    ));
                }
                program.data[channel][frame] = output as f32;
            }
        }
        Ok(())
    }

    pub(crate) fn checkpoint(&self) -> Value {
        json!({
            "kind": "duck",
            "version": "1",
            "holdRemaining": self.hold_remaining,
            "envelopeBits": self.envelope.to_bits().to_string(),
            "band": self.band.as_ref().map(EffectProcessor::checkpoint),
        })
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let state: DuckCheckpoint = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "duck checkpoint state is malformed")
        })?;
        if state.kind != "duck"
            || state.version != "1"
            || state.hold_remaining > self.hold_frames
            || state.band.is_some() != self.band.is_some()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "duck checkpoint topology or hold extent is incompatible",
            ));
        }
        let bits = state.envelope_bits.parse::<u64>().map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "duck checkpoint envelope bits are malformed",
            )
        })?;
        if bits.to_string() != state.envelope_bits {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "duck checkpoint envelope bits are not canonical",
            ));
        }
        let envelope = f64::from_bits(bits);
        if !envelope.is_finite() || envelope < 0.0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "duck checkpoint envelope is outside its domain",
            ));
        }
        if let (Some(processor), Some(band)) = (&mut self.band, &state.band) {
            processor.restore_checkpoint(band)?;
        }
        self.hold_remaining = state.hold_remaining;
        self.envelope = envelope;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::f64::consts::PI;

    fn config(
        amount: f64,
        attack: f64,
        release: f64,
        hold: f64,
        detector: &str,
        band: Option<(f64, f64)>,
    ) -> DuckIr {
        serde_json::from_value(json!({
            "source": { "kind": "bus", "bus": "detector" },
            "amountDb": amount,
            "attackMs": attack,
            "releaseMs": release,
            "holdMs": hold,
            "detector": detector,
            "band": band.map(|(low, high)| json!({ "lowHz": low, "highHz": high })),
        }))
        .unwrap()
    }

    fn stereo(value: f32, frames: usize, sample_rate: u32) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![vec![value; frames], vec![value; frames]],
        }
    }

    #[test]
    fn full_scale_detector_reaches_exact_amount_and_preserves_stereo_image() {
        let mut program = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.5; 32], vec![0.125; 32]],
        };
        let detector = stereo(1.0, 32, 48_000);
        process(
            &mut program,
            &detector,
            &config(-6.0, 0.0, 0.0, 0.0, "peak", None),
        )
        .unwrap();
        let expected = 0.5 * 10.0_f64.powf(-6.0 / 20.0);
        assert!((f64::from(program.data[0][31]) - expected).abs() < 1.0e-7);
        assert!((program.data[1][31] / program.data[0][31] - 0.25).abs() < 1.0e-6);
    }

    #[test]
    fn peak_rms_attack_release_and_hold_have_distinct_bounded_semantics() {
        let detector = DecodedAudio {
            channels: 2,
            sample_rate: 1_000,
            data: vec![vec![1.0; 40], vec![0.0; 40]],
        };
        let mut peak = stereo(1.0, 40, 1_000);
        let mut rms = peak.clone();
        process(
            &mut peak,
            &detector,
            &config(-12.0, 10.0, 10.0, 0.0, "peak", None),
        )
        .unwrap();
        process(
            &mut rms,
            &detector,
            &config(-12.0, 10.0, 10.0, 0.0, "rms", None),
        )
        .unwrap();
        assert!(
            peak.data[0][0] > peak.data[0][39],
            "attack must deepen attenuation over time"
        );
        assert!(
            peak.data[0][39] < rms.data[0][39],
            "peak must detect one hot channel above stereo RMS"
        );

        let mut held = stereo(1.0, 8, 1_000);
        let detector = DecodedAudio {
            channels: 2,
            sample_rate: 1_000,
            data: vec![vec![1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]; 2],
        };
        process(
            &mut held,
            &detector,
            &config(-12.0, 0.0, 0.0, 2.0, "peak", None),
        )
        .unwrap();
        assert_eq!(held.data[0][0], held.data[0][2]);
        assert_eq!(held.data[0][3], 1.0);

        let mut released = stereo(1.0, 40, 1_000);
        let detector = DecodedAudio {
            channels: 2,
            sample_rate: 1_000,
            data: vec![
                [vec![1.0; 10], vec![0.0; 30]].concat(),
                [vec![1.0; 10], vec![0.0; 30]].concat(),
            ],
        };
        process(
            &mut released,
            &detector,
            &config(-12.0, 0.0, 10.0, 0.0, "peak", None),
        )
        .unwrap();
        assert!(
            released.data[0][10] < released.data[0][39],
            "release must recover gradually"
        );
    }

    #[test]
    fn detector_band_changes_control_response_without_filtering_program_audio() {
        let sample_rate = 48_000;
        let frames = sample_rate as usize;
        let sine = |frequency: f64| {
            let data = (0..frames)
                .map(|frame| {
                    (2.0 * PI * frequency * frame as f64 / f64::from(sample_rate)).sin() as f32
                })
                .collect::<Vec<_>>();
            DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![data.clone(), data],
            }
        };
        let duck = config(-12.0, 0.0, 0.0, 0.0, "peak", Some((4_000.0, 6_000.0)));
        let mut low_program = stereo(1.0, frames, sample_rate);
        let mut high_program = low_program.clone();
        process(&mut low_program, &sine(100.0), &duck).unwrap();
        process(&mut high_program, &sine(5_000.0), &duck).unwrap();
        let mean = |audio: &DecodedAudio| {
            audio.data[0][frames / 2..]
                .iter()
                .map(|sample| f64::from(*sample))
                .sum::<f64>()
                / (frames / 2) as f64
        };
        assert!(mean(&high_program) < mean(&low_program) * 0.7);

        let mut untouched = sine(440.0);
        let before = untouched.clone();
        process(&mut untouched, &stereo(0.0, frames, sample_rate), &duck).unwrap();
        assert_eq!(untouched.data, before.data);
    }

    #[test]
    fn retained_duck_state_is_byte_exact_across_nonuniform_partitions() {
        for sample_rate in [44_100, 48_000, 96_000] {
            let frames = 8_193;
            let source = DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![
                    (0..frames)
                        .map(|frame| ((frame as f64 * 0.019).sin() * 0.7) as f32)
                        .collect(),
                    (0..frames)
                        .map(|frame| ((frame as f64 * 0.031).cos() * 0.4) as f32)
                        .collect(),
                ],
            };
            let detector = DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![
                    (0..frames)
                        .map(|frame| {
                            ((frame as f64 * 0.071).sin().abs()
                                * if frame % 997 < 113 { 1.0 } else { 0.15 })
                                as f32
                        })
                        .collect(),
                    (0..frames)
                        .map(|frame| ((frame as f64 * 0.043).cos().abs() * 0.6) as f32)
                        .collect(),
                ],
            };
            let duck = config(-13.0, 7.25, 39.5, 3.0, "rms", Some((180.0, 7_400.0)));
            let mut whole = source.clone();
            process(&mut whole, &detector, &duck).unwrap();

            let mut retained = DuckProcessor::new(&duck, sample_rate).unwrap();
            let mut partitioned = vec![Vec::with_capacity(frames), Vec::with_capacity(frames)];
            let mut start = 0;
            let mut partition = 1;
            while start < frames {
                let end = (start + partition).min(frames);
                let mut program_block = DecodedAudio {
                    channels: 2,
                    sample_rate,
                    data: source
                        .data
                        .iter()
                        .map(|channel| channel[start..end].to_vec())
                        .collect(),
                };
                let detector_block = DecodedAudio {
                    channels: 2,
                    sample_rate,
                    data: detector
                        .data
                        .iter()
                        .map(|channel| channel[start..end].to_vec())
                        .collect(),
                };
                retained
                    .process(&mut program_block, &detector_block)
                    .unwrap();
                for (output, block) in partitioned.iter_mut().zip(program_block.data) {
                    output.extend(block);
                }
                start = end;
                partition = partition % 512 + 1;
            }
            assert_eq!(partitioned, whole.data, "sample rate {sample_rate}");
        }
    }
}
