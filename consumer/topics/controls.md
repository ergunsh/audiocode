# Controls and automation

Signal is audio, Pattern is events, Control is parameter motion. Never interchange
them implicitly. env.adsr requires attack/decay/release Ms and sustain Norm;
default curve exponential, linear also supported for synth/sample amplitude.
The ampEnvelope slot requires ADSR. env.exp and env.curve may instead multiply
a voice Signal. env.curve defaults voice scope and linear interpolation;
project automation explicitly uses scope: project.

lfo.sine/triangle/saw/square use Hz or a Beats/Bars period, not beats-per-cycle
frequency. Square width defaults .5. Scope defaults voice when consumed by a
voice, otherwise project; .scope pins it. Reusing one default control across
both contexts raises AMBIGUOUS_CONTROL_SCOPE. Voice controls outside a voice
raise UNBOUND_VOICE_CONTROL. rel.note, rel.velocity and rel.gate bind per voice.
Phasor, follow and rel.param public functions remain unavailable.

control.constant and control.map convert explicitly; map declares input/output
pairs and linear/exponential curve (linear default). plus/minus/times/clamp
preserve units. Dynamic normalized values must stay in range; clamp explicitly.
Project-scoped Pattern.toControl supports finite number, DbGain, Bipolar and
Norm patterns, with step/linear interpolation, optional Hz rate <=96000.
The rate grid starts at project origin; sections/ranges do not restart it.
The first/last values hold outside their onsets. Conflicting simultaneous values
raise AMBIGUOUS_CONTROL_VALUE. Empty conversions raise INVALID_CONTROL.

See mixing for supported automation slots. Ordinary automation has no implicit smoothing: authored steps are steps.
Moving reverb size/decay explicitly uses a native 10 ms smoother; see mixing.
Use ramps where a longer transition is intended. recipes/groove.ts automates the hats bus
with a project curve. Changing source triggers a new dev revision.

## Changing periodic rates

Periodic LFOs accept typed Control<Hz>, Control<Beats> and Control<Bars> rates.
Hz is instantaneous cycles per second; Beats/Bars is an instantaneous period.
Phase integrates the rate through previous samples. A rate step changes speed
without resetting phase. Musical periods integrate the actual tempo/meter clock;
voice scope starts at NoteOn. env.curve can author these typed rate trajectories.

```ts
const speed = env.curve([
  {at: ms(0), value: hz(0.2)}, {at: ms(8000), value: hz(1.7)},
], {scope: "project", interpolation: "linear"});
const orbit = lfo.sine(speed);
```

The complete rate trajectory must be provably positive. Native phase state is
bounded to 256 combined phase/stream slots per owner and 345,600,000 aggregate
replay samples across admitted owners. Offline range renders restore or replay
the same phase. Literal/control.constant rates preserve existing PCM.

## Seeded irregular motion

`rand.unipolar(seed?)` draws one Norm in [0,1); `rand.bipolar(seed?)` draws one
Bipolar in [-1,1). `lfo.sampleHold(rate, {seed?, interpolation?})` draws a new
Bipolar each period. `rand.walk({rate, step: norm(...), seed?, interpolation?})`
starts at zero and reflects each bounded step at -1/+1. These are native
controls, evaluated at audio time. Hz means updates per second; Beats/Bars means
one update period through the project's tempo and meter maps.

Interpolation is `step` by default; `linear` and bounded `smooth` are explicit.
Map bipolar output into cutoff, gain or wet-mix units with `control.map`.
A local seed overrides the render seed. `.randomStream("corona")` pins a stream
across unrelated graph changes; otherwise the authored parameter path selects it.
Scope follows the same contextual rules as LFOs. Project scope shares values at
one project frame; voice scope restarts at NoteOn and uses stable note identity,
so overlapping notes remain independent even when voice slots are reused.

```ts
const drift = rand.walk({rate: hz(1.7), step: norm(0.2), interpolation: "smooth"})
  .randomStream("corona").scope("project");
const cutoff = control.map(drift, {
  input: [bipolar(-1), bipolar(1)], output: [hz(600), hz(5000)],
});
const sound = svf12(noise("pink"), {mode: "bandpass", cutoff, q: q(1.2)});
```

Each consuming owner admits at most 256 streams. Walk lifetime is bounded to
1,000,000 updates; conservative aggregate replay accounting is bounded to
10,000,000, including voice/placement owners and prepared effect workers.
Excess fails with RESOURCE_LIMIT before that history is generated. Offline range
renders restore or replay the deterministic state. Interactive seeks use a
bounded warmup.
