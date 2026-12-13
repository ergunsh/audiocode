//! Kernel-level acceptance only. Full PR-10 also requires ordinary SDK clips,
//! canonical admission, prepared-object caching and offline/dev execution.
use audiocode_stretch::Quality;
use serde_json::json;
use std::{
    fs,
    io::{BufWriter, Write},
    path::Path,
};

// Exercise the real engine phase kernel; do not duplicate its DSP here.
#[allow(dead_code)]
#[path = "../../../src/audio/buffer.rs"]
mod buffer;
#[allow(dead_code)]
#[path = "../../../src/error.rs"]
mod error;
#[allow(dead_code)]
#[path = "../../../src/audio/resample.rs"]
mod resample;

#[allow(dead_code)]
#[path = "../../../src/audio/clip_adaptation.rs"]
mod clip_adaptation;
#[allow(dead_code)]
#[path = "../../../src/value.rs"]
mod value;

fn adapt(
    input: &[Vec<f32>],
    frames: usize,
    rate: u32,
    shift: i32,
    quality: Quality,
) -> Vec<Vec<f32>> {
    clip_adaptation::stretch_pitch(
        input,
        frames,
        rate,
        f64::from(shift),
        match quality {
            Quality::Preview => "preview",
            Quality::Final => "final",
        },
    )
    .unwrap()
}

fn save(root: &Path, name: &str, output: &[Vec<f32>]) {
    let mut file = BufWriter::new(fs::File::create(root.join(name)).unwrap());
    for channel in output {
        for sample in channel {
            assert!(sample.is_finite());
            file.write_all(&sample.to_le_bytes()).unwrap();
        }
    }
    file.flush().unwrap();
}

fn main() {
    let root = std::env::args()
        .nth(1)
        .expect("output directory is required");
    let root = Path::new(&root);
    fs::create_dir_all(root).unwrap();
    let mut cases = Vec::new();
    for rate in [44_100, 48_000, 96_000] {
        for quality in [Quality::Preview, Quality::Final] {
            for ratio in [0.75, 1.0, 1.5] {
                for shift in [-12, -5, 0, 7, 12] {
                    let source_frames = rate as usize * 2;
                    let frames = (source_frames as f64 * ratio).round() as usize;
                    let input: Vec<Vec<f32>> = (0..2)
                        .map(|c| {
                            (0..source_frames)
                                .map(|i| {
                                    (0.2 * (2.0
                                        * std::f64::consts::PI
                                        * (440.0 + 173.0 * c as f64)
                                        * i as f64
                                        / f64::from(rate)
                                        + 0.31 * c as f64)
                                        .sin()) as f32
                                })
                                .collect()
                        })
                        .collect();
                    let output = adapt(&input, frames, rate, shift, quality);
                    let again = adapt(&input, frames, rate, shift, quality);
                    assert!(
                        output
                            .iter()
                            .flatten()
                            .zip(again.iter().flatten())
                            .all(|(a, b)| a.to_bits() == b.to_bits())
                    );
                    let file = format!("tone-{rate}-{quality:?}-{ratio}-{shift}.f32");
                    save(root, &file, &output);
                    cases.push(json!({"kind":"tone", "file":file,"sampleRate":rate,"sourceFrames":source_frames,"frames":frames,"ratio":ratio,"shift":shift,"quality":format!("{quality:?}"),"frequencies":[440,613]}));
                }
            }
            for source_frames in [1, 3, 37, 1000, rate as usize] {
                for ratio in [0.75, 1.0, 1.5] {
                    for shift in [-12, -5, 0, 7, 12] {
                        let frames = ((source_frames as f64 * ratio).round() as usize).max(1);
                        let attacks = if source_frames > 1000 {
                            vec![0, source_frames / 2, source_frames - 1]
                        } else {
                            vec![0]
                        };
                        let mut input = vec![vec![0.0; source_frames]; 2];
                        for &frame in &attacks {
                            input[0][frame] = 0.5;
                            input[1][frame] = 0.25;
                        }
                        let output = adapt(&input, frames, rate, shift, quality);
                        let file = format!(
                            "impulse-{rate}-{quality:?}-{source_frames}-{ratio}-{shift}.f32"
                        );
                        save(root, &file, &output);
                        cases.push(json!({"kind":"impulse","file":file,"sampleRate":rate,"sourceFrames":source_frames,"frames":frames,"ratio":ratio,"shift":shift,"quality":format!("{quality:?}"),"attacks":attacks}));
                    }
                }
            }
        }
    }
    fs::write(
        root.join("cases.json"),
        serde_json::to_vec_pretty(&cases).unwrap(),
    )
    .unwrap();
    println!("Wrote {} deterministic native kernel cases", cases.len());
}
