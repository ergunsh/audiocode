#!/usr/bin/env node
// Ordinary SDK programs generate the source WAVs; no alternate IR/DSP path.
import {resolve} from 'node:path';
import {beats, bpm, dB, degrees, env, instrument, key, kick808, ms, norm, registry, render, s, sec, sine, standalone} from '../dist/index.js';
const projectRoot=resolve(import.meta.dirname,'../examples');
const executionContext={projectRoot};
const drums=s(kick808()).pattern('x ~ x x').gain(dB(-12));
const voice=instrument(({note})=>sine(note).gain(dB(-18)),{ampEnvelope:env.adsr({attack:ms(4),decay:ms(70),sustain:norm(.55),release:ms(40)})});
const melody=degrees('0 2 4 6',{key:key('A','minor'),octave:3,duration:beats(1)}).sound(voice);
const imported=[];
for(const [name,source] of [['drums',drums],['melody',melody]]) {
  const rendered=await render(standalone(source,{tempo:bpm(120),executionContext}),'master',{range:sec(0,2)});
  imported.push(await registry(projectRoot).import(rendered.path,{as:`clip-example/${name}`}));
}
console.log(JSON.stringify({ok:true,projectRoot,imported},null,2));
