# Synthesis and sound design

For a new track, use [sound design](sound-design.md) to try a sound in context.
See recipes/sound.ts for a finite tone and recipes/palette.ts for six techniques.

Current signal sources: sine, saw, square, tri, white/pink/brown/blue noise,
impulse and dc. Compose mix/add/mul/gain/pan, svf12, delay, convolve, saturate
and clip. Signal.mul(number) is a linear dimensionless gain. gain(dB(-6)) is dB.
Saw/square default to antialias true; square defaults width norm(0.5). Explicit
raw oscillators trade fidelity for their authored raw waveform. There is no
hidden normalization. Pan defaults equal-power; signal .hp/.lp use svf12.
Graph delay takes Ms time and Norm feedback, including project controls.
Feedback/damping default zero; damping stays static. Moving delay has an admitted
finite tail; maxTail supplies an explicit cutoff. Use delayFx for routed wet/dry
balance or musical Beats time.
Convolve supports a locked WAV impulse up to 2048 transformed frames, static
mix (default one), project scope only; no voice/long convolution.

instrument(ctx => graph) builds a voice from ctx.note/velocity/gate/param.
Declare parameters with typed defaults and bounds, then use .parameters() to
inspect actual names. .set binds static or patterned values per event, not a
Control. Envelope time, pitch envelope and saturation voice-constant slots
accept only their admitted NoteOn-constant control expressions.

subtractive accepts explicit oscillators and optional svf12 lowpass. Omitted
filter means bypass; omitted filter cutoff is 20000 Hz, resonance uses
Butterworth Q. Explicit resonance maps norm(0..1) to Q 0.5..20. FilterEnvelope
with envAmount requires a static cutoff; otherwise compose Control<Hz> yourself.
Nonzero keyTrack is unavailable. Oscillator width is NOT a subtractive option;
use instrument(ctx => square(ctx.note, {width: norm(0.25)})) for pulse width.
Mono glide requires .voices(1), uses semitone interpolation and retriggers
phase/envelopes; no legato or MPE. Default voice count 8, steal oldest;
quietest and none are available (none can raise VOICE_OVERFLOW).

perc supports sine/triangle body, white/pink/metallic noise, a static noise
lowpass frequency, decay and pitch drop. No modal body or arbitrary noise filter.
kick808/kick909/snare909/hat/subBass are available; inspect their .parameters()
and constructor .variants()/.variant(name). Kick808 defaults: 49.64 Hz, 220 ms,
a compound pitch drop of about 2.81 octaves, drive zero, level -6 dB. Kick909: 55 Hz, 250 ms, click .35,
drive .12, -6 dB. Snare909: 180 Hz, 220 ms, noise .70, tone .50, -8 dB.
Hat: closed, 17 ms, tone .85; {open:true} selects 180 ms and tone .55.
Its synthesized metallic body has six bandlimited clocks plus filtered noise.
Tone (0..1) changes brightness, not simply gain; decay (>=1 ms) is an amplitude
e-fold time. Both accept per-event .set values. Hat is one-shot: short note gates
preserve its decay. Assign open/closed instruments the same .chokeGroup("hats")
to close an open tail; section boundaries still apply. Named variants retain
closed-bright/open-dark order, with 17/.85 and 180/.38 ms/tone settings.
subBass: sine, octave -1, drive zero.
Kick808 is one-shot: short note gates preserve its decay; choke and section
boundaries still stop it. Its decay is an e-fold time, not total duration or a
hardware knob position. Tune 20..200 Hz, decay 5..2000 ms, pitchDrop 0..4 octaves,
drive 0..1 and level all accept per-event .set values. A zero pitchDrop is flat.
Custom instrument factories can opt into {mode: "one-shot"}; gated is the default.
Sine/tri voicePitchEnvelope accepts the original {from, time}, or {from,
components: [{weight: norm(...), time: ms(...)}]} with 1..3 components. Components
have weights summing to (0,1], retain those weights, and decay exponentially in frequency rather than octave distance;
all values are resolved at NoteOn. These slots do not accept moving envelopes.
No fm/modal/additive/superSaw/reeseBass/pluck/bell constructors are exported.
Those characters are still available: build them from the primitives above as
[sound design](sound-design.md) shows (FM, ring products, resonators, unison).

freeze(signal, {duration: ms(...)}) is lazy; instruments additionally accept
note (required when pitch-dependent), velocity (default .8), tail (default 0)
and seed (default inherit). Materialization is not a decoded Buffer.
standalone(signal,{duration:sec(...),executionContext:...}) makes sound auditions.
