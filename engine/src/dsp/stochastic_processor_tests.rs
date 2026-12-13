//! Focused tests for the processor-level stochastic state owner.
//!
//! The module is registered by the stochastic processor integration.  It uses
//! the real multiply-control processor so the tests cover context threading,
//! rather than testing the seed state in isolation.

use super::control::MultiplyControl;
use super::generator::Dc;
use super::processor::{Inputs, ProcessContext, Processor};
use super::stochastic_processor::wrap;
use crate::audio::buffer::AudioBlock;
use crate::ir::control::control_json;
use crate::ir::types::ControlIr;
use serde_json::{Value, json};

const RATE: u32 = 48_000;

fn control(kind: &str, seed: Value, rate: Option<f64>) -> ControlIr {
    let mut parameters = json!({
        "algorithm": "stochastic-control-v1",
        "randomStreamId": "processor-test",
        "seed": seed
    });
    if matches!(kind, "sample-hold" | "random-walk") {
        parameters["interpolation"] = json!("linear");
    }
    if let Some(rate) = rate {
        parameters["rate"] = json!({"unit":"hz", "value":rate});
    }
    if kind == "random-walk" {
        parameters["step"] = json!({"unit":"norm", "value":0.2});
    }
    let value = control_json(kind, "bipolar", "project", parameters, vec![]);
    let control: ControlIr = serde_json::from_value(value).unwrap();
    crate::ir::control::validate_control(&control, false).unwrap();
    control
}

fn processor(control: &ControlIr, seed: i64) -> Box<dyn Processor> {
    let control_wire = json!({
        "type": control.kind,
        "unit": control.unit,
        "scope": control.scope,
        "parameters": control.parameters,
        "inputs": [],
        "structuralHash": control.structural_hash
    });
    let parameters = json!({
        "control": {
            "kind": "control-v1",
            "control": control_wire
        }
    });
    let inner = Box::new(MultiplyControl::new(&parameters).unwrap());
    wrap(inner, &parameters, seed).unwrap()
}

fn source(start: usize, frames: usize) -> AudioBlock {
    let mut block = AudioBlock::new();
    for frame in 0..frames {
        let frame = start + frame;
        block.left[frame - start] = 0.25 + frame as f32 * 0.001;
        block.right[frame - start] = -0.5 + frame as f32 * 0.002;
    }
    block
}

fn process(
    processor: &mut dyn Processor,
    input: &AudioBlock,
    absolute_frame: usize,
    frames: usize,
) -> AudioBlock {
    let mut output = AudioBlock::new();
    output.clear(frames);
    processor
        .process(
            &ProcessContext {
                stochastic: None,
                sample_rate: RATE,
                absolute_frame,
                frames,
            },
            Inputs::new(std::slice::from_ref(input), &[0]),
            &mut output,
        )
        .unwrap();
    output
}

fn concat(parts: &[AudioBlock], lengths: &[usize]) -> (Vec<f32>, Vec<f32>) {
    let capacity = lengths.iter().sum();
    let mut left = Vec::with_capacity(capacity);
    let mut right = Vec::with_capacity(capacity);
    for (part, &length) in parts.iter().zip(lengths) {
        let take = length.min(part.left.len());
        left.extend_from_slice(&part.left[..take]);
        right.extend_from_slice(&part.right[..take]);
    }
    (left, right)
}

fn render(processor: &mut dyn Processor, start: usize, frames: usize) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut at = start;
    while left.len() < frames {
        let count = (frames - left.len()).min(crate::audio::buffer::BLOCK_SIZE);
        let input = source(at, count);
        let output = process(processor, &input, at, count);
        left.extend_from_slice(&output.left[..count]);
        right.extend_from_slice(&output.right[..count]);
        at += count;
    }
    (left, right)
}

#[test]
fn root_seed_changes_output_but_local_seed_is_root_independent() {
    let global = control("random-bipolar", Value::Null, None);
    let local = control("random-bipolar", json!(17), None);
    let input = source(0, 8);

    let mut a = processor(&global, 11);
    let mut same = processor(&global, 11);
    let mut changed = processor(&global, 12);
    let a = process(a.as_mut(), &input, 0, 8);
    let same = process(same.as_mut(), &input, 0, 8);
    let changed = process(changed.as_mut(), &input, 0, 8);
    assert_eq!(a.left, same.left);
    assert_eq!(a.right, same.right);
    assert_ne!(a.left, changed.left);

    let mut local_a = processor(&local, 11);
    let mut local_b = processor(&local, 12);
    let local_a = process(local_a.as_mut(), &input, 0, 8);
    let local_b = process(local_b.as_mut(), &input, 0, 8);
    assert_eq!(local_a.left, local_b.left);
    assert_eq!(local_a.right, local_b.right);
}

#[test]
fn arbitrary_block_partitions_match_one_contiguous_process() {
    let control = control("sample-hold", Value::Null, Some(7.0));

    let mut whole = processor(&control, 31);
    let expected = render(whole.as_mut(), 0, 257);

    let mut split = processor(&control, 31);
    let parts = [
        process(split.as_mut(), &source(0, 3), 0, 3),
        process(split.as_mut(), &source(3, 61), 3, 61),
        process(split.as_mut(), &source(64, 127), 64, 127),
        process(split.as_mut(), &source(191, 66), 191, 66),
    ];
    let (left, right) = concat(&parts, &[3, 61, 127, 66]);
    assert_eq!(left, expected.0);
    assert_eq!(right, expected.1);
}

#[test]
fn checkpoint_restore_and_fresh_absolute_initialization_are_exact() {
    let control = control("random-walk", Value::Null, Some(1_000.0));

    let mut full = processor(&control, 9);
    let expected = render(full.as_mut(), 0, 1_024);

    let mut prefix = processor(&control, 9);
    let _ = render(prefix.as_mut(), 0, 517);
    let checkpoint = prefix.checkpoint_at(517).unwrap().unwrap();
    let mut restored = processor(&control, 9);
    restored.restore_checkpoint_at(&checkpoint, 517).unwrap();
    let tail = render(restored.as_mut(), 517, 507);
    assert_eq!(tail.0, expected.0[517..1024]);
    assert_eq!(tail.1, expected.1[517..1024]);

    let mut anchored = processor(&control, 9);
    anchored.initialize(517).unwrap();
    let anchored_tail = render(anchored.as_mut(), 517, 507);
    assert_eq!(anchored_tail.0, expected.0[517..1024]);
    assert_eq!(anchored_tail.1, expected.1[517..1024]);
}

#[test]
fn unseeded_processor_keeps_legacy_checkpoint_behavior() {
    let parameters = json!({"value": 0.75});
    let inner = Box::new(Dc::new(&parameters).unwrap());
    let mut processor = wrap(inner, &parameters, 123).unwrap();
    assert_eq!(processor.checkpoint_at(0).unwrap(), None);
    let input = source(0, 4);
    let output = process(processor.as_mut(), &input, 0, 4);
    assert_eq!(output.left[..4], [0.75; 4]);
    assert_eq!(output.right[..4], [0.75; 4]);
}
