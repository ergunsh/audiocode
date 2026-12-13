import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {arrange,audioClip,bars,beats,bpm,bus,dB,delayFx,distortion,hz,instrument,master,meterMap,ms,norm,note,project,registry,render,sample,sec,section,sine,standalone,tempoMap,transition} from "../packages/sdk/src/index.js";
import {channel,inspectWav} from "./audio-helpers.js";

test("overlap and fade bars traverse meter and tempo changes before native placement",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-clock-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const voice=instrument(()=>sine(hz(220)).gain(dB(-20)));
  const part=()=>note("A3",{duration:beats(12)}).sound(voice);
  const song=arrange(section("before",{length:beats(4),layers:[part()],transitionOut:transition.overlap({duration:bars(.25)})}),section("after",{length:bars(1),layers:[part()],transitionOut:transition.fade({duration:bars(.5)})}));
  const authored=project({arrangement:song,master:master({input:bus({id:"main",input:song})}),
    tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(4),bpm:bpm(90)}]),
    meterMap:meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(4),numerator:3,denominator:4}]),executionContext:{projectRoot:root}});
  // Independently: incoming start beat 3 = 1.5 s; one bar ends at beat
  // 6.25 = 3.5 s. Its last half bar starts at beat 4.75 = 2.5 s.
  for(const sampleRate of [44100,48000,96000] as const) {
    const full=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const wav=inspectWav(await readFile(full.path));assert.equal(wav.frames,3.5*sampleRate);
    const carrier=channel(inspectWav(await readFile((await render(standalone(part(),{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,tail:"truncate"})).path)));
    let worst=0;
    for(let c=0;c<2;c++)for(const [frame,actual] of channel(wav,c).entries()) {
      const local=frame-1.5*sampleRate,gain=Math.fround(Math.min(1,Math.max(0,3.5-frame/sampleRate)));
      const expected=Math.fround(carrier[frame]!+(local<0?0:Math.fround(carrier[local]!*gain)));
      worst=Math.max(worst,Math.abs(actual-expected));
    }
    assert.ok(worst<1e-7,`${sampleRate}: independent mapped bars ${worst}`);
    const range=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview",range:sec(1.41,3.31)});
    const meta=JSON.parse(await readFile(range.manifestPath,"utf8"));
    assert.deepEqual((await readFile(range.path)).subarray(44),wav.bytes.subarray(44+meta.range.startFrame*8,44+meta.range.endFrame*8));
  }
});

test("shared nonlinear and delay effects process section output once and keep their own tails",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-effects-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const voice=instrument(v=>sine(v.note).gain(dB(-17)));
  const left=note("A3",{duration:beats(8)}).sound(voice).id("left");
  const right=note("C4",{duration:beats(8)}).sound(voice).id("right");
  const song=arrange(section("cut",{length:beats(3),layers:[left],transitionOut:transition.cut()}),section("fade",{length:beats(3),layers:[right],transitionOut:transition.fade({duration:beats(1)})}));
  const make=(arrangement:ReturnType<typeof arrange>,chain:Parameters<typeof bus>[0]["chain"]=[])=>project({arrangement,tempo:bpm(120),master:master({input:bus({id:"main",input:arrangement,chain})}),executionContext:{projectRoot:root}});
  for(const sampleRate of [44100,48000,96000] as const) {
    const dry=await render(make(song),"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const name=`dry-${sampleRate}`;await registry(root).import(dry.path,{as:name});
    const reference=arrange(audioClip(sample(name),{duration:beats(6)}));
    const chains=[
      [delayFx({time:ms(137),feedback:norm(.35),mix:norm(.4)})],
      [distortion({kind:"tube",drive:norm(.5),mix:norm(.7)}),delayFx({time:ms(137),feedback:norm(.35),mix:norm(.4)})],
    ];
    for(const chain of chains) {
      const actual=await render(make(song,chain),"master",{sampleRate,quality:"preview",intent:"preview"});
      const expected=await render(make(reference,chain),"master",{sampleRate,quality:"preview",intent:"preview"});
      assert.equal(actual.nativePcmHash,expected.nativePcmHash,`${sampleRate}: effects match processing independently captured section output`);
      const wav=inspectWav(await readFile(actual.path));
      assert.ok(wav.frames>3*sampleRate,"shared echo has a finite output tail after the section cut");
      assert.ok(channel(wav).slice(3*sampleRate).some(value=>Math.abs(value)>1e-5),"the shared effect tail remains audible PCM");
    }
  }
});
