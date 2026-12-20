import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  arrange, audioClip, bars, beats, bipolar, bpm, bus, control, dB, dc, delayFx,
  contributors, dynamics, env, estimate, freeze, hz, impulse, instrument, lfo, master, ms, norm, notes,
  occupancy, phaseCorrelation, spectralOverlap, transients,
  note, NotePattern, project, render, s, sec, section, seq, sine, stack, standalone,
} from "../packages/sdk/src/index.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";
import { tempoMap, meterMap } from "../packages/sdk/src/musical-time.js";
import type { BarRange, BeatRange, TimeRange } from "../packages/sdk/src/index.js";

test("Buğu staggered chord preserves decimal nudges and long note durations through native rendering", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-bugu-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const voice = instrument(() => impulse().gain(dB(-12))).id("mist-choir");
  const chord = NotePattern.from(stack(
    note("A2", { duration: beats(14.93) }).nudge(beats(.15 / 4)),
    note("E3", { duration: beats(14.88) }).nudge(beats(.42 / 4)),
    note("C4", { duration: beats(15.09) }).nudge(beats(1.71 / 4)),
    note("G4", { duration: beats(14.49) }).nudge(beats(2.38 / 4)),
  )).cycle(bars(4)).sound(voice).id("atrium");
  const song = arrange(section("underpass", { length: bars(4), layers: [chord] }));
  const authored = project({ tempo: bpm(122), arrangement: song,
    master: master({ input: bus({ id: "main", input: song }) }), executionContext: { projectRoot: root } });
  const events = compileProjectIr(authored).ir.patterns.atrium!.events;
  assert.deepEqual(events.map(({onset, duration}) => [onset, duration]), [
    [{numerator:"3", denominator:"80"}, {numerator:"1493", denominator:"100"}],
    [{numerator:"21", denominator:"200"}, {numerator:"372", denominator:"25"}],
    [{numerator:"171", denominator:"400"}, {numerator:"1509", denominator:"100"}],
    [{numerator:"119", denominator:"200"}, {numerator:"1449", denominator:"100"}],
  ]);
  const result = await render(authored, "master", { sampleRate: 48000 });
  const samples = channel(inspectWav(await readFile(result.path)));
  const hits = [];
  for (const [frame, sample] of samples.entries()) if (sample !== 0) hits.push(frame);
  assert.deepEqual(hits, [.0375, .105, .4275, .595].map(beat => Math.round(beat * 48000 * 60 / 122)));
});

test("existing factual queries share the native mapped range resolver", async (t) => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clock-queries-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const first=s(instrument(()=>sine(hz(220)).gain(dB(-24)))).pattern("x ~ x ~").id("part-a");
  const second=first.gain(dB(-6)).id("part-b");
  const song=arrange(section("s",{length:bars(4),layers:[first,second]}));
  const authored=project({arrangement:song,master:master({input:bus({id:"main",input:[bus({id:"a",input:first}),bus({id:"b",input:second})]})}),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(600)},{at:beats(4),bpm:bpm(300)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]),executionContext:{projectRoot:root}});
  const analysis=await render(authored,"master",{intent:"analysis",sampleRate:48000});
  const queries=[
    (range:TimeRange|BeatRange|BarRange)=>contributors(authored,{renderHash:analysis.renderHash,summingPoint:"main",band:hz(100,1000),range}),
    (range:TimeRange|BeatRange|BarRange)=>occupancy(authored,analysis.renderHash,{range}),
    (range:TimeRange|BeatRange|BarRange)=>spectralOverlap(authored,analysis.renderHash,"a","b",{range}),
    (range:TimeRange|BeatRange|BarRange)=>transients(authored,analysis.renderHash,"a",{range}),
    (range:TimeRange|BeatRange|BarRange)=>dynamics(authored,analysis.renderHash,"a",{range}),
    (range:TimeRange|BeatRange|BarRange)=>phaseCorrelation(authored,analysis.renderHash,[["a","b"]],{range}),
  ];
  for(const query of queries){
    const expected=await query(sec(.4,1.8));
    assert.equal(expected.status,"ok");
    assert.deepEqual(await query(beats(4,11)),expected);
    assert.deepEqual(await query(bars(1,3)),expected);
  }
});

test("musical clock renders mapped notes and resolves exact beat/bar excerpts", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clock-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const voice = instrument(({ note }) => sine(note).gain(dB(-18)),
    {ampEnvelope: env.adsr({ attack: ms(2), decay: ms(4), sustain: norm(0.8), release: ms(40) })}).id("clock-voice");
  const source = notes(["A4"], { duration: beats(10) }).sound(voice).id("clock-note");
  const authored = standalone(source, {
    tempoMap: tempoMap([{at: beats(0), bpm: bpm(120)}, {at: beats(4), bpm: bpm(60)}, {at: beats(7), bpm: bpm(90)}]),
    meterMap: meterMap([{at: beats(0), numerator: 4, denominator: 4}, {at: beats(8), numerator: 3, denominator: 4}]),
    executionContext: {projectRoot: root},
  });
  for (const sampleRate of [44100, 48000, 96000] as const) {
    const full = await render(authored, "master", { sampleRate });
    const wav = inspectWav(await readFile(full.path));
    assert.equal(wav.frames, sampleRate * 7.04);
    for (const [range, start, end] of [[beats(4, 10), sampleRate * 2, sampleRate * 7], [bars(1, 2), sampleRate * 2, sampleRate * 17 / 3]] as const) {
      const preview = await estimate(authored, "master", {range, sampleRate});
      assert.ok(preview.audioSecondsToProcess > 0);
      const partial = await render(authored, "master", {range, sampleRate});
      const excerpt = inspectWav(await readFile(partial.path));
      assert.equal(excerpt.frames, end - start);
      assert.deepEqual(excerpt.bytes.subarray(excerpt.dataOffset), wav.bytes.subarray(wav.dataOffset + start * 8, wav.dataOffset + end * 8));
      const warm = await render(authored, "master", {range, sampleRate});
      assert.equal(warm.cached, true);
      assert.equal(warm.nativePcmHash, partial.nativePcmHash);
    }
  }
});

test("musical clock renders each bar at independently calculated mapped event frames", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-meter-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const voice = instrument(() => impulse().gain(dB(-12))).id("meter-click");
  const part = s(voice).pattern("x").id("meter-pulses");
  const song = arrange(section("meter-phrase", {length:bars(4),layers:[part]}));
  const authored = project({arrangement:song,master:master({input:bus({id:"main",input:song})}),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(600)},{at:beats(4),bpm:bpm(300)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]),executionContext:{projectRoot:root}});
  const full = await render(authored,"master",{sampleRate:48000});
  const wav = inspectWav(await readFile(full.path));
  assert.equal(wav.frames,115200);
  assert.deepEqual([...channel(wav).entries()].filter(([,value]) => value !== 0).map(([frame]) => frame),[0,19200,57600,86400]);
  const range = await render(authored,"master",{sampleRate:48000,range:bars(2,4)});
  const excerpt = inspectWav(await readFile(range.path));
  assert.deepEqual(excerpt.bytes.subarray(excerpt.dataOffset),wav.bytes.subarray(wav.dataOffset+57600*8));
});

test("musical LFO clocks render through project graphs and restore exact excerpts", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clock-lfo-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const common = {duration:sec(2),executionContext:{projectRoot:root},
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(600)},{at:beats(4),bpm:bpm(300)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}])};
  for (const sampleRate of [44100,48000,96000] as const) for (const [period,expected] of [[bars(1),-1/3],[beats(4),-0.5]] as const) {
    const modulation = control.map(lfo.saw(period), {input:[bipolar(-1),bipolar(1)],output:[norm(0),norm(1)]});
    const authored = standalone(dc(1).mul(modulation).gain(dB(-12)),common);
    const full = await render(authored,"master",{sampleRate});
    const wav = inspectWav(await readFile(full.path));
    assert.ok(Math.abs(channel(wav)[Math.round(sampleRate*1.4)]! - Math.fround((expected+1)/2)*Math.fround(10 ** (-12/20))) < 2e-7);
    const partial = await render(authored,"master",{sampleRate,range:sec(1.25,1.75)});
    const excerpt = inspectWav(await readFile(partial.path));
    assert.deepEqual(excerpt.bytes.subarray(excerpt.dataOffset),wav.bytes.subarray(wav.dataOffset+sampleRate*1.25*8,wav.dataOffset+sampleRate*1.75*8));
  }
});

test("musical pattern controls follow mapped onsets through native bus gain", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clock-pattern-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const source = audioClip(freeze(dc(.25),{duration:ms(3000)}),{duration:bars(4)});
  const song = arrange(section("control-clock",{length:bars(4),layers:[source]}));
  for (const sampleRate of [44100,48000,96000] as const) for (const interpolation of ["step","linear"] as const) {
    const gain = seq(dB(-12),dB(-6)).cycle(bars(2)).toControl({interpolation});
    const authored = project({arrangement:song,master:master({input:bus({id:"main",input:song,gain})}),
      tempoMap:tempoMap([{at:beats(0),bpm:bpm(600)},{at:beats(4),bpm:bpm(300)}]),
      meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(8),numerator:3,denominator:4}]),executionContext:{projectRoot:root}});
    const rendered = await render(authored,"master",{sampleRate});
    const wav = inspectWav(await readFile(rendered.path));
    const values = channel(wav);
    for (const [frame,gainDb] of [[0,-12],[sampleRate*.4,-6],[sampleRate*1.2,-12],[sampleRate*1.8,-6],[sampleRate*.2,interpolation==="step"?-12:-9]]) {
      assert.ok(Math.abs(values[Math.round(frame!)]! - .25*10**(gainDb!/20))<1e-6,`${interpolation}/${frame}`);
    }
    const partial = await render(authored,"master",{sampleRate,range:bars(2,4)});
    const excerpt = inspectWav(await readFile(partial.path));
    assert.deepEqual(excerpt.bytes.subarray(excerpt.dataOffset),wav.bytes.subarray(wav.dataOffset+sampleRate*1.2*8));
  }
});

test("musical beat delay follows mapped echoes with exact checkpoint excerpts", async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clock-delay-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const source = s(instrument(()=>impulse().gain(dB(-12)))).pattern("x ~ ~ ~");
  const song = arrange(section("echo-clock",{length:beats(4),layers:[source]}));
  const authored = project({arrangement:song,master:master({input:bus({id:"main",input:song,
    chain:[delayFx({time:beats(1),feedback:norm(.5),damping:norm(0),mix:norm(1),maxTail:ms(2000)})]})}),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(2),bpm:bpm(60)}]),executionContext:{projectRoot:root}});
  for(const sampleRate of [44100,48000,96000] as const) {
  const full = await render(authored,"master",{sampleRate,tail:"auto"});
  const wav = inspectWav(await readFile(full.path));
  const samples = channel(wav);
  const first = samples[sampleRate*.5]!;
  assert.ok(first>.1);
  for (const [frame,factor] of [[sampleRate,.5],[sampleRate*2,.25],[sampleRate*3,.125]]) {
    assert.ok(Math.abs(samples[frame!]! - first*factor!)<1e-6,`echo ${frame}`);
  }
  const partial = await render(authored,"master",{sampleRate,range:sec(1.25,2.75)});
  const excerpt = inspectWav(await readFile(partial.path));
  assert.deepEqual(excerpt.bytes.subarray(excerpt.dataOffset),wav.bytes.subarray(wav.dataOffset+sampleRate*1.25*8,wav.dataOffset+sampleRate*2.75*8));
  assert.ok(partial.cache.hits.some(key=>key.startsWith("checkpoint:")));
  }
});


interface Wav { sampleRate: number; channels: number; frames: number; dataOffset: number; bytes: Buffer }
function inspectWav(bytes: Buffer): Wav {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  const channels = bytes.readUInt16LE(22); const sampleRate = bytes.readUInt32LE(24); const bits = bytes.readUInt16LE(34);
  assert.equal(bits, 32);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4); const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") return { sampleRate, channels, frames: size / (channels * 4), dataOffset: offset + 8, bytes };
    offset += 8 + size + (size % 2);
  }
  throw new Error("data chunk missing");
}
function channel(wav: Wav, channelIndex = 0): Float32Array {
  const values = new Float32Array(wav.frames);
  for (let frame = 0; frame < wav.frames; frame += 1) values[frame] = wav.bytes.readFloatLE(wav.dataOffset + (frame * wav.channels + channelIndex) * 4);
  return values;
}
