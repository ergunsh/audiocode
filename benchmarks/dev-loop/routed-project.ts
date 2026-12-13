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
  degrees,
  eq,
  hat,
  hz,
  kick808,
  key,
  limiter,
  master,
  ms,
  norm,
  project,
  q,
  ratio,
  reverb,
  s,
  section,
  send,
  snare909,
  subBass,
} from "audiocode";
import { benchmarkContext } from "./context.ts";

export interface RoutedBenchmarkOptions {
  readonly limiter?: boolean;
  readonly mainGainDb?: number;
  readonly hatTone?: number;
}

/**
 * The canonical 150-second DL-0 routed corpus. At 120 BPM, 75 four-beat bars
 * are exactly 150 seconds: 8 intro + 48 repeated main + 8 breakdown + 11
 * changed return. All edits retain public IDs so cache/work observations are
 * about semantic changes rather than accidental graph renames.
 */
export function routedBenchmark(options: RoutedBenchmarkOptions = {}) {
  const hatTone = options.hatTone ?? 0.62;
  const kick = s(kick808({ decay: ms(155) }).id("bench-kick"))
    .pattern("x ~ ~ x ~ ~ x ~").cycles(24).gain(dB(-11)).id("bench-kick-part");
  const snare = s(snare909({ decay: ms(190), noise: norm(0.62) }).id("bench-snare"))
    .pattern("~ ~ x ~ ~ ~ x ~").cycles(24).gain(dB(-14)).id("bench-snare-part");
  const hats = s(hat({ decay: ms(58), tone: norm(hatTone) })
    .randomStream("bench-hat-noise").id("bench-hat"))
    .pattern("~ x x x").cycles(24).gain(dB(-20)).id("bench-hat-part");
  const introHats = s(hat({ decay: ms(95), tone: norm(0.42) })
    .randomStream("bench-intro-hat-noise").id("bench-intro-hat"))
    .pattern("~ ~ x ~").cycles(8).gain(dB(-22)).id("bench-intro-hat-part");
  const minor = key("A", "minor");
  const bass = degrees("0 ~ 0 ~ 4 ~ 6 ~", { key: minor, octave: 1 })
    .sound(subBass({ drive: norm(0.12) }).id("bench-bass")).cycles(24)
    .gain(dB(-16)).id("bench-bass-part");
  const breakdownBass = degrees("0 ~ ~ ~ 4 ~ ~ ~", { key: minor, octave: 1 })
    .sound(subBass({ drive: norm(0.04) }).id("bench-breakdown-bass")).cycles(8)
    .gain(dB(-18)).id("bench-breakdown-bass-part");
  const returnKick = s(kick808({ decay: ms(155) }).id("bench-return-kick"))
    .pattern("x ~ ~ x ~ x x ~").cycles(11).gain(dB(-11)).id("bench-return-kick-part");
  const returnSnare = s(snare909({ decay: ms(190), noise: norm(0.62) }).id("bench-return-snare"))
    .pattern("~ ~ x ~ ~ ~ x x").cycles(11).gain(dB(-14)).id("bench-return-snare-part");
  const returnHats = s(hat({ decay: ms(115), tone: norm(Math.min(1, hatTone + 0.12)) })
    .randomStream("bench-return-hat-noise").id("bench-return-hat"))
    .pattern("x x ~ x").cycles(11).gain(dB(-20)).id("bench-return-hat-part");
  const returnBass = degrees("0 ~ 2 ~ 4 ~ 6 7", { key: minor, octave: 1 })
    .sound(subBass({ drive: norm(0.2) }).id("bench-return-bass")).cycles(11)
    .gain(dB(-16)).id("bench-return-bass-part");

  const intro = section("bench-intro", { length: bars(8), layers: [introHats] });
  const mainSection = section("bench-main-section", {
    length: bars(24), layers: [kick, snare, hats, bass],
  });
  const breakdown = section("bench-breakdown", {
    length: bars(8), layers: [introHats, breakdownBass],
  });
  const changedReturn = section("bench-changed-return", {
    length: bars(11), layers: [returnKick, returnSnare, returnHats, returnBass],
  });
  const song = arrange(
    intro,
    mainSection.repeat(2),
    breakdown,
    changedReturn,
  ).id("bench-routed-song");

  const ghostKick = s(kick808({ decay: ms(85) }).id("bench-ghost-kick"))
    .pattern("x ~ ~ x ~ ~ x ~").id("bench-ghost-kick-part");
  const drums = bus({
    id: "bench-drums",
    input: [kick, snare, returnKick, returnSnare],
    gain: dB(-2),
    chain: [
      eq([
        { type: "highpass", frequency: hz(25) },
        { type: "peak", frequency: hz(90), gain: dB(1.5), q: q(1) },
      ]).id("bench-drum-eq"),
      compressor({
        threshold: dbfs(-18), ratio: ratio(3), attack: ms(16), release: ms(110),
        lookahead: ms(5), knee: dB(4), detector: "peak",
      }).id("bench-drum-compressor"),
    ],
  });
  const cymbals = bus({
    id: "bench-cymbals",
    input: [introHats, hats, returnHats],
    pan: bipolar(0.16),
    chain: [eq([
      { type: "highpass", frequency: hz(550) },
      { type: "high-shelf", frequency: hz(8_500), gain: dB(-2) },
    ]).id("bench-cymbal-eq")],
  }).duck(ghostKick, {
    amount: dB(-3), attack: ms(3), release: ms(120), hold: ms(20),
    detector: "peak", band: hz(30, 180),
  }).width(norm(0.78), { monoBelow: hz(220) });
  const bassBus = bus({
    id: "bench-bass-bus", input: [bass, breakdownBass, returnBass], gain: dB(-2),
    chain: [eq([{ type: "lowpass", frequency: hz(2_400) }]).id("bench-bass-eq")],
  });
  const parallelDrums = send({
    id: "bench-parallel-drums", source: drums, level: dB(-11), preFader: true,
    chain: [
      compressor({
        threshold: dbfs(-25), ratio: ratio(6), attack: ms(4), release: ms(85),
        knee: dB(3), detector: "peak",
      }).id("bench-parallel-compressor"),
      distortion({ drive: norm(0.32), kind: "tube", mix: norm(0.38) })
        .id("bench-parallel-drive"),
    ],
    gain: dB(-4), pan: bipolar(-0.1),
  });
  const drumEcho = send({
    id: "bench-drum-echo", source: drums, level: dB(-14),
    chain: [
      delayFx({
        time: beats(0.5), feedback: norm(0.32), damping: norm(0.28),
        stereo: "ping-pong", mix: norm(1), maxTail: ms(1_500),
      }).id("bench-drum-delay"),
      reverb({
        size: norm(0.54), decay: ms(1_150), damping: norm(0.42),
        predelay: ms(12), mix: norm(0.34), maxTail: ms(1_800),
      }).id("bench-drum-room"),
    ],
  });
  const main = bus({
    id: "bench-main",
    input: [drums, cymbals, bassBus, parallelDrums, drumEcho],
    gain: dB(options.mainGainDb ?? 0),
  });
  const masterChain = [
    eq([
      { type: "low-shelf", frequency: hz(120), gain: dB(-1) },
      { type: "high-shelf", frequency: hz(10_000), gain: dB(0.75) },
    ]).id("bench-master-eq"),
    compressor({
      threshold: dbfs(-11), ratio: ratio(1.5), attack: ms(30), release: ms(180),
      makeup: dB(0.25), lookahead: ms(2),
    }).id("bench-master-compressor"),
    ...(options.limiter === false ? [] : [limiter({
      ceiling: dbtp(-1), release: ms(100), lookahead: ms(2),
    }).id("bench-master-limiter")]),
  ];

  return project({
    arrangement: song,
    master: master({ input: main, chain: masterChain }),
    tempo: bpm(120),
    executionContext: benchmarkContext(import.meta.dirname),
  });
}
