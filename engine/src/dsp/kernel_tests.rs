//! Exercise the actual graph processors in each build. The parity runner
//! compares exact PCM and checkpoint fingerprints between the two runs.
use super::factory;
use super::processor::{Inputs, ProcessContext};
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE, DecodedAudio};
use crate::ir::control::control_json;
use crate::ir::types::NodeIr;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn curve(unit: &str, from: f64, to: f64) -> Value {
    let points = json!({"interpolation":"linear", "points":[
        {"at":{"unit":"ms","value":0},"value":{"unit":unit,"value":from}},
        {"at":{"unit":"ms","value":20},"value":{"unit":unit,"value":to}}
    ]});
    json!({"kind":"control-v1","control":control_json("curve",unit,"project",points,vec![])})
}

fn probe(kind: &str, parameters: Value) {
    let node = NodeIr {
        id: "test".into(),
        kind: kind.into(),
        parameters,
        inputs: vec![],
        structural_hash: String::new(),
        explicit_id: None,
        purity: "pure".into(),
        random_stream_id: None,
    };
    let make = || {
        let ir = (kind == "convolve").then(|| DecodedAudio {
            sample_rate: 48000,
            channels: 2,
            data: vec![vec![0.9, 0.13, -0.75], vec![-0.37, 0.47, 0.27]],
        });
        let mut processor = factory::create(&node, 48000, 832, ir).unwrap();
        processor.initialize(0).unwrap();
        processor.configure_input_end(Some(615)).unwrap();
        processor
    };
    let mut processor = make();
    let mut hash = Sha256::new();
    let mut offset = 0;
    for frames in [0, 1, 31, BLOCK_SIZE, 129, 401] {
        let mut sources = [AudioBlock::new(), AudioBlock::new()];
        for (index, source) in sources.iter_mut().enumerate() {
            for i in 0..frames {
                let t = (offset + i) * (index + 1);
                source.left[i] = (t % 37) as f32 / 19.0 - 1.0;
                source.right[i] = 0.5 - (t % 17) as f32 / 11.0;
            }
        }
        let ctx = ProcessContext {
            stochastic: None,
            sample_rate: 48000,
            absolute_frame: offset,
            frames,
        };
        let mut output = AudioBlock::new();
        output.left[frames..].fill(42.0);
        output.right[frames..].fill(-42.0);
        processor
            .process(&ctx, Inputs::new(&sources, &[0, 1]), &mut output)
            .unwrap();
        assert!(output.left[frames..].iter().all(|v| *v == 42.0));
        assert!(output.right[frames..].iter().all(|v| *v == -42.0));
        for sample in output.left[..frames].iter().chain(&output.right[..frames]) {
            assert!(sample.is_finite(), "{kind}");
            hash.update(sample.to_le_bytes());
        }
        offset += frames;
        if let Some(state) = processor.checkpoint_at(offset).unwrap() {
            hash.update(serde_json::to_vec(&state).unwrap());
            let mut resumed = make();
            resumed.restore_checkpoint_at(&state, offset).unwrap();
            assert_eq!(
                resumed.checkpoint_at(offset).unwrap().as_ref(),
                Some(&state)
            );
            processor = resumed;
        }
    }
    println!("kernel {kind} {} {:x}", node.parameters, hash.finalize());
}

#[test]
fn graph_kernel_vectors() {
    probe("mix", json!({}));
    probe("multiply", json!({}));
    probe("multiply-scalar", json!({"value":-0.123}));
    probe("multiply-control", json!({"control":curve("norm",0.0,1.0)}));
    probe("gain", json!({"amount":curve("db-gain",-45.0,6.0)}));
    probe("gain", json!({"amount":{"unit":"db-gain","value":-4.25}}));
    for law in ["linear", "equal-power"] {
        probe(
            "pan",
            json!({"position":{"unit":"bipolar","value":0.375},"law":law}),
        );
        probe(
            "pan",
            json!({"position":curve("bipolar",-1.0,1.0),"law":law}),
        );
    }
    for kind in ["white", "pink", "brown", "blue"] {
        probe("noise", json!({"kind":kind}));
    }
    for mode in ["lowpass", "highpass", "bandpass", "notch"] {
        probe(
            "svf12",
            json!({"mode":mode, "cutoff":curve("hz",20.0,22000.0), "q":curve("q",0.9,0.1)}),
        );
    }
    for wave in ["sine", "saw", "square", "triangle"] {
        for (antialias, frequency) in [
            (false, curve("hz", 100.0, 11000.0)),
            (true, curve("hz", 100.0, 11000.0)),
            (true, json!({"unit":"hz","value":417.5})),
        ] {
            probe(
                "oscillator",
                json!({"wave":wave,"frequency":frequency,"antialias":antialias,"width":curve("norm",0.0,1.0)}),
            );
        }
    }
    probe("convolve", json!({"mix":{"unit":"norm","value":0.83}}));
    for time in [json!({"unit":"ms","value":0.25}), curve("ms", 0.35, 1.77)] {
        probe(
            "delay",
            json!({"time":time,"feedback":{"unit":"norm","value":0.7},
            "damping":{"unit":"norm","value":0.2},"maxTail":{"unit":"ms","value":4.0}}),
        );
    }
}
