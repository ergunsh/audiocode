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
tape, tube, transistor and fold. The default mix is one. For tape saturation,
try `distortion({ kind: "tape", drive: norm(.4), mix: norm(.6) })`.
No fx.room/plate/hall helpers.

If the built-in effects cannot produce the sound, see
[experimental custom DSP](dsp.md) with `audiocode docs dsp --json`.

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
retain the static PCM path. Offline range renders reproduce the delay and control
state together. Interactive seeks can omit older echoes.

Reverb size/decay project controls change the diffuse network itself. One shared
size coordinate moves its stereo comb/diffuser taps continuously; decay controls
change their feedback. Both use an explicit native 10 ms one-pole smoother, so
steps request a short transition. Continuous tap motion has Doppler coloration.
No room histories reset during retuning. Size must stay in [0,1], decay positive
and at most 1800000 ms throughout the proven trajectory. Automatic tails use the
worst admitted delay/feedback; over-one-hour automatic tails require a finite
maxTail. Moving rooms admit their ring/control/checkpoint storage before audio.
Literal and control.constant size/decay preserve existing static PCM.
