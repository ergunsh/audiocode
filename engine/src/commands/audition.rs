//! Work on the emitted samples directly. No project, registry, cache or
//! second render is needed to join takes or meter an isolated copy.
use crate::analysis::{envelope, measurements::measure};
use crate::audio::{
    buffer::DecodedAudio,
    clip_adaptation,
    resample::resample_range,
    wav::{decode_wav, decode_wav_frames, encode_wav},
};
use crate::error::{EngineError, Result};
use crate::ir::{
    canonical::sha256_prefixed,
    types::{EffectIr, EqBandIr},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const RATE: u32 = 48_000;
const GAP: usize = RATE as usize / 4;
const FADE_IN: usize = RATE as usize * 3 / 1000;
const FADE_OUT: usize = RATE as usize * 12 / 1000;

#[derive(Deserialize)]
struct Take {
    path: PathBuf,
    hash: String,
    level: f64,
    peak: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum First {
    Saved(Take),
    Reference { path: PathBuf, start: usize },
}

#[derive(Deserialize)]
struct Options {
    frames: usize,
    after: Take,
    first: Option<First>,
    inspect: bool,
}

fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_AUDITION", message)
}

impl Take {
    fn read(&self, frames: usize) -> Result<DecodedAudio> {
        let bytes = fs::read(&self.path)?;
        let mismatch = || invalid("The saved audio does not match its render.");
        if sha256_prefixed(&bytes) != self.hash {
            return Err(mismatch());
        }
        let audio = decode_wav(&bytes)?;
        if audio.sample_rate != RATE || audio.channels != 2 || audio.frames() != frames {
            return Err(mismatch());
        }
        Ok(audio)
    }
}

fn reference(bytes: &[u8], start: usize, frames: usize) -> Result<DecodedAudio> {
    let short =
        || invalid("Reference ends before the passage. Choose an earlier offset or fewer bars.");
    let end = start.checked_add(frames).ok_or_else(short)?;
    // Whole seconds keep input and output phases aligned at any integer
    // rate. Leave a second on both sides for the sinc kernel. Unusual
    // rates below 8 kHz use the entire source for boundary handling.
    let mut origin = 0;
    let source = decode_wav_frames(bytes, |rate, len| {
        if rate < 8000 {
            return 0..len;
        }
        let from = (start / RATE as usize).saturating_sub(1);
        let to = end.div_ceil(RATE as usize) + 1;
        origin = from * RATE as usize;
        from.saturating_mul(rate as usize).min(len)..to.saturating_mul(rate as usize).min(len)
    })?;
    let mut audio =
        resample_range(&source, RATE, Some(start - origin..end - origin)).map_err(|error| {
            if error.code == "INVALID_TIME_RANGE" {
                short()
            } else {
                error
            }
        })?;
    if audio.channels == 1 {
        audio.data.push(audio.data[0].clone());
        audio.channels = 2;
    }
    Ok(audio)
}

fn low_end(audio: &DecodedAudio) -> Result<Value> {
    let mut low = audio.clone();
    crate::dsp::eq::process_at(
        0,
        &mut low,
        &EffectIr::Eq {
            id: "low".into(),
            bands: vec![EqBandIr::Lowpass {
                frequency: json!({"unit":"hz","value":120}),
                q: json!({"unit":"q","value":std::f64::consts::FRAC_1_SQRT_2}),
            }],
            structural_hash: "audition-lowpass".into(),
        },
        0,
        0,
    )?;
    Ok(serde_json::to_value(envelope::measure(&low).rms)?)
}

fn pair(mut first: DecodedAudio, mut after: DecodedAudio, gains_db: [f64; 2]) -> Result<Vec<u8>> {
    let frames = first.frames();
    for (audio, db) in [&mut first, &mut after].into_iter().zip(gains_db) {
        let gain = 10.0_f32.powf(db as f32 / 20.0);
        // Same clip envelope, f32 gain order and PCM24 quantizer as rendering
        // the two disjoint clips on a unity bus.
        clip_adaptation::fade(&mut audio.data, FADE_IN, FADE_OUT);
        for sample in audio.data.iter_mut().flatten() {
            *sample *= gain;
            if !sample.is_finite() || sample.abs() >= 1.0 {
                return Err(invalid("The comparison clipped."));
            }
        }
    }
    for (channel, next) in first.data.iter_mut().zip(after.data) {
        channel.reserve(GAP + frames);
        channel.resize(frames + GAP, 0.0);
        channel.extend(next);
    }
    encode_wav(&first, "wav-pcm24")
}

pub(crate) fn run(options: &str, output: &Path) -> Result<Value> {
    let Options {
        frames,
        after,
        first,
        inspect,
    } = serde_json::from_str(options)?;
    if first.is_some() && !(FADE_OUT..=16 * 1024 * 1024).contains(&frames) {
        return Err(invalid(
            "Choose an audible passage up to 128 MiB of stereo PCM.",
        ));
    }
    let audio = after.read(frames)?;
    let mut result = json!({});
    if inspect {
        result["rms"] = low_end(&audio)?;
    }
    let (before, level, peak) = match first {
        None => return Ok(result),
        Some(First::Saved(take)) => (take.read(frames)?, take.level, take.peak),
        Some(First::Reference { path, start }) => {
            let excerpt = reference(&fs::read(path)?, start, frames)?;
            let m = measure(&excerpt, true);
            let silent = || invalid("Choose a longer, audible passage for comparison.");
            let level = m
                .loudness
                .as_ref()
                .and_then(|l| l.integrated.value.as_ref())
                .ok_or_else(silent)?
                .value;
            let peak = m.peak.true_peak.value.as_ref().ok_or_else(silent)?.value;
            result["measurements"] = serde_json::to_value(m)?;
            (excerpt, level, peak)
        }
    };
    if inspect {
        result["priorRms"] = low_end(&before)?;
    }
    let target = (-18.0_f64)
        .min(level - peak - 2.0)
        .min(after.level - after.peak - 2.0);
    let bytes = pair(before, audio, [target - level, target - after.level])?;
    fs::File::create_new(output)?.write_all(&bytes)?;
    result["comparison"] = json!({
        "hash":sha256_prefixed(&bytes),
        "targetLufs":target,
        "secondAt":frames as f64 / f64::from(RATE) + 0.25
    });
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::resample::resample;

    #[test]
    fn late_mono_reference_matches_full_conversion_and_rejects_short_input() {
        let original = DecodedAudio {
            sample_rate: 44_100,
            channels: 1,
            data: vec![(0..44_100 * 5).map(|i| (i as f32 * 0.13).sin()).collect()],
        };
        let bytes = encode_wav(&original, "wav-pcm24").unwrap();
        let full = resample(&decode_wav(&bytes).unwrap(), RATE).unwrap();
        for start in [0, 100_123, full.frames() - 2400] {
            let part = reference(&bytes, start, 2400).unwrap();
            assert_eq!(part.data[0], full.data[0][start..start + 2400]);
            assert_eq!(part.data[1], part.data[0]);
        }
        assert!(reference(&bytes, full.frames() - 2399, 2400).is_err());
        assert!(reference(&bytes, usize::MAX, 2400).is_err());
    }
}
