//! Bounded acceptance for moving graph/effect delay state.

use super::delay::Delay;
use super::delay_effect::DelayEffectProcessor;
use super::processor::{EffectProcessor, Inputs, ProcessContext, Processor};
use crate::audio::buffer::{AudioBlock, DecodedAudio};
use crate::ir::control::control_json;
use crate::ir::types::{DelayEffectIr, EffectIr};
use serde_json::{Value, json};

fn curve(unit: &str, points: Value) -> Value {
    json!({
        "kind": "control-v1",
        "control": control_json("curve", unit, "project", points, vec![]),
    })
}

fn ms_curve(first: f64, second: f64) -> Value {
    curve(
        "ms",
        json!({"points":[
            {"at":{"unit":"ms","value":0.0},"value":{"unit":"ms","value":first}},
            {"at":{"unit":"ms","value":50.0},"value":{"unit":"ms","value":second}}
        ],"interpolation":"linear"}),
    )
}

fn graph_parameters(time: Value) -> Value {
    json!({
        "time": time,
        "feedback":{"unit":"norm","value":0.0},
        "damping":{"unit":"norm","value":0.0},
        "maxTail":{"unit":"ms","value":12.0}
    })
}

fn render_graph_with_extent(
    parameters: &Value,
    rate: u32,
    frames: usize,
    chunk: usize,
    source_frame: usize,
    input_end: usize,
) -> Vec<Vec<f32>> {
    let mut delay = Delay::new(parameters, rate).unwrap();
    delay.configure_input_end(Some(input_end)).unwrap();
    delay.initialize(0).unwrap();
    let mut output = vec![vec![0.0; frames], vec![0.0; frames]];
    let mut offset = 0;
    while offset < frames {
        let n = chunk.min(frames - offset);
        let mut source = AudioBlock::new();
        if source_frame >= offset && source_frame < offset + n {
            source.left[source_frame - offset] = 1.0;
            source.right[source_frame - offset] = -0.5;
        }
        let mut out = AudioBlock::new();
        let ctx = ProcessContext {
            stochastic: None,
            sample_rate: rate,
            absolute_frame: offset,
            frames: n,
        };
        delay
            .process(
                &ctx,
                Inputs::new(std::slice::from_ref(&source), &[0]),
                &mut out,
            )
            .unwrap();
        output[0][offset..offset + n].copy_from_slice(&out.left[..n]);
        output[1][offset..offset + n].copy_from_slice(&out.right[..n]);
        offset += n;
    }
    output
}

fn render_graph(parameters: &Value, rate: u32, frames: usize, chunk: usize) -> Vec<Vec<f32>> {
    render_graph_with_extent(parameters, rate, frames, chunk, 0, frames)
}

fn effect_ir(time: Value) -> EffectIr {
    EffectIr::Delay(Box::new(DelayEffectIr {
        id: "moving".into(),
        time,
        feedback: json!({"unit":"norm","value":0.0}),
        damping: json!({"unit":"norm","value":0.0}),
        stereo: "mono".into(),
        mix: json!({"unit":"norm","value":1.0}),
        max_tail: json!({"unit":"ms","value":12.0}),
        clock: None,
        structural_hash: "test".into(),
    }))
}

fn render_effect(effect: &EffectIr, rate: u32, frames: usize, chunks: &[usize]) -> DecodedAudio {
    let mut audio = DecodedAudio {
        channels: 2,
        sample_rate: rate,
        data: vec![vec![0.0; frames], vec![0.0; frames]],
    };
    audio.data[0][0] = 1.0;
    audio.data[1][0] = -0.5;
    let mut processor = DelayEffectProcessor::new(effect, rate, 120.0).unwrap();
    processor.initialize(0).unwrap();
    let mut offset = 0;
    for &requested in chunks {
        if offset == frames {
            break;
        }
        let end = (offset + requested).min(frames);
        processor
            .process_range_at(&mut audio, offset, end, 0, 0)
            .unwrap();
        offset = end;
    }
    if offset < frames {
        processor
            .process_range_at(&mut audio, offset, frames, 0, 0)
            .unwrap();
    }
    audio
}

#[test]
fn moving_graph_delay_is_partition_invariant_and_has_bounded_tail() {
    for rate in [44_100, 48_000, 96_000] {
        let parameters = graph_parameters(ms_curve(2.5, 5.5));
        let whole = render_graph(&parameters, rate, rate as usize / 10, 512);
        let split = render_graph(&parameters, rate, rate as usize / 10, 37);
        assert_eq!(whole, split, "rate={rate}");
        let nonzero = whole[0].iter().position(|x| x.abs() > 1.0e-6).unwrap();
        assert!(nonzero >= (rate as f64 * 0.002).floor() as usize);
        let authored = rate as usize / 50;
        let total = authored + rate as usize / 40;
        let tail = render_graph_with_extent(&parameters, rate, total, 37, authored - 1, authored);
        assert!(
            tail[0][authored..authored + rate as usize / 200]
                .iter()
                .any(|sample| sample.abs() > 1.0e-6),
            "rate={rate}: missing finite tail"
        );
        let cutoff = authored + rate as usize * 12 / 1000;
        assert!(
            tail[0][cutoff..].iter().all(|sample| *sample == 0.0),
            "rate={rate}: tail exceeded maxTail"
        );
    }
}

#[test]
fn moving_effect_delay_is_exact_across_chunks_and_checkpoint_rejects_motion_change() {
    for rate in [44_100, 48_000, 96_000] {
        let effect = effect_ir(ms_curve(2.5, 5.5));
        let whole = render_effect(&effect, rate, rate as usize / 20, &[usize::MAX]);
        let split = render_effect(&effect, rate, rate as usize / 20, &[1, 127, 511, 512, 513]);
        assert_eq!(whole.data, split.data, "rate={rate}");

        let frames = rate as usize / 20;
        let mut running = DecodedAudio {
            channels: 2,
            sample_rate: rate,
            data: vec![vec![0.0; frames], vec![0.0; frames]],
        };
        running.data[0][0] = 1.0;
        let mut first = DelayEffectProcessor::new(&effect, rate, 120.0).unwrap();
        first.initialize(0).unwrap();
        first
            .process_range_at(&mut running, 0, frames / 2, 0, 0)
            .unwrap();
        let checkpoint = first.checkpoint();
        let changed = effect_ir(ms_curve(3.5, 6.5));
        let mut restored = DelayEffectProcessor::new(&changed, rate, 120.0).unwrap();
        assert_eq!(
            restored.restore_checkpoint(&checkpoint).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
        let mut continuation = running.clone();
        first
            .process_range_at(&mut continuation, frames / 2, frames, 0, 0)
            .unwrap();
        let mut resumed = DelayEffectProcessor::new(&effect, rate, 120.0).unwrap();
        resumed.restore_checkpoint(&checkpoint).unwrap();
        resumed
            .process_range_at(&mut running, frames / 2, frames, 0, 0)
            .unwrap();
        assert_eq!(continuation.data, running.data);
    }
}

#[test]
fn moving_delay_fractional_read_head_has_causal_half_sample_impulse() {
    let rate = 1_000;
    let parameters = graph_parameters(curve(
        "ms",
        json!({
            "points":[
                {"at":{"unit":"ms","value":0.0},"value":{"unit":"ms","value":2.5}},
                {"at":{"unit":"ms","value":20.0},"value":{"unit":"ms","value":2.5}}
            ],"interpolation":"step"
        }),
    ));
    let rendered = render_graph(&parameters, rate, 12, 12);
    assert_eq!(rendered[0][0], 0.0);
    assert_eq!(rendered[0][1], 0.0);
    assert_eq!(rendered[0][2].to_bits(), 0.5f32.to_bits());
    assert_eq!(rendered[0][3].to_bits(), 0.5f32.to_bits());
    assert_eq!(rendered[1][2].to_bits(), (-0.25f32).to_bits());
    assert_eq!(rendered[1][3].to_bits(), (-0.25f32).to_bits());
}

#[test]
fn moving_delay_retains_raw_live_ring_while_enforcing_offline_checkpoint_bound() {
    let parameters = graph_parameters(curve(
        "ms",
        json!({
            "points":[
                {"at":{"unit":"ms","value":0.0},"value":{"unit":"ms","value":60000.0}},
                {"at":{"unit":"ms","value":1.0},"value":{"unit":"ms","value":60000.0}}
            ],"interpolation":"step"
        }),
    ));
    let error = match Delay::new(&parameters, 96_000) {
        Ok(_) => panic!("oversized moving delay was admitted"),
        Err(error) => error,
    };
    assert_eq!(error.code, "RESOURCE_LIMIT");

    let storage = super::processor::HistoryStorage::Live;
    let bytes = super::delay::ring_state_bound(&parameters, 96_000, storage).unwrap();
    let live = Delay::with_storage(&parameters, 96_000, storage).unwrap();
    assert_eq!(live.prepared_state_bytes_bound().unwrap(), bytes);
    assert_eq!(bytes, (60 * 96_000 + 2) * size_of::<[f32; 2]>() + 1024);
}
