//! Ordered, shared-node voice DSP. Configuration is immutable; every voice owns
//! its recurrence and scratch. Scheduling, release and stealing stay in Voice.
use super::*;
use crate::dsp::filter::{Mode, svf_sample};

#[derive(Debug, Clone)]
pub(crate) enum Op {
    Source(usize, Option<VoiceConstant>),
    Mix(Vec<usize>),
    Multiply(usize, usize),
    Scale(usize, VoiceConstant, bool),
    Pan(usize, VoiceConstant, bool),
    Filter(usize, Mode, VoiceConstant, VoiceConstant),
    Decay(usize, VoiceConstant),
}

#[derive(Debug, Clone)]
pub(crate) struct Plan {
    pub(crate) ops: Vec<Op>,
    pub(crate) seeds: Vec<u64>,
}

impl Plan {
    pub(super) fn voice_state_bytes(&self) -> Result<usize> {
        use crate::render::preparation::{add, multiply};
        add(
            multiply(
                self.ops.len(),
                size_of::<[f32; 2]>() + size_of::<[f32; 4]>(),
            )?,
            multiply(self.seeds.len(), size_of::<NoiseState>())?,
        )
    }
}

pub(super) struct State {
    values: Vec<[f32; 2]>,
    filters: Vec<[f32; 4]>,
    noise: Vec<NoiseState>,
}

#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Checkpoint {
    filters: Vec<[u32; 4]>,
    noise: Vec<(u64, u32, u32)>,
}

impl State {
    pub(super) fn new(plan: &Plan) -> Self {
        Self {
            values: vec![[0.0; 2]; plan.ops.len()],
            filters: vec![[0.0; 4]; plan.ops.len()],
            noise: plan.seeds.iter().map(|_| NoiseState::new()).collect(),
        }
    }
    pub(super) fn reset(&mut self, plan: &Plan, seed: u64) {
        self.values.fill([0.0; 2]);
        self.filters.fill([0.0; 4]);
        for (noise, salt) in self.noise.iter_mut().zip(&plan.seeds) {
            noise.reset(mix_seed(seed ^ salt));
        }
    }
    pub(super) fn bytes(&self) -> usize {
        self.values.capacity() * std::mem::size_of::<[f32; 2]>()
            + self.filters.capacity() * std::mem::size_of::<[f32; 4]>()
            + self.noise.capacity() * std::mem::size_of::<NoiseState>()
    }
    #[cfg(test)]
    pub(super) fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            filters: self.filters.iter().map(|v| v.map(f32::to_bits)).collect(),
            noise: self
                .noise
                .iter()
                .map(|n| (n.state, n.pink.to_bits(), n.previous.to_bits()))
                .collect(),
        }
    }
    #[cfg(test)]
    pub(super) fn restore(&mut self, state: Checkpoint, plan: &Plan) -> Result<()> {
        if state.filters.len() != self.filters.len() || state.noise.len() != self.noise.len() {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "voice graph state extent differs",
            ));
        }
        for (index, (filter, bits)) in self.filters.iter_mut().zip(state.filters).enumerate() {
            for (v, b) in filter.iter_mut().zip(bits) {
                *v = checkpoint_f32(b, "voice graph filter")?;
            }
            if !matches!(plan.ops[index], Op::Filter(..)) && bits != [0; 4] {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "stateless voice node has filter history",
                ));
            }
        }
        for (noise, (seed, pink, previous)) in self.noise.iter_mut().zip(state.noise) {
            if seed == 0 {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "voice noise seed is zero",
                ));
            }
            noise.state = seed;
            noise.pink = checkpoint_f32(pink, "voice graph pink state")?;
            noise.previous = checkpoint_f32(previous, "voice graph previous noise")?;
        }
        Ok(())
    }
}

fn decay_gain(age: u64, rate: u32, milliseconds: f64) -> Result<f32> {
    let seconds = positive_seconds(milliseconds, "voice graph decay")?;
    Ok((-(age as f32 / rate as f32) / seconds).exp())
}

// A one-shot may still occupy a slot long after all paths to its
// output have decayed to exact f32 zero. At a seek or block boundary
// the graph's node scratch can be reused without disturbing its filters.
impl InstrumentProgram {
    pub(crate) fn retire_silent_graph_tail(&mut self, slot: usize) -> Result<bool> {
        let Some(plan) = &self.spec.graph else {
            return Ok(false);
        };
        let voice = &mut self.voices[slot];
        if !self.spec.one_shot || self.spec.glide_seconds > 0.0 || voice.output.is_some() {
            return Ok(false);
        }
        let state = voice.graph.as_mut().expect("graph state");
        let context = Some(VoiceControlState {
            stochastic: voice.stochastic.as_ref(),
            frequency: f64::from(voice.binding.frequency_hz),
            velocity: f64::from(voice.binding.velocity),
            start_frame: voice.start_frame,
            release_frame: voice.release_frame,
            parameters: &voice.binding.parameters,
        });
        let rate = self.sample_rate;
        let age = self.cursor as u64 - voice.start_frame;
        for (index, op) in plan.ops.iter().enumerate() {
            let silent = |i: &usize| state.values[*i][0] == 0.0;
            let zero = match op {
                Op::Decay(input, amount) => {
                    let ms = amount.resolve(rate, voice.start_frame, context)?;
                    silent(input) || decay_gain(age, rate, ms)? == 0.0
                }
                Op::Mix(inputs) => inputs.iter().all(silent),
                Op::Multiply(a, b) => silent(a) || silent(b),
                Op::Scale(input, ..) | Op::Pan(input, ..) => silent(input),
                // Never infer silence from a filter input or a sample value.
                Op::Source(..) | Op::Filter(..) => false,
            };
            state.values[index][0] = if zero { 0.0 } else { 1.0 };
        }
        if state.values.last().expect("nonempty graph")[0] == 0.0 {
            voice.active = false;
            return Ok(true);
        }
        Ok(false)
    }
}

impl Voice {
    pub(super) fn render_graph(
        &mut self,
        spec: &SubtractiveSpec,
        rate: u32,
        frame: u64,
    ) -> Result<[f32; 2]> {
        if !self.active {
            return Ok([0.0; 2]);
        }
        if self.envelope.finished(rate, self.release_frame, frame) {
            self.active = false;
            return Ok([0.0; 2]);
        }
        let amplitude = self.envelope.level(
            spec.amp_envelope,
            rate,
            self.start_frame,
            self.release_frame,
            frame,
        ) as f32
            * self.binding.velocity;
        let frequency = self.pitch_at(spec, rate, frame);
        let context = Some(VoiceControlState {
            stochastic: self.stochastic.as_ref(),
            frequency: f64::from(frequency),
            velocity: f64::from(self.binding.velocity),
            start_frame: self.start_frame,
            release_frame: self.release_frame,
            parameters: &self.binding.parameters,
        });
        let plan = spec.graph.as_ref().expect("graph program");
        let state = self.graph.as_mut().expect("graph state");
        for (index, op) in plan.ops.iter().enumerate() {
            let value = match op {
                Op::Source(source, authored_frequency) => {
                    let oscillator = &spec.oscillators[*source];
                    let phase = &mut self.oscillators[*source];
                    let frequency = if let Some(value) = authored_frequency {
                        value.resolve(rate, frame, context)?
                    } else {
                        f64::from(frequency)
                    };
                    let width = match &oscillator.width_control {
                        Some(control) => evaluate(control, rate, frame, context)?,
                        None => oscillator.width,
                    };
                    if !width.is_finite() || !(0.0..=1.0).contains(&width) {
                        return Err(EngineError::new(
                            "INVALID_CONTROL",
                            "square width must stay within 0..=1",
                        ));
                    }
                    let pitch = phase
                        .pitch_envelope
                        .map_or(1.0, |e| e.multiplier(phase.age, rate));
                    let increment =
                        (frequency * f64::from(pitch) / f64::from(rate)).clamp(0.0, 0.49);
                    let sample = match oscillator.wave {
                        Waveform::Sine => (TAU * phase.band_phase as f32).sin(),
                        Waveform::Saw | Waveform::Square | Waveform::Triangle => {
                            let shape = match oscillator.wave {
                                Waveform::Saw => Shape::Saw,
                                Waveform::Square => Shape::Square,
                                _ => Shape::Triangle,
                            };
                            phase.band_samples.sample(
                                shape,
                                phase.band_phase,
                                increment,
                                width,
                                oscillator.antialias,
                            )
                        }
                        Waveform::Noise => state.noise[*source].next(oscillator.noise_color),
                        Waveform::Impulse => {
                            if phase.age == 0 {
                                1.0
                            } else {
                                0.0
                            }
                        }
                    } * oscillator.level;
                    phase.band_phase = (phase.band_phase + increment).fract();
                    phase.age = phase.age.saturating_add(1);
                    [sample; 2]
                }
                Op::Mix(inputs) => {
                    let mut out = [0.0; 2];
                    for input in inputs {
                        for (o, v) in out.iter_mut().zip(state.values[*input]) {
                            *o += v;
                        }
                    }
                    out
                }
                Op::Multiply(a, b) => [
                    state.values[*a][0] * state.values[*b][0],
                    state.values[*a][1] * state.values[*b][1],
                ],
                Op::Scale(input, amount, db) => {
                    let mut value = amount.resolve(rate, frame, context)? as f32;
                    if *db {
                        value = 10.0_f32.powf(value / 20.0);
                    }
                    state.values[*input].map(|sample| sample * value)
                }
                Op::Decay(input, amount) => {
                    let ms = amount.resolve(rate, self.start_frame, context)?;
                    let value = decay_gain(frame - self.start_frame, rate, ms)?;
                    state.values[*input].map(|sample| sample * value)
                }
                Op::Pan(input, position, linear) => {
                    let p = position.resolve(rate, frame, context)?.clamp(-1.0, 1.0) as f32;
                    let gains = if *linear {
                        [(1.0 - p) * 0.5, (1.0 + p) * 0.5]
                    } else {
                        let angle = (p + 1.0) * std::f32::consts::PI / 4.0;
                        [angle.cos(), angle.sin()]
                    };
                    let mono = (state.values[*input][0] + state.values[*input][1]) * 0.5;
                    gains.map(|g| mono * g)
                }
                Op::Filter(input, mode, cutoff, q) => {
                    let (f, damping) = svf_coefficients(
                        cutoff.resolve(rate, frame, context)? as f32,
                        q.resolve(rate, frame, context)? as f32,
                        rate,
                    );
                    let [low_l, band_l, low_r, band_r] = &mut state.filters[index];
                    [
                        svf_sample(state.values[*input][0], f, damping, *mode, low_l, band_l),
                        svf_sample(state.values[*input][1], f, damping, *mode, low_r, band_r),
                    ]
                }
            };
            if value.iter().any(|v| !v.is_finite()) {
                return Err(EngineError::new(
                    "NON_FINITE_AUDIO",
                    "voice graph emitted a non-finite sample",
                ));
            }
            state.values[index] = value;
        }
        let out = state
            .values
            .last()
            .expect("nonempty graph")
            .map(|v| v * amplitude);
        self.detector_level = out[0].abs().max(out[1].abs());
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(rate: u32, voices: usize) -> InstrumentProgram {
        let mut spec = SubtractiveSpec::single(
            Waveform::Sine,
            AmpEnvelope {
                attack_seconds: 0.003,
                decay_seconds: 0.004,
                sustain: 0.6,
                release_seconds: 0.009,
                exponential: false,
            },
        );
        spec.graph = Some(Plan {
            seeds: vec![73],
            ops: vec![
                Op::Source(0, None),
                Op::Filter(
                    0,
                    Mode::Bandpass,
                    VoiceConstant::Static(700.0),
                    VoiceConstant::Static(0.9),
                ),
                Op::Filter(
                    0,
                    Mode::Highpass,
                    VoiceConstant::Static(1400.0),
                    VoiceConstant::Static(0.7),
                ),
                Op::Pan(1, VoiceConstant::Static(-0.8), false),
                Op::Pan(2, VoiceConstant::Static(0.8), false),
                Op::Mix(vec![3, 4]),
            ],
        });
        InstrumentProgram::new(spec, voices, rate).unwrap()
    }
    fn binding(id: &str, pitch: f32) -> NoteBinding {
        NoteBinding {
            note_id: id.into(),
            frequency_hz: pitch,
            velocity: 0.25,
            gate: 1.0,
            random_seed: stable_voice_seed("graph-test", id),
            parameters: Arc::from([]),
        }
    }
    fn render(program: &mut InstrumentProgram, frames: usize) -> Vec<[f32; 2]> {
        let mut result = Vec::new();
        while result.len() < frames {
            let count = (frames - result.len()).min(137);
            let mut block = AudioBlock::new();
            program
                .render_add(&mut block, count, 1.0, program.cursor as u64)
                .unwrap();
            result.extend((0..count).map(|i| [block.left[i], block.right[i]]));
        }
        result
    }
    #[test]
    fn silent_skip_preserves_right_only_delay_after_migration() {
        let mut old = program(48_000, 1);
        let mut new = program(48_000, 1);
        for p in [&mut old, &mut new] {
            p.configure_timing(8, 4096).unwrap();
        }
        old.alignment_right[3] = 0.25;
        old.migrate_into(&mut new, &[]);
        assert!(!new.advance_silent(8, 0));
        assert_eq!(render(&mut new, 8)[3], [0.0, 0.25]);
        assert!(new.advance_silent(8, 8));
        assert!(new.advance_silent(8, 16));
    }

    #[test]
    fn seek_skips_only_one_shots_with_exactly_silent_graph_outputs() {
        for rate in [44_100, 48_000, 96_000] {
            for (age_ms, dry, retire) in
                [(200, false, false), (500, false, true), (500, true, false)]
            {
                let mut spec = (*program(rate, 1).spec).clone();
                spec.one_shot = true;
                let graph = spec.graph.as_mut().unwrap();
                graph.ops.extend([
                    Op::Decay(1, VoiceConstant::Static(1.0)),
                    Op::Decay(2, VoiceConstant::Static(4.0)),
                    Op::Mix(vec![6, if dry { 2 } else { 7 }]),
                    Op::Scale(8, VoiceConstant::Static(0.5), false),
                ]);
                let mut p = InstrumentProgram::new(spec, 1, rate).unwrap();
                let life = p
                    .prepare_lifetime(&binding("hit", 440.0), 0, rate as u64)
                    .unwrap();
                p.initialize((rate * age_ms / 1000) as usize);
                p.chase_prepared(0, &life).unwrap();
                let expected = render(&mut p, 256);
                assert_eq!(expected.iter().all(|v| *v == [0.0; 2]), retire);
                p.initialize((rate * age_ms / 1000) as usize);
                p.chase_prepared(0, &life).unwrap();
                assert_eq!(p.retire_silent_graph_tail(0).unwrap(), retire);
                assert_eq!(p.slot_is_active(0), !retire);
                assert_eq!(render(&mut p, 256), expected);
            }
        }
    }

    #[test]
    fn parallel_voices_preserve_slot_sum_noise_choke_cut_and_restoration() {
        for rate in [44_100, 48_000, 96_000] {
            for (wave, graph) in [
                (Waveform::Saw, true),
                (Waveform::Noise, true),
                (Waveform::Saw, false),
                (Waveform::Noise, false),
            ] {
                let make = || {
                    let mut spec = (*program(rate, 4).spec).clone();
                    if !graph {
                        spec.graph = None;
                        spec.lowpass_hz = Some(700.0);
                    }
                    spec.oscillators[0].wave = wave;
                    let mut p = InstrumentProgram::new(spec, 4, rate).unwrap();
                    p.configure_timing(37, 2033).unwrap();
                    p
                };
                let mut parallel = make();
                let mut serial = make();
                serial.parallel.enabled = false;
                for slot in 0..4 {
                    let note = binding(&format!("v{slot}"), 110.0 + slot as f32 * 73.0);
                    parallel.reuse_slot(slot, note.clone(), 0).unwrap();
                    serial.reuse_slot(slot, note, 0).unwrap();
                }
                for (step, frames) in [1, 127, 128, 511, 509, 512, 485].into_iter().enumerate() {
                    let at = parallel.cursor as u64;
                    if step == 3 {
                        parallel.note_off("v0", at);
                        serial.note_off("v0", at);
                    }
                    if step == 4 {
                        parallel.choke(0.003, at).unwrap();
                        serial.choke(0.003, at).unwrap();
                    }
                    if step == 5 {
                        for slot in 1..3 {
                            let note = binding(&format!("next{slot}"), 220.0 + slot as f32 * 41.0);
                            parallel.reuse_slot(slot, note.clone(), at).unwrap();
                            serial.reuse_slot(slot, note, at).unwrap();
                        }
                    }
                    let mut a = AudioBlock::new();
                    let mut b = AudioBlock::new();
                    let mut ta = AudioBlock::new();
                    let mut tb = AudioBlock::new();
                    a.left.fill(-0.0);
                    b.left.fill(-0.0);
                    a.right.fill(-0.25);
                    b.right.fill(-0.25);
                    audit::begin(true);
                    parallel
                        .render_add_tapped(&mut a, &mut ta, frames, 0.73, at)
                        .unwrap();
                    let aw = audit::finish().unwrap();
                    audit::begin(true);
                    serial
                        .render_add_tapped(&mut b, &mut tb, frames, 0.73, at)
                        .unwrap();
                    let bw = audit::finish().unwrap();
                    assert_eq!(aw.active_voice_frames, bw.active_voice_frames);
                    assert_eq!(aw.voice_slot_frames, bw.voice_slot_frames);
                    for (actual, expected) in [
                        (a.left, b.left),
                        (a.right, b.right),
                        (ta.left, tb.left),
                        (ta.right, tb.right),
                    ] {
                        assert_eq!(
                            actual.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
                            expected.iter().map(|x| x.to_bits()).collect::<Vec<_>>()
                        );
                    }
                    let checkpoint = parallel.checkpoint().unwrap();
                    assert_eq!(checkpoint, serial.checkpoint().unwrap());
                    let count = parallel.parallel.blocks_run;
                    let mut restored = make();
                    restored
                        .restore_checkpoint(&checkpoint, at as usize + frames)
                        .unwrap();
                    restored.parallel.blocks_run = count;
                    parallel = restored;
                }
                if crate::render::workers::count() > 1 {
                    assert!(parallel.parallel.blocks_run > 0);
                }
                assert_eq!(serial.parallel.blocks_run, 0);
            }
        }
    }

    #[test]
    fn voice_graph_checkpoints_preserve_stereo_filters_release_and_alignment() {
        for rate in [44_100, 48_000, 96_000] {
            let make = || {
                let mut p = program(rate, 2);
                p.configure_timing(37, 100_000).unwrap();
                p
            };
            let mut p = make();
            p.reuse_slot(0, binding("a", 220.0), 0).unwrap();
            render(&mut p, 97);
            p.reuse_slot(1, binding("b", 330.0), 97).unwrap();
            render(&mut p, 311);
            assert!(p.note_off("a", 408));
            render(&mut p, 67);
            let snapshot = p.checkpoint().unwrap();
            assert!(
                crate::ir::canonical::canonical_json(&snapshot)
                    .unwrap()
                    .len()
                    <= p.checkpoint_state_bytes_bound(128).unwrap()
            );
            let mut restored = make();
            restored.restore_checkpoint(&snapshot, p.cursor).unwrap();
            assert_eq!(restored.checkpoint().unwrap(), snapshot);
            let expected = render(&mut p, 1137);
            let mut actual = render(&mut restored, 79);
            actual.extend(render(&mut restored, 1058));
            assert_eq!(actual, expected);
            assert!(expected.iter().any(|[l, r]| l != r && *l != 0.0));
            assert!(!p.slot_is_active(0));
            assert!(p.slot_is_active(1));
            let mut bad = snapshot.clone();
            bad["voices"][0]["graph"]["filters"][1][0] = serde_json::json!(f32::NAN.to_bits());
            assert_eq!(
                make().restore_checkpoint(&bad, 475).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
            let mut bad = snapshot;
            bad["voices"][0]["graph"]["noise"] = serde_json::json!([]);
            assert_eq!(
                make().restore_checkpoint(&bad, 475).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
        }
    }
    #[test]
    fn voice_graph_noise_checkpoint_restores_each_colored_source() {
        for rate in [44_100, 48_000, 96_000] {
            let make = || {
                let original = program(rate, 2);
                let mut spec = (*original.spec).clone();
                spec.oscillators[0].wave = Waveform::Noise;
                spec.oscillators[0].noise_color = NoiseColor::Pink;
                InstrumentProgram::new(spec, 2, rate).unwrap()
            };
            let mut original = make();
            original
                .reuse_slot(0, binding("first-noise", 220.0), 0)
                .unwrap();
            render(&mut original, 111);
            original
                .reuse_slot(1, binding("second-noise", 220.0), 111)
                .unwrap();
            render(&mut original, 713);
            let checkpoint = original.checkpoint().unwrap();
            let mut restored = make();
            restored.restore_checkpoint(&checkpoint, 824).unwrap();
            assert_eq!(checkpoint, restored.checkpoint().unwrap());
            assert_eq!(render(&mut original, 1237), render(&mut restored, 1237));
        }
    }

    #[test]
    fn voice_graph_pool_is_independent_and_reset_restarts_every_node() {
        for rate in [44_100, 48_000, 96_000] {
            let mut combined = program(rate, 2);
            let mut first = program(rate, 1);
            let mut second = program(rate, 1);
            for p in [&mut combined, &mut first] {
                p.reuse_slot(0, binding("a", 220.0), 0).unwrap();
            }
            combined.reuse_slot(1, binding("b", 440.0), 0).unwrap();
            second.reuse_slot(0, binding("b", 440.0), 0).unwrap();
            let actual = render(&mut combined, 997);
            let a = render(&mut first, 997);
            let b = render(&mut second, 997);
            for (actual, (a, b)) in actual.iter().zip(a.iter().zip(b)) {
                assert_eq!(*actual, [a[0] + b[0], a[1] + b[1]]);
            }
            combined.initialize(0);
            combined.reuse_slot(0, binding("a", 220.0), 0).unwrap();
            assert_eq!(render(&mut combined, 997), a);
            combined.choke(0.003, 997).unwrap();
            let released = render(&mut combined, rate as usize / 100);
            assert_eq!(*released.last().unwrap(), [0.0; 2]);
            assert!(!combined.slot_is_active(0));
        }
    }
}
