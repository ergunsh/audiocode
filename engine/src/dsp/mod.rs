pub(crate) mod audition_chain;
pub(crate) mod audition_gain;
pub(crate) mod audition_route;
pub(crate) mod audition_solo;
pub(crate) mod audition_source;
pub(crate) mod bandlimited;
#[cfg(feature = "blood")]
mod blood;
pub(crate) mod compressor;
pub(crate) mod control;
pub(crate) mod convolve;
pub(crate) mod delay;
pub(crate) mod delay_effect;
pub(crate) mod detector;
pub(crate) mod distortion;
pub(crate) mod duck;
pub(crate) mod effect_chain;
pub(crate) mod eq;
pub(crate) mod factory;
pub(crate) mod filter;
pub(crate) mod gain;
pub(crate) mod generator;
pub(crate) mod graph_nonlinear;
pub(crate) mod graph_timing;
pub(crate) mod limiter;
pub(crate) mod noise;
pub(crate) mod nonlinear;
pub(crate) mod oscillator;
pub(crate) mod parallel_bus_chain;
pub(crate) mod param;
pub(crate) mod processor;
pub(crate) mod reverb;
pub(crate) mod route_fader;
pub(crate) mod runtime;
pub(crate) mod sample_player;
pub(crate) mod serial_bus_chain;
pub(crate) mod shaper;
pub(crate) mod state_encoding;
pub(crate) mod stochastic;
pub(crate) mod stochastic_control;
pub(crate) mod stochastic_processor;
pub(crate) mod wasm;
pub(crate) mod width;

#[cfg(test)]
mod stochastic_processor_tests;

pub(crate) mod prepared_control;

pub(crate) mod stochastic_admission;
#[cfg(test)]
mod stochastic_effect_tests;

#[cfg(test)]
mod moving_delay_tests;

pub(crate) mod phase;

pub(crate) mod reverb_motion;

#[cfg(test)]
mod kernel_tests;
