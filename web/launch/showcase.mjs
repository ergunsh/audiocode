import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bus, master, project, render } from '../../dist/index.js';
import { addStock } from '../../dist/stock.js';
import { auditionCanvas as ferry } from './night-ferry.ts';
import { auditionCanvas as tide } from '../../consumer/recipes/tide.ts';
import { auditionCanvas as street } from '../../consumer/recipes/stock.ts';

const projectRoot = resolve('.audio/verification/launch/showcase');
const options = { intent:'export', encoding:'wav-pcm24', sampleRate:48000 };
const hash = data => createHash('sha256').update(data).digest('hex');
const files = new Map();
const context = { projectRoot };
const collections = [
  ['Night Ferry','Deep house','web/launch/night-ferry.ts',ferry,'Keep the groove. What else could the bells play?', [
    ['Drums','kit'],['Percussion','hands'],['Bass','bass'],['Keys','chords'],['Bells','bells']]],
  ['Neap Tide','Ambient','consumer/recipes/tide.ts',tide,'Can the harp answer the piano a little differently?', [
    ['Drums','beat'],['Bass','bass'],['Piano','felt'],['Harp','right'],['Strings','air']]],
  ['Side Street','Jazz house','consumer/recipes/stock.ts',street,'Give the sax a different rhythm. Keep the chords.', [
    ['Drums','drums'],['Percussion','percussion'],['Bass','bass'],['Keys','keys'],['Horns','horn-and-bells','room']]],
];

function waveform(wav, frames, count) {
  const values = Array(count).fill(0);
  assert.equal(wav.readUInt32LE(24),48000);
  assert.equal(wav.readUInt16LE(22),2);
  assert.equal(wav.readUInt16LE(34),24);
  for (let i=44;i<wav.length;i+=6) {
    const n=Math.floor((i-44)*count/(frames*6));
    if(n>=count) break;
    values[n]=Math.max(values[n],Math.abs(wav.readIntLE(i,3)),Math.abs(wav.readIntLE(i+3,3)));
  }
  const max=Math.max(...values);
  assert(max>8192);
  return values.map(x=>Math.round(100*Math.sqrt(x/max)));
}

async function encode(input, filter) {
  const path=resolve(projectRoot,'preview.mp3');
  execFileSync('ffmpeg',['-v','error','-y','-i',input,'-map_metadata','-1','-af',filter,
    '-c:a','libmp3lame','-b:a','160k',
    path],{stdio:'inherit'});
  const name=hash(await readFile(path)).slice(0,20)+'.mp3';
  const final=resolve(projectRoot,name);
  await rename(path,final);
  files.set(name,final);
  return name;
}

async function arrangeTrack([title,genre,file,canvas,request,parts]) {
  const code=await readFile(file,'utf8');
  const imports=code.match(/^\/\/ audiocode samples add (.+)$/m);
  assert(imports);
  await addStock(projectRoot,imports[1].split(' '));
  const score=canvas.preview(canvas.initial), tempo=score.tempo.value;
  const [control]=canvas.controls;
  const partIndex=parts.findIndex(([label])=>label===control.label);
  assert(control.type==='Choice' && partIndex>=0 && canvas.initial.variation===0);
  assert(parts[partIndex].includes(control.solo[0].id));
  let bars=0;
  const sections=score.arrangement.instances.map(({effective})=>{
    const start=bars*240/tempo;
    bars+=effective.length.value;
    return {title:effective.explicitId.replaceAll('-',' ').replace(/^./,s=>s.toUpperCase()),start,end:bars*240/tempo};
  });
  const focus=sections.findIndex(s=>Math.abs(s.start-(canvas.loopBars[0]-1)*240/tempo)<.001);
  assert(focus>=0 && Math.abs(sections[focus].end-canvas.loopBars[1]*240/tempo)<.001);
  const variants=[];
  let lanes,frames;
  for(const [variation,label] of control.options.entries()){
    const take=canvas.preview({variation});
    const result=await render({...take,executionContext:context},'master',options);
    assert.equal(result.measurements.clipping.samples,0);
    const wav=await readFile(result.path);
    frames??=(wav.length-44)/6;
    assert(frames/48000>=sections.at(-1).end-.001);
    const name=result.encodedFileHash.slice(-16)+'.wav';
    files.set(name,result.path);
    const preview=await encode(result.path,'volume=-2dB,apad=whole_len='+frames+',atrim=end_sample='+frames);
    const selected=await renderParts(take,parts,frames,lanes?partIndex:null);
    lanes??=selected;
    variants.push({label,name,preview,peaks:waveform(wav,frames,240),part:selected[partIndex]});
  }
  assert.equal(new Set(variants.map(v=>v.name)).size,variants.length);
  console.log({title,frames,variants:variants.map(v=>v.label)});
  return {title,genre,tempo,code,sections,lanes,variants,duration:frames/48000,request,focus,partIndex};
}

async function renderParts(score,parts,frames,only){
  // Tap the real top-level routes. Keep sends with their source and group
  // the direct bass pattern in its own bus. Never change the master export.
  const root=score.master.input;
  const inputs=new Map(root.inputs.map(source=>[source.explicitId??'bass',source]));
  assert.deepEqual(parts.flatMap(([, ...keys])=>keys).sort(),[...inputs.keys()].sort());
  assert(!root.chain.length && root.panPosition.value===0);
  const groups=parts.map(([, ...keys],i)=>bus({
    id:'listen-'+i,input:keys.map(key=>inputs.get(key)),gain:root.gainDb,
  }));
  const listening=project({tempo:score.tempo,arrangement:score.arrangement,
    master:master({input:bus({id:'audition',input:groups})}), executionContext:context});
  const lanes=[];
  for(const [i,group] of groups.entries()){
    if(only!==null && i!==only)continue;
    const part=await render(listening,group,options);
    assert.equal(part.measurements.clipping.samples,0);
    const peaks=waveform(await readFile(part.path),frames,360);
    // The stems bypass the final limiter. Leave the same headroom on all
    // previews so hiding one part cannot turn cancellation into clipping.
    const src=await encode(part.path,'volume=-2dB,apad=whole_len='+frames+',atrim=end_sample='+frames);
    lanes[i]={label:parts[i][0],src,peaks};
  }
  return lanes;
}

export async function makeShowcase(){
  await mkdir(projectRoot,{recursive:true});
  const tracks=[];
  for(const row of collections)tracks.push(await arrangeTrack(row));
  return {tracks,files};
}
