# Routing, effects and automation

## Routing

Bus input consumes the exact arrangement-scheduled pattern/clip/arrangement or
upstream bus. Every audible layer reaches master exactly once. A derived pattern
is a different tap. UNPLACED_BUS_INPUT means place it in the arrangement;
UNROUTED_ARRANGEMENT_LAYER means connect it; DOUBLE_ROUTED_ARRANGEMENT_LAYER
means remove duplicate dry coverage. Sends are explicitly additional wet paths.
Bus inputs also accept continuous Signals directly. For signal-only routing use
`project({ master, duration: sec(36), tempo: bpm(60), executionContext })`.
When an arrangement is present it supplies duration; do not add a second duration.
Signals start at project time zero and stop at that finite extent. Use authored
project-scope controls for their shape; shared sends consume the existing bus.
Each signal is direct native DSP, not a frozen asset or a long instrument note.
The companion shows finite source lanes with waveforms and independent mix controls.
Signal graphs admit at most 4096 nodes and depth 256, within existing native
preparation/state bounds. Sources stop at the declared duration; admitted convolution and moving-delay
tails propagate through graph and routed effects under render tail policy.
A section itself is not a bus input.

Order: sum, chain, duck, width, gain, balance. gain defaults 0 dB and pan zero.
send({source,level,chain,...}) creates a return that must be in downstream input.
Default post-fader follows source gain/pan; preFader taps after source processing
and before gain/pan. Duck may use a bus, placed trigger or unplaced ghost trigger;
ghost is detector-only. Defaults attack 5 ms/release 100 ms/hold 0/RMS detector.
Width norm(0) is mono, norm(1) identity, optional monoBelow is static Hz.

## Built-in effects

EQ supports peak/shelves/pass filters. Compressor threshold DbFS, ratio >=1,
attack/release Ms; defaults knee/makeup zero, RMS, lookahead zero. Limiter ceiling
DbTP and release Ms is an explicit processor. Master ceiling is a verification
constraint, not hidden processing. Export violations fail; reduce authored gain
or add a deliberate limiter. No hidden normalization.

delayFx time Ms/Beats, feedback Norm, mix Norm; damping zero and mono default.
Feedback one requires a finite maxTail unless exact dry bypass. Reverb requires
size/decay/damping/mix; predelay zero; maxTail optional. Distortion kinds soft,
tape,tube,transistor,fold; mix defaults one. No fx.room/plate/hall helpers.

## Automation

Bus gain/pan/width, send level/return gain/pan, EQ frequency/gain/Q,
compressor threshold/makeup, delay time/feedback/mix, reverb size/decay/mix and distortion
drive/mix accept admitted project controls. Lookahead, ratio, attack/release,
reverb damping/predelay and monoBelow remain static. No general external effect sidechains.

Moving delay time uses linear interpolation of stored samples, with one sample
minimum distance. Continuous time ramps cause Doppler pitch motion; authored
steps immediately retarget and can click. Use a ramp when that is the intended
transition. Native admission proves the entire time/feedback trajectory before
allocating history: time stays positive and at most 60 seconds, feedback in [0,1].
Feedback reaching one requires maxTail. Literal and control.constant settings
retain the static PCM path. Exact playback seeks restore the delay and control
state together.

Reverb size/decay project controls change the diffuse network itself. One shared
size coordinate moves its stereo comb/diffuser taps continuously; decay controls
change their feedback. Both use an explicit native 10 ms one-pole smoother, so
steps request a short transition. Continuous tap motion has Doppler coloration.
No room histories reset during retuning. Size must stay in [0,1], decay positive
and at most 1800000 ms throughout the proven trajectory. Automatic tails use the
worst admitted delay/feedback; over-one-hour automatic tails require a finite
maxTail. Moving rooms admit their ring/control/checkpoint storage before audio.
Literal and control.constant size/decay preserve existing static PCM.

## Write a Rust effect

**Experimental.** For a processor outside the built-in set, see
[Custom Rust effects and Canvas panels](dsp.md) or run `audiocode docs dsp --json`.
The guide walks through a soft clipper, a listening interface and WAV export.
Keep the source and generated artifact together and pin the AudioCode version.

### Set up the authoring machine

Writing or rebuilding custom DSP requires a Rust compiler with 2024 edition
support and the `wasm32-unknown-unknown` target. Follow the
[setup instructions](dsp.md#build-a-soft-clipper). Playback and WAV export
use the compiled `.dsp.ts` file and require only AudioCode.

### Try Glasshouse

The paths from `audiocode docs mixing --json` include two complete examples.
[Play a finished example](dsp.md#play-a-finished-example) to hear either
one without compiling Rust. To change Glasshouse's algorithm, edit `glass.rs`
in your copy and run this command from the same directory.

```sh
audiocode dsp glass.rs --params pitch,ring,light,mix --pages 1 --json
```

### Use the effect in a score

`defineEffect` returns a factory. Give independent instances stable IDs and
use them in ordinary bus, send or master chains. For example, Glasshouse's
`glass` factory can process the same phrases twice with different tunings.

```ts
const chimes = bus({
  id: "chimes", input: phrases,
  chain: [
    glass({pitch: hz(220)}).id("near"),
    glass({pitch: hz(330), mix: norm(.2)}).id("far"),
  ],
});
```

Route `chimes` to the master as usual. Each placement owns its own memory.

### Add listener controls

Use a [Listening Canvas](foundations.md#listening-canvas) for the score.
Standard controls own the values. A custom `Panel` can bind to those values
alongside the knobs. In Double Take, `bind: {wear: "pianoWear", drift: "pianoDrift"}`
connects the first tape deck to the piano. A second instance uses the same
local names for the drums. Both use `preview: score` and the score starts
from `export default score(initial)`. See [how to reuse a panel](dsp.md#reuse-a-panel)
and follow the [panel design guidance](foundations.md#design-a-custom-panel).
