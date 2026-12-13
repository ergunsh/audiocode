import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {NotePattern,beats,bpm,cat,dB,degrees,env,instrument,key,ms,norm,notes,render,sec,sine,standalone} from "../packages/sdk/src/index.js";
import {chord,voicing,pitch} from "../packages/sdk/src/index.js";
import {compileProjectIr} from "../packages/sdk/src/ir.js";
import {channel,inspectWav} from "./audio-helpers.js";

test("Nocturne harmony renders as one pool and matches independently authored degree voices at every rate",async t=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-harmony-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const makeVoice=()=>instrument(v=>sine(v.note),{ampEnvelope:env.adsr({attack:ms(0),decay:ms(0),sustain:norm(1),release:ms(0)})}).voices(6);
  const voice=makeVoice();
  const progression=NotePattern.from(cat(...['Fm','Db','Ab','Eb'].map(symbol=>notes(voicing(chord(symbol,{octave:3}),{range:[pitch('C3'),pitch('B4')]}).pitches,{duration:beats(4),velocity:norm(1)}))));
  const part=progression.sound(voice).gain(dB(-20)).cycles(4).id('pad');
  const project=standalone(part,{tempo:bpm(240),executionContext:{projectRoot:root}});
  const expected=[[53,56,60],[49,53,56],[56,60,63],[51,55,58]];
  // Independent pre-existing authoring path: three scale-degree voices.
  // The new parser, voicing and NotePattern.from do not construct this reference.
  const reference=standalone(['<0 -2 2 -1>','<2 0 4 1>','<4 2 6 3>'].map(pattern=>
    degrees(pattern,{key:key('F','minor'),octave:3,duration:beats(4),velocity:norm(1)})
      .sound(makeVoice()).gain(dB(-20)).cycles(4)),{tempo:bpm(240),executionContext:{projectRoot:root}});
  const ir=compileProjectIr(project).ir;
  assert.equal(Object.keys(ir.instruments).length,1);
  for(let bar=0;bar<4;bar++)assert.deepEqual(ir.patterns.pad!.events.filter(e=>Number(e.onset.numerator)/Number(e.onset.denominator)===bar*4).map(e=>e.pitch.midi).sort((a,b)=>a-b),expected[bar]);
  for(const sampleRate of [44100,48000,96000] as const){
    const full=await render(project,'master',{sampleRate,tail:'truncate'});
    const wav=inspectWav(await readFile(full.path));assert.equal(wav.frames,4*sampleRate);
    const left=channel(wav),right=channel(wav,1);assert.deepEqual(left,right);
    const referenceWav=inspectWav(await readFile((await render(reference,'master',{sampleRate,tail:'truncate'})).path));
    let worst=0;
    for(let c=0;c<2;c++){
      const actual=channel(wav,c),expectedPcm=channel(referenceWav,c);
      assert.equal(actual.length,expectedPcm.length);
      for(let frame=0;frame<actual.length;frame++)worst=Math.max(worst,Math.abs(actual[frame]!-expectedPcm[frame]!));
    }
    // Separate layers change f32 sum/gain order; the existing normalized-gain
    // reference budget allows only that rounding, not pitch or timing errors.
    assert.ok(worst<1e-6,`${sampleRate}: independent degree-voice PCM error ${worst}`);
    t.diagnostic(`${sampleRate} Hz: independent degree-voice PCM error ${worst}; ${wav.frames} frames; ${full.nativePcmHash}`);
    const warm=await render(project,'master',{sampleRate,tail:'truncate'});assert.equal(warm.cached,true);assert.equal(warm.nativePcmHash,full.nativePcmHash);
    const range=await render(project,'master',{sampleRate,tail:'truncate',range:sec(.713,2.043)});
    const manifest=JSON.parse(await readFile(range.manifestPath,'utf8'));
    const excerpt=inspectWav(await readFile(range.path));
    for(let c=0;c<2;c++)assert.deepEqual(channel(excerpt,c),channel(wav,c).slice(manifest.range.startFrame,manifest.range.endFrame));
  }
});
