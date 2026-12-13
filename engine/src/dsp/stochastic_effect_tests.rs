//! Focused lifecycle checks for project-scoped stochastic effect parameters.

use super::eq::EqEffectProcessor;
use super::processor::EffectProcessor;
use super::reverb::ReverbEffectProcessor;
use super::route_fader::RouteFader;
use super::{compressor::CompressorState, delay_effect::DelayEffectProcessor};
use crate::audio::buffer::DecodedAudio;
use crate::ir::control::control_json;
use crate::ir::route_control::RouteValue;
use crate::ir::types::{CompressorEffectIr, EffectIr, EqBandIr, ReverbEffectIr};
use serde_json::{Value, json};

const RATE: u32 = 48_000;

fn stochastic(kind: &str, unit: &str, rate: f64, seed: Value) -> Value {
    let mut parameters = json!({
        "algorithm":"stochastic-control-v1",
        "randomStreamId":"effect-test",
        "seed":seed,
        "rate":{"unit":"hz","value":rate},
        "interpolation":"linear"
    });
    if kind == "random-walk" {
        parameters["step"] = json!({"unit":"norm","value":0.2});
    }
    json!({"kind":"control-v1","control":control_json(
        kind, unit, "project", parameters, vec![]
    )})
}

fn mapped_stochastic(kind: &str, rate: f64, seed: Value, unit: &str, lo: f64, hi: f64) -> Value {
    let source = stochastic(kind, "bipolar", rate, seed);
    let source_control = source["control"].clone();
    json!({"kind":"control-v1","control":control_json(
        "map", unit, "project",
        json!({
            "input":[{"unit":"bipolar","value":-1.0},{"unit":"bipolar","value":1.0}],
            "output":[{"unit":unit,"value":lo},{"unit":unit,"value":hi}],
            "curve":"linear"
        }),
        vec![source_control]
    )})
}

fn stochastic_frequency(rate: f64) -> Value {
    mapped_stochastic("sample-hold", rate, Value::Null, "hz", 300.0, 8_000.0)
}

fn audio(frames: usize) -> DecodedAudio {
    DecodedAudio {
        channels: 2,
        sample_rate: RATE,
        data: vec![
            (0..frames)
                .map(|i| (i as f32 * 0.013).sin() * 0.4)
                .collect(),
            (0..frames)
                .map(|i| (i as f32 * 0.017).cos() * 0.25)
                .collect(),
        ],
    }
}

fn delay(mix: Value) -> EffectIr {
    EffectIr::Delay(Box::new(crate::ir::types::DelayEffectIr {
        id: "stochastic-delay".into(),
        time: json!({"unit":"ms","value":1.0}),
        feedback: json!({"unit":"norm","value":0.2}),
        damping: json!({"unit":"norm","value":0.1}),
        stereo: "stereo".into(),
        mix,
        max_tail: json!({"unit":"ms","value":100.0}),
        clock: None,
        structural_hash: "test".into(),
    }))
}

#[test]
fn delay_mix_seed_partition_and_checkpoint_are_exact() {
    let effect = delay(mapped_stochastic(
        "sample-hold",
        1_000.0,
        Value::Null,
        "norm",
        0.1,
        0.9,
    ));
    let input = audio(2_048);

    let mut full = DelayEffectProcessor::new(&effect, RATE, None).unwrap();
    full.bind_seed(7).unwrap();
    full.initialize(0).unwrap();
    let mut expected = input.clone();
    let total = expected.frames();
    full.process_range(&mut expected, 0, total).unwrap();

    let mut split = DelayEffectProcessor::new(&effect, RATE, None).unwrap();
    split.bind_seed(7).unwrap();
    split.initialize(0).unwrap();
    let mut actual = input.clone();
    split.process_range(&mut actual, 0, 701).unwrap();
    split.process_range(&mut actual, 701, 2_048).unwrap();
    assert_eq!(actual.data, expected.data);

    let mut prefix = DelayEffectProcessor::new(&effect, RATE, None).unwrap();
    prefix.bind_seed(7).unwrap();
    prefix.initialize(0).unwrap();
    let mut first = input.clone();
    prefix.process_range(&mut first, 0, 701).unwrap();
    let state = prefix.checkpoint();
    let mut restored = DelayEffectProcessor::new(&effect, RATE, None).unwrap();
    restored.bind_seed(7).unwrap();
    restored.initialize(0).unwrap();
    restored.restore_checkpoint(&state).unwrap();
    let mut tail = input.clone();
    restored.process_range(&mut tail, 701, 2_048).unwrap();
    assert_eq!(tail.data[0][701..], expected.data[0][701..]);
    assert_eq!(tail.data[1][701..], expected.data[1][701..]);

    let mut changed = DelayEffectProcessor::new(&effect, RATE, None).unwrap();
    changed.bind_seed(8).unwrap();
    changed.initialize(0).unwrap();
    assert_eq!(
        changed.restore_checkpoint(&state).unwrap_err().code,
        "INVALID_CHECKPOINT"
    );

    let local_effect = delay(mapped_stochastic(
        "sample-hold",
        1_000.0,
        json!(19),
        "norm",
        0.1,
        0.9,
    ));
    let mut local_a = DelayEffectProcessor::new(&local_effect, RATE, None).unwrap();
    local_a.bind_seed(7).unwrap();
    local_a.initialize(0).unwrap();
    let mut local_pcm_a = input.clone();
    local_a.process_range(&mut local_pcm_a, 0, total).unwrap();
    let mut local_b = DelayEffectProcessor::new(&local_effect, RATE, None).unwrap();
    local_b.bind_seed(8).unwrap();
    local_b.initialize(0).unwrap();
    let mut local_pcm_b = input.clone();
    local_b.process_range(&mut local_pcm_b, 0, total).unwrap();
    assert_eq!(local_pcm_a.data, local_pcm_b.data);
}

#[test]
fn moving_eq_frequency_reverb_mix_and_compressor_controls_render_finitely() {
    let frequency = stochastic_frequency(800.0);
    let eq = EffectIr::Eq {
        id: "stochastic-eq".into(),
        bands: vec![EqBandIr::Lowpass {
            frequency,
            q: json!({"unit":"q","value":0.707}),
        }],
        structural_hash: "test".into(),
    };
    let mut eq_processor = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_processor.bind_seed(4).unwrap();
    eq_processor.initialize(0).unwrap();
    let mut eq_audio = audio(512);
    eq_processor.process_range(&mut eq_audio, 0, 512).unwrap();

    let mut eq_full = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_full.bind_seed(4).unwrap();
    eq_full.initialize(0).unwrap();
    let mut eq_expected = audio(1_024);
    eq_full.process_range(&mut eq_expected, 0, 1_024).unwrap();
    let mut eq_split = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_split.bind_seed(4).unwrap();
    eq_split.initialize(0).unwrap();
    let mut eq_actual = audio(1_024);
    eq_split.process_range(&mut eq_actual, 0, 401).unwrap();
    eq_split.process_range(&mut eq_actual, 401, 1_024).unwrap();
    assert_eq!(eq_actual.data, eq_expected.data);
    let mut eq_prefix = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_prefix.bind_seed(4).unwrap();
    eq_prefix.initialize(0).unwrap();
    let mut eq_prefix_audio = audio(1_024);
    eq_prefix
        .process_range(&mut eq_prefix_audio, 0, 401)
        .unwrap();
    let eq_state = eq_prefix.checkpoint();
    let mut eq_restored = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_restored.bind_seed(4).unwrap();
    eq_restored.initialize(0).unwrap();
    eq_restored.restore_checkpoint(&eq_state).unwrap();
    let mut eq_tail = audio(1_024);
    eq_restored.process_range(&mut eq_tail, 401, 1_024).unwrap();
    assert_eq!(eq_tail.data[0][401..], eq_expected.data[0][401..]);
    assert_eq!(eq_tail.data[1][401..], eq_expected.data[1][401..]);
    let mut eq_changed = EqEffectProcessor::new(&eq, RATE).unwrap();
    eq_changed.bind_seed(5).unwrap();
    eq_changed.initialize(0).unwrap();
    assert_eq!(
        eq_changed.restore_checkpoint(&eq_state).unwrap_err().code,
        "INVALID_CHECKPOINT"
    );

    let reverb = EffectIr::Reverb(Box::new(ReverbEffectIr {
        id: "stochastic-reverb".into(),
        size: json!({"unit":"norm","value":0.4}),
        decay: json!({"unit":"ms","value":300.0}),
        damping: json!({"unit":"norm","value":0.2}),
        predelay: json!({"unit":"ms","value":0.0}),
        mix: mapped_stochastic("sample-hold", 600.0, Value::Null, "norm", 0.1, 0.9),
        max_tail: json!({"unit":"ms","value":100.0}),
        structural_hash: "test".into(),
    }));
    let mut reverb_processor = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_processor.bind_seed(4).unwrap();
    reverb_processor.initialize(0).unwrap();
    let mut reverb_audio = audio(512);
    reverb_processor
        .process_range(&mut reverb_audio, 0, 512)
        .unwrap();

    let mut reverb_full = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_full.bind_seed(4).unwrap();
    reverb_full.initialize(0).unwrap();
    let mut reverb_expected = audio(1_024);
    reverb_full
        .process_range(&mut reverb_expected, 0, 1_024)
        .unwrap();
    let mut reverb_split = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_split.bind_seed(4).unwrap();
    reverb_split.initialize(0).unwrap();
    let mut reverb_actual = audio(1_024);
    reverb_split
        .process_range(&mut reverb_actual, 0, 401)
        .unwrap();
    reverb_split
        .process_range(&mut reverb_actual, 401, 1_024)
        .unwrap();
    assert_eq!(reverb_actual.data, reverb_expected.data);
    let mut reverb_prefix = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_prefix.bind_seed(4).unwrap();
    reverb_prefix.initialize(0).unwrap();
    let mut reverb_prefix_audio = audio(1_024);
    reverb_prefix
        .process_range(&mut reverb_prefix_audio, 0, 401)
        .unwrap();
    let reverb_state = reverb_prefix.checkpoint();
    let mut reverb_restored = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_restored.bind_seed(4).unwrap();
    reverb_restored.initialize(0).unwrap();
    reverb_restored.restore_checkpoint(&reverb_state).unwrap();
    let mut reverb_tail = audio(1_024);
    reverb_restored
        .process_range(&mut reverb_tail, 401, 1_024)
        .unwrap();
    assert_eq!(reverb_tail.data[0][401..], reverb_expected.data[0][401..]);
    assert_eq!(reverb_tail.data[1][401..], reverb_expected.data[1][401..]);
    let mut reverb_changed = ReverbEffectProcessor::new(&reverb, RATE).unwrap();
    reverb_changed.bind_seed(5).unwrap();
    reverb_changed.initialize(0).unwrap();
    assert_eq!(
        reverb_changed
            .restore_checkpoint(&reverb_state)
            .unwrap_err()
            .code,
        "INVALID_CHECKPOINT"
    );

    let compressor = EffectIr::Compressor(Box::new(CompressorEffectIr {
        id: "stochastic-compressor".into(),
        threshold: mapped_stochastic("random-walk", 900.0, Value::Null, "dbfs", -30.0, -10.0),
        ratio: json!({"unit":"ratio","value":4.0}),
        attack: json!({"unit":"ms","value":1.0}),
        release: json!({"unit":"ms","value":10.0}),
        knee: json!({"unit":"db-gain","value":0.0}),
        makeup: mapped_stochastic("sample-hold", 700.0, Value::Null, "db-gain", -3.0, 3.0),
        detector: "peak".into(),
        lookahead: json!({"unit":"ms","value":0.0}),
        structural_hash: "test".into(),
    }));
    let mut compressor_processor = CompressorState::new(&compressor, RATE).unwrap();
    compressor_processor.bind_seed(4).unwrap();
    compressor_processor.initialize(0).unwrap();
    let mut compressor_audio = audio(512);
    compressor_processor.process(&mut compressor_audio).unwrap();

    let mut compressor_full = CompressorState::new(&compressor, RATE).unwrap();
    compressor_full.bind_seed(4).unwrap();
    compressor_full.initialize(0).unwrap();
    let mut compressor_expected = audio(1_024);
    compressor_full
        .process_at(&mut compressor_expected, 0, 0)
        .unwrap();
    let mut compressor_split = CompressorState::new(&compressor, RATE).unwrap();
    compressor_split.bind_seed(4).unwrap();
    compressor_split.initialize(0).unwrap();
    let source = audio(1_024);
    let mut first = DecodedAudio {
        channels: 2,
        sample_rate: RATE,
        data: source
            .data
            .iter()
            .map(|channel| channel[..401].to_vec())
            .collect(),
    };
    let mut second = DecodedAudio {
        channels: 2,
        sample_rate: RATE,
        data: source
            .data
            .iter()
            .map(|channel| channel[401..].to_vec())
            .collect(),
    };
    compressor_split.process_at(&mut first, 0, 0).unwrap();
    compressor_split.process_at(&mut second, 401, 0).unwrap();
    assert_eq!(
        first.data,
        compressor_expected
            .data
            .iter()
            .map(|channel| channel[..401].to_vec())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        second.data,
        compressor_expected
            .data
            .iter()
            .map(|channel| channel[401..].to_vec())
            .collect::<Vec<_>>()
    );
    for rendered in [eq_audio, reverb_audio, compressor_audio] {
        assert!(
            rendered
                .data
                .iter()
                .flatten()
                .all(|sample| sample.is_finite())
        );
    }
}

#[test]
fn seeded_route_fader_parallel_preparation_matches_serial() {
    let gain = RouteValue::Dynamic(mapped_stochastic(
        "random-walk",
        900.0,
        Value::Null,
        "db-gain",
        -3.0,
        3.0,
    ));
    let pan = RouteValue::Dynamic(stochastic("sample-hold", "bipolar", 700.0, Value::Null));
    let fader = RouteFader::new_seeded(12, &gain, &pan).unwrap();
    let mut serial = audio(16_385);
    let mut parallel = serial.clone();
    let frames = serial.frames();
    fader.process_range(&mut serial, 0, frames, 0, 0).unwrap();
    fader
        .process_prepared(&mut parallel, 0, 0, &|| false)
        .unwrap();
    assert_eq!(serial.data, parallel.data);
}
