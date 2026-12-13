import {
  arrange,
  bars,
  beats,
  bipolar,
  bpm,
  bus,
  compressor,
  dB,
  dbfs,
  dbtp,
  delayFx,
  distortion,
  eq,
  hat,
  hz,
  kick808,
  limiter,
  master,
  ms,
  norm,
  project,
  reverb,
  q,
  ratio,
  s,
  section,
  send,
} from "audiocode";

const kick = s(kick808({ decay: ms(140) }).id("routing-kick"))
  .pattern("x ~ ~ x ~ ~ x ~")
  .id("routing-kick-part");

const hats = s(hat({ decay: ms(45) }).id("routing-hat"))
  .pattern("~ x")
  .id("routing-hat-part");

const ghostKick = s(kick808({ decay: ms(90) }).id("routing-ghost-kick"))
  .pattern("x ~ ~ x ~ ~ x ~")
  .id("routing-ghost-kick-part");

const song = arrange(section("routing-section", {
  length: bars(2),
  layers: [kick, hats],
})).id("routing-song");

const drums = bus({
  id: "drums",
  input: kick,
  gain: dB(-2),
  chain: [eq([
    { type: "highpass", frequency: hz(25) },
    { type: "peak", frequency: hz(80), gain: dB(2), q: q(1) },
  ]).id("drum-eq"), compressor({
    threshold: dbfs(-16),
    ratio: ratio(3),
    attack: ms(18),
    release: ms(100),
    lookahead: ms(5),
    knee: dB(4),
    detector: "peak",
  }).id("drum-compressor")],
});
const cymbals = bus({
  id: "cymbals",
  input: hats,
  pan: bipolar(0.2),
  chain: [eq([
    { type: "highpass", frequency: hz(500) },
    { type: "high-shelf", frequency: hz(8_000), gain: dB(-2) },
  ]).id("cymbal-eq")],
});
const duckedCymbals = cymbals.duck(ghostKick, {
  amount: dB(-3),
  attack: ms(3),
  release: ms(120),
  hold: ms(20),
  detector: "peak",
  band: hz(30, 180),
}).width(norm(0.8), { monoBelow: hz(220) });
const parallelDrums = send({
  id: "parallel-drums",
  source: drums,
  level: dB(-9),
  preFader: true,
  chain: [
    compressor({
      threshold: dbfs(-24),
      ratio: ratio(6),
      attack: ms(4),
      release: ms(80),
      knee: dB(3),
      detector: "peak",
    }).id("parallel-compressor"),
    distortion({
      drive: norm(0.35),
      kind: "tube",
      mix: norm(0.4),
    }).id("parallel-drive"),
  ],
  gain: dB(-4),
  pan: bipolar(-0.1),
});
const drumEcho = send({
  id: "drum-echo",
  source: drums,
  level: dB(-12),
  chain: [
    delayFx({
      time: beats(0.5),
      feedback: norm(0.35),
      damping: norm(0.25),
      stereo: "ping-pong",
      mix: norm(1),
      maxTail: ms(1_500),
    }).id("drum-echo-delay"),
    reverb({
      size: norm(0.55),
      decay: ms(1_200),
      damping: norm(0.4),
      predelay: ms(12),
      mix: norm(0.35),
      maxTail: ms(1_800),
    }).id("drum-room"),
  ],
});
const main = bus({ id: "main", input: [drums, duckedCymbals, parallelDrums, drumEcho] });

export default project({
  arrangement: song,
  master: master({
    input: main,
    chain: [eq([
      { type: "low-shelf", frequency: hz(120), gain: dB(-1) },
      { type: "high-shelf", frequency: hz(10_000), gain: dB(1) },
    ]).id("master-eq"), compressor({
      threshold: dbfs(-10),
      ratio: ratio(1.5),
      attack: ms(30),
      release: ms(180),
      makeup: dB(0.5),
    }).id("master-compressor"), limiter({
      ceiling: dbtp(-1),
      release: ms(100),
      lookahead: ms(2),
    }).id("master-limiter")],
    ceiling: dbtp(-1),
  }),
  tempo: bpm(124),
  executionContext: { projectRoot: import.meta.dirname },
});
