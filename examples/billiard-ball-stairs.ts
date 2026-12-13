import {
  bipolar,
  control,
  dB,
  dbtp,
  delay,
  env,
  hz,
  lfo,
  mix,
  ms,
  noise,
  norm,
  projectContext,
  q,
  sec,
  standalone,
  svf12,
} from "audiocode";

// A synthesized billiard ball rolling over wooden stair treads, bouncing
// down twelve steps, and rolling to rest on the landing. No sample assets.
//
// Render: node dist/cli.js render master examples/billiard-ball-stairs.ts --intent export --json
// Audition: node dist/cli.js dev examples/billiard-ball-stairs.ts
// Verify: node scripts/probe-project.mjs examples/billiard-ball-stairs.ts
//
// This is an authored Foley approximation, not a rigid-body simulation.
// Times are milliseconds; edit these contacts to change the descent rhythm.
const steps = [940, 1530, 2030, 2470, 2860, 3220, 3550, 3860, 4150, 4420, 4680, 4930];
const contacts: Array<{ at: number; level: number }> = steps.flatMap((at, index) => [
  { at, level: [0.86, 0.94, 0.79, 1, 0.88][index % 5]! * (1 - index * 0.014) },
  // Quieter secondary contacts give each tread a little irregular chatter.
  { at: at + 104 - index * 5, level: 0.22 + (index % 3) * 0.035 },
]);
contacts.push(
  { at: 5190, level: 0.96 },
  { at: 5450, level: 0.58 },
  { at: 5640, level: 0.36 },
  { at: 5778, level: 0.23 },
  { at: 5875, level: 0.14 },
  { at: 5944, level: 0.085 },
  { at: 5992, level: 0.045 },
);
contacts.sort((a, b) => a.at - b.at);

function amplitude(points: ReadonlyArray<readonly [number, number]>) {
  return env.curve(points.map(([at, value]) => ({ at: ms(at), value: norm(value) })), {
    scope: "project",
    interpolation: "linear",
  });
}

// A short, smoothly attacked excitation drives several resonances. Filtering
// the excitation lets each resonance ring naturally after the contact ends.
function contactEnvelope(length: number) {
  const points: Array<readonly [number, number]> = [[0, 0]];
  for (const { at, level } of contacts) {
    points.push(
      [at, 0],
      [at + 0.35, level],
      [at + length * 0.2, level * 0.55],
      [at + length * 0.5, level * 0.16],
      [at + length, 0],
    );
  }
  return amplitude(points);
}

const excitation = noise("white").randomStream("stair-contacts").id("contact-noise")
  .mul(contactEnvelope(9));
const wood = mix(
  svf12(excitation, { mode: "bandpass", cutoff: hz(370), q: q(9) }).mul(2.5),
  svf12(excitation, { mode: "bandpass", cutoff: hz(810), q: q(12) }).mul(1.8),
  svf12(excitation, { mode: "bandpass", cutoff: hz(1460), q: q(8) }).mul(0.8),
).id("wooden-treads");
const hardClick = noise("white").randomStream("ball-clicks").id("ball-click-noise")
  .hp(hz(1600)).lp(hz(7400))
  .mul(contactEnvelope(3.8)).mul(0.8).id("hard-ball-contacts");

// Surface texture rises on each tread, falls during flight, then lasts longer
// as the ball slows on the landing. Small amplitude ripples suggest rolling.
const rollPoints: Array<readonly [number, number]> = [
  [0, 0], [120, 0], [250, 0.10], [650, 0.22], [880, 0.30], [925, 0],
];
for (const [index, at] of steps.entries()) {
  rollPoints.push([at + 15, 0], [at + 40, 0.13], [at + 150 - index * 4, 0]);
}
rollPoints.push([6000, 0], [6100, 0.22], [6400, 0.17], [6800, 0.10], [7150, 0.03], [7430, 0]);
const textureCutoff = env.curve([
  { at: ms(0), value: hz(264) },
  { at: ms(950), value: hz(648) },
  { at: ms(5900), value: hz(840) },
  { at: ms(7400), value: hz(120) },
], { scope: "project" });
const roughness = (rate: number, minimum: number) => control.map(lfo.sine(hz(rate)), {
  input: [bipolar(-1), bipolar(1)], output: [norm(minimum), norm(1)],
});
const surface = noise("brown").randomStream("surface-grain").id("rolling-texture")
  .hp(hz(90)).lp(textureCutoff)
  .mul(roughness(23, 0.4)).mul(roughness(61, 0.7))
  .mul(amplitude(rollPoints)).mul(1.6).id("surface-roll");

const movement = env.curve([
  { at: ms(0), value: bipolar(-0.45) },
  { at: ms(950), value: bipolar(-0.35) },
  { at: ms(5200), value: bipolar(0.35) },
  { at: ms(7500), value: bipolar(0.55) },
], { scope: "project" });
const dry = mix(wood, hardClick, surface).pan(movement).id("ball-and-stairs");

// Quiet, filtered reflections give the clacks an indoor stairwell around them.
// The final fade also closes the finite delay response without a hard cut.
const sound = mix(
  dry,
  delay(dry, { time: ms(37), feedback: norm(0.24), damping: norm(0.65), maxTail: ms(450) })
    .lp(hz(3900)).mul(0.13),
  delay(dry, { time: ms(83), feedback: norm(0.18), damping: norm(0.72), maxTail: ms(500) })
    .lp(hz(2700)).mul(0.09),
).hp(hz(65))
  .mul(amplitude([[0, 1], [7380, 1], [7850, 0]]))
  .gain(dB(-5)).id("billiard-ball-stairs");

export default standalone(sound, {
  duration: sec(8),
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
