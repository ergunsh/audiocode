//! Dispatches a single validated `NodeIr` to the processor that implements
//! it. This is the one place in `dsp` that switches on `node.kind` — every
//! primitive's own module is otherwise self-contained. Node kinds reaching
//! this function have already passed `ir::validate`, so an unrecognized
//! kind here indicates a validation bug rather than untrusted input.

use super::control::MultiplyControl;
use super::convolve::Convolve;
use super::delay::Delay;
use super::filter::Svf12;
use super::gain::{Gain, Mix, Multiply, MultiplyScalar, Pan};
use super::generator::{Dc, Impulse};
use super::noise::Noise;
use super::oscillator::Oscillator;
use super::processor::Processor;
use super::sample_player::SamplePlayer;
use super::shaper::{Clip, Saturate};
use crate::audio::buffer::DecodedAudio;
use crate::error::Result;
use crate::ir::types::NodeIr;

pub(crate) fn create(
    node: &NodeIr,
    sample_rate: u32,
    seed: i64,
    sample_audio: Option<DecodedAudio>,
) -> Result<Box<dyn Processor>> {
    create_with_storage(
        node,
        sample_rate,
        seed,
        sample_audio,
        super::processor::HistoryStorage::Checkpoint,
    )
}

pub(crate) fn create_with_storage(
    node: &NodeIr,
    sample_rate: u32,
    seed: i64,
    sample_audio: Option<DecodedAudio>,
    storage: super::processor::HistoryStorage,
) -> Result<Box<dyn Processor>> {
    let processor: Box<dyn Processor> = match node.kind.as_str() {
        "oscillator" => Box::new(Oscillator::new(&node.parameters, sample_rate)?),
        "noise" => Box::new(Noise::new(
            &node.parameters,
            seed,
            node.random_stream_id.as_deref(),
        )?),
        "dc" => Box::new(Dc::new(&node.parameters)?),
        "impulse" => Box::new(Impulse::new()),
        "mix" => Box::new(Mix::new()),
        "multiply" => Box::new(Multiply::new()),
        "multiply-scalar" => Box::new(MultiplyScalar::new(&node.parameters)?),
        "multiply-control" => Box::new(MultiplyControl::new(&node.parameters)?),
        "gain" => Box::new(Gain::new(&node.parameters)?),
        "pan" => Box::new(Pan::new(&node.parameters)?),
        "svf12" => Box::new(Svf12::new(&node.parameters, sample_rate)?),
        "delay" => Box::new(Delay::with_storage(&node.parameters, sample_rate, storage)?),
        "convolve" => Box::new(Convolve::new(
            &node.parameters,
            sample_audio.expect("convolve nodes are prepared with decoded impulse audio"),
        )?),
        "saturate" => Box::new(Saturate::new(&node.parameters)?),
        "clip" => Box::new(Clip::new(&node.parameters)?),
        "sample-player" => Box::new(SamplePlayer::new(
            sample_audio.expect("sample-player nodes are prepared with decoded audio"),
        )),
        "materialization-player" => Box::new(SamplePlayer::new(
            sample_audio.expect("materialization-player nodes are prepared with cached audio"),
        )),
        _ => unreachable!("node kind was accepted by ir::validate but not by dsp::factory"),
    };
    super::stochastic_processor::wrap(processor, &node.parameters, seed)
}
