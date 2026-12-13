import {
  bipolar,
  dB,
  dbtp,
  delay,
  env,
  hz,
  mix,
  ms,
  noise,
  norm,
  projectContext,
  q,
  sine,
  standalone,
  svf12,
} from "audiocode";

// A glass bowl breaks on a hard floor: impact, brittle fracture, a spreading
// shower of fragments, then a few isolated pieces settling. Synthesized Foley;
// no recordings or sample assets. All times below are in milliseconds.
//
// Render: node dist/cli.js render master examples/glass-bowl-shatter.ts --intent export --json
// Audition: node dist/cli.js dev examples/glass-bowl-shatter.ts
// Verify: node scripts/probe-project.mjs examples/glass-bowl-shatter.ts

function envelope(points: ReadonlyArray<readonly [number, number]>) {
  return env.curve(points.map(([at, value]) => ({ at: ms(at), value: norm(value) })), {
    scope: "project", interpolation: "linear",
  });
}

function decay(at: number, length: number) {
  return envelope([
    [0, 0], [at, 0], [at + 0.25, 1],
    [at + length * 0.08, 0.60], [at + length * 0.25, 0.20],
    [at + length * 0.55, 0.035], [at + length, 0],
  ]);
}

// Inharmonic bowl modes ring briefly before the fracture damps them.
const bowl = mix(
  sine(hz(830)).mul(0.26),
  sine(hz(1877)).mul(0.20),
  sine(hz(3261)).mul(0.13),
  sine(hz(5149)).mul(0.075),
  sine(hz(7633)).mul(0.035),
).mul(decay(320, 105)).pan(bipolar(-0.08)).id("bowl-impact-ring");

const floorImpact = mix(
  sine(hz(173)).mul(0.32), sine(hz(391)).mul(0.14),
  noise("white").randomStream("bowl-floor-contact").lp(hz(1900)).mul(0.55),
).mul(decay(320, 33)).pan(bipolar(-0.08)).id("hard-floor-impact");

// Several fracture fronts interrupt the initial crack, avoiding a single hiss.
const crackShape = envelope([
  [0, 0], [322, 0], [322.3, 1], [327, 0.35],
  [333, 0.72], [341, 0.23], [350, 0.87], [366, 0.32],
  [380, 0.64], [410, 0.25], [435, 0.43], [485, 0.10],
  [540, 0.04], [610, 0],
]);
const fracture = mix(
  noise("white").randomStream("glass-fracture-left")
    .hp(hz(1250)).lp(hz(14200)).pan(bipolar(-0.38)),
  noise("white").randomStream("glass-fracture-right")
    .hp(hz(1850)).lp(hz(12800)).pan(bipolar(0.38)),
).mul(crackShape).mul(0.85).id("brittle-fracture");

// This fixed authoring-time sequence chooses fragment timings and surfaces;
// the SDK still builds the graph and Rust performs every audio calculation.
let scatterState = 1709;
function scatter() {
  scatterState = (Math.imul(scatterState, 1664525) + 1013904223) >>> 0;
  return scatterState / 4294967296;
}

// Each fragment retains its position and broad resonances across a short
// cluster of bounces. Short noise excitations replace pitched sine tones.
// Successive contacts lose energy and occur closer together; different pieces
// overlap instead of following one evenly thinning sequence of notes.
const fragments = Array.from({ length: 20 }, (_, index) => {
  const late = index >= 17;
  let at = late ? [1270, 1510, 1785][index - 17]! : 357 + scatter() ** 2 * 630;
  at += scatter() * 23;
  const frequency = 1500 + scatter() * 4700;
  const position = (scatter() * 2 - 1) * 0.72;
  const level = late ? 0.13 + scatter() * 0.06 : 0.44 + scatter() * 0.35;
  let gap = 52 + scatter() * 110;
  let strength = 1;
  const points: Array<readonly [number, number]> = [[0, 0]];
  const count = late ? 3 : 3 + Math.floor(scatter() * 4);
  for (let bounce = 0; bounce < count; bounce += 1) {
    const length = 0.8 + scatter() * 2.4;
    points.push(
      [at, 0], [at + 0.06, strength],
      [at + length * 0.3, strength * 0.42], [at + length, 0],
    );
    at += gap * (0.85 + scatter() * 0.3);
    gap = Math.max(9, gap * (0.54 + scatter() * 0.16));
    strength *= 0.30 + scatter() * 0.24;
  }
  const contact = noise("white").randomStream(`shard-${index}-surface`)
    .mul(envelope(points));
  const texture = mix(
    contact.hp(hz(750)).lp(hz(11500)).mul(0.55),
    svf12(contact, { mode: "bandpass", cutoff: hz(frequency), q: q(1.5 + scatter() * 3) })
      .mul(0.9),
    svf12(contact, { mode: "bandpass", cutoff: hz(frequency * (1.4 + scatter() * 0.6)), q: q(1.2) })
      .mul(0.35),
  );
  return texture.mul(level).pan(bipolar(position)).id(`glass-shard-${index}`);
});

const skitter = noise("white").randomStream("fine-glass-skitter")
  .hp(hz(3200)).lp(hz(10500))
  .mul(envelope([
    [0, 0], [430, 0], [455, 0.13], [530, 0.04],
    [565, 0.09], [680, 0.025], [720, 0.055], [870, 0],
    [915, 0], [917, 0.027], [924, 0.005], [938, 0.018], [952, 0],
    [1083, 0], [1085, 0.012], [1101, 0],
  ])).pan(bipolar(0.2)).id("fine-fragment-skitter");

const dry = mix(floorImpact, bowl, fracture, ...fragments, skitter).id("shattering-bowl");
const sound = mix(
  dry,
  delay(dry, { time: ms(29), feedback: norm(0.21), damping: norm(0.48), maxTail: ms(350) })
    .lp(hz(6700)).mul(0.10),
  delay(dry, { time: ms(67), feedback: norm(0.16), damping: norm(0.58), maxTail: ms(420) })
    .lp(hz(4700)).mul(0.065),
).hp(hz(80)).mul(envelope([[0, 1], [3450, 1], [3900, 0]]))
  .gain(dB(-10)).id("glass-bowl-shatter");

// Cache the finite sound so repeated auditions and excerpts reuse its PCM.
const take = sound.freeze({ duration: ms(4000) }).id("glass-bowl-take");
export default standalone(take, {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
