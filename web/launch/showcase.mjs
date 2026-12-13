import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { arrange, bars, bus, master, project, registry, render, section } from '../../dist/index.js';
import { addStock } from '../../dist/stock.js';
import { projectSignal } from '../../dist/dev/scope.js';
import { validSpec } from '../../dist/canvas.js';
import { auditionCanvas as ferry } from './night-ferry.ts';
import { auditionCanvas as tide } from '../../consumer/recipes/tide.ts';
import { auditionCanvas as street } from '../../consumer/recipes/stock.ts';
import { auditionCanvas as felt, patterns as melodies } from './felt-room.ts';
import { auditionCanvas as cut, patterns as rhythms } from './cut-through.ts';
import { auditionCanvas as surge, songTitle as surgeTitle } from './surge.ts';
import { auditionCanvas as dance, recordings as danceParts, songTitle as danceTitle } from './dokuz.ts';


const options = { intent:'export', encoding:'wav-pcm24', sampleRate:48000 };
const hash = data => createHash('sha256').update(data).digest('hex');

// Losslessly unpack the launch recordings into the disposable native project.
// Preserve the original stereo PCM24 header as well as the samples.
async function recording(projectRoot,folder,tag){
  const pcm=execFileSync('ffmpeg',['-v','error','-i',resolve('web/launch',folder,tag+'.flac'),
    '-f','s24le','pipe:1'],{maxBuffer:16<<20});
  const header=Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(pcm.length+36,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(2,22);
  header.writeUInt32LE(48000,24); header.writeUInt32LE(48000*6,28);
  header.writeUInt16LE(6,32); header.writeUInt16LE(24,34);
  header.write('data',36); header.writeUInt32LE(pcm.length,40);
  const path=resolve(projectRoot,folder+'-'+tag+'.wav');
  await writeFile(path,Buffer.concat([header,pcm]));
  return path;
}

const steps=(first,last,step)=>Array.from({length:1+(last-first)/step},(_,i)=>first+i*step);
const echo={key:'echo',low:'Dry',high:'Wet',values:steps(0,60,5),unit:'%'};
const level={key:'level',low:'Behind',high:'Forward',values:steps(-24,0,1),unit:'dB'};
const accentKeys=steps(1,8,1).map(i=>'accent'+i);
const accents=levels=>Object.fromEntries(accentKeys.map((key,i)=>[key,levels[i]]));

// Each follow-up pairs the authored phrase choice with a listening control
// and plots chosen for that question. Use the same control schema as a song.
const bells={
  request:'I like the groove. Could the bells play something softer, with a little more echo?',
  control:{type:'Knobs',id:'tone',label:'Bells',title:'Shape the sound',knobs:[
    {key:'brightness',label:'Brightness',low:'Dark',high:'Open',values:steps(0,100,5),unit:'%'},
    {...echo,label:'Echo'},{...level,label:'Level'},
  ]},
  initial:{brightness:100,echo:0,level:0}, plots:['Waveform','Spectrum'],
};
const harp={
  request:'Could the harp answer the piano from a little further away?',
  control:{type:'Pad',id:'distance',label:'Harp',title:'Place the harp',
    x:{...level,low:'Soft',high:'Loud'},y:{...echo,high:'Echo'}},
  initial:{level:0,echo:0}, plots:['Envelope','Waveform'],
};
const horns={
  request:'Could the sax come in on the offbeat and lean into the last few notes?',
  control:{type:'Curve',id:'accents',label:'Accent',title:'Shape the accents',
    keys:accentKeys,levels:['pp','p','mp','mf','f','ff']},
  initial:accents([5,5,5,5,5,5,5,5]), plots:['Waveform','Envelope'],
  presets:[
    {type:'Button',label:'Backbeat',patch:accents([2,5,2,5,2,5,2,5])},
    {type:'Button',label:'Swell',patch:accents([0,2,4,5,5,4,2,0])},
    {type:'Button',label:'Fade out',patch:accents([5,5,4,4,3,2,1,0])},
  ],
};
const circleDance=[danceTitle,'9/8 dance','web/launch/dokuz.ts',dance,{
  request:'Can the clarinet and trumpet trade lines? I’d love to move them around the courtyard.',
  control:dance.controls[1],initial:{pan:0,distance:0},plots:['Waveform','Envelope'],
},[['Drums','drums','terrace'],['Tuba','tuba'],['Trombone','trombone','brass-room'],
   ['Chords','chords','chord-room'],['Lead','lead','lead-room']]];
export const collections = [
  ['Side Street','Jazz house','consumer/recipes/stock.ts',street,horns, [
    ['Drums','drums'],['Percussion','percussion'],['Bass','bass'],['Keys','keys'],['Horns','horn-and-bells','room']]],
  circleDance,
  ['Night Ferry','Deep house','web/launch/night-ferry.ts',ferry,bells, [
    ['Drums','kit'],['Percussion','hands'],['Bass','bass'],['Keys','chords'],['Bells','bells']]],
  ['Neap Tide','Ambient','consumer/recipes/tide.ts',tide,harp, [
    ['Drums','beat'],['Bass','bass'],['Piano','felt'],['Harp','right'],['Strings','air']]],
];
export const alternatives = [
  ['Felt Room','Chamber','web/launch/felt-room.ts',felt,{
    request:'I like those chords. Can we try a few different piano melodies over them?',
    control:felt.controls[0],plots:['Waveform','Envelope'],patterns:melodies,
  },[['Left hand','felt'],['Bass','bass'],['Harp','harp'],['Piano','piano'],['Bows','bowed']]],
  ['Cut Through','UK garage','web/launch/cut-through.ts',cut,{
    request:'Can I play around with the hi-hats and keep that bass line?',
    control:cut.controls[0],plots:['Waveform','Envelope'],patterns:rhythms,
  },[['Drums','kit'],['Hi-hats','hats'],['Bass','bass'],['Keys','keys'],['Percussion','hands']]],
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

export async function makeShowcase(projectRoot,alternate=false){
  const files=new Map();
  const context={projectRoot};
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

  // The eight-bar Canvas uses the original project's choice, trims, knobs and clean stems.
  async function arrangeSurge(){
    assert(validSpec(surge));
    const [choice,control]=surge.controls;
    const {pattern:initialChoice,...values}=surge.initial;
    const code=await readFile('web/launch/surge.ts','utf8');
    const title=surgeTitle, tempo=surge.preview(surge.initial).tempo.value;
    const frames=Math.round(surge.loopBars[1]*240/tempo*48000);
    const duration=frames/48000, passage={title:'Loop',start:0,end:duration};
    const sections=[{title:'Lock',start:0,end:duration/2},{title:'Lift',start:duration/2,end:duration}];
    const panel={request:'I love the groove. Can we try a few different synth patterns?',
      choice:choice.title,control,plots:['Waveform','Envelope']};
    const samples=registry(projectRoot);
    for(const tag of ['kick','rumble','factory','hats','grind',...choice.options.map(name=>name.toLowerCase())]){
      await samples.import(await recording(projectRoot,'surge',tag),{as:'surge/'+tag});
    }
    const parts=[['Kick','kick'],['Rumble','rumble'],['Metal','factory'],['Hats','hats'],['Pulse','pulse'],['Grit','grit']];
    const partIndex=parts.findIndex(([,key])=>key==='pulse');
    const variants=[];
    let lanes;
    for(const [pattern,label] of choice.options.entries()){
      const take=surge.preview({...values,pattern});
      const result=await render({...take,executionContext:context},'master',{...options,tail:'truncate'});
      assert.equal(result.measurements.clipping.samples,0);
      const wav=await readFile(result.path);
      assert.equal((wav.length-44)/6,frames);
      const name=result.encodedFileHash.slice(-16)+'.wav';
      files.set(name,result.path);
      // The EQ is linear, so apply it per lane. Reserve headroom for knob
      // boosts in the live mix. The native downloads retain the final limiter.
      const selected=await renderParts(take,parts,frames,lanes?partIndex:null,{chain:[take.master.chain[0]],trim:-6});
      lanes??=selected;
      const part=selected[partIndex];
      variants.push({label,values,name,peaks:waveform(wav,frames,240),part,signal:passageSignal(part.src,passage,panel.plots)});
    }
    assert.equal(new Set(variants.map(v=>v.part.src)).size,choice.options.length);
    console.log({title,frames,variants:variants.map(v=>v.label)});
    return {title,genre:'Techno',tempo,code,sections,lanes,variants,duration,panel,partIndex,loopBars:surge.loopBars,
      passage,initialChoice,balance:parts.map(([,key])=>key)};
  }

  async function arrangeTrack([title,genre,file,canvas,panel,parts]) {
    const code=await readFile(file,'utf8');
    const imports=code.match(/^\/\/ audiocode samples add (.+)$/m);
    if(canvas===dance){
      const samples=registry(projectRoot);
      for(const tag of danceParts)await samples.import(await recording(projectRoot,'dokuz',tag),{as:'dokuz/'+tag});
      assert(validSpec(canvas));
    }else{
      assert(imports);
      await addStock(projectRoot,imports[1].split(' '));
    }
    const score=canvas.preview(canvas.initial), tempo=score.tempo.value;
    const [control]=canvas.controls;
    const partIndex=parts.findIndex(([label])=>label===control.label);
    assert(partIndex>=0);
    assert(parts[partIndex].includes(control.solo[0].id));
    if(panel.patterns){
      assert.deepEqual(panel.patterns[0].patch,canvas.initial);
      assert(validSpec(canvas));
    }else assert(validSpec({
      controls:[control,panel.control], initial:{...canvas.initial,...panel.initial}, loopBars:canvas.loopBars,
      layout:{type:'Row',children:[control.id,...panel.plots.map(type=>({type,source:control.solo[0].id})),
        panel.control.id,...panel.presets??[]]},
    }));
    // These demos each have one meter and tempo. A bar of 9/8 spans 4.5 beats.
    assert.equal(score.meterMap.points.length,1);
    assert.equal(score.tempoMap.points.length,1);
    const [{numerator,denominator}]=score.meterMap.points;
    const secondsPerBar=240*numerator/denominator/tempo;
    let bars=0;
    const sections=score.arrangement.instances.map(({effective})=>{
      const start=bars*secondsPerBar;
      bars+=effective.length.value;
      return {title:effective.explicitId.replaceAll('-',' ').replace(/^./,s=>s.toUpperCase()),start,end:bars*secondsPerBar};
    });
    const focus=sections.findIndex(s=>Math.abs(s.start-(canvas.loopBars[0]-1)*secondsPerBar)<.001);
    assert(focus>=0 && Math.abs(sections[focus].end-canvas.loopBars[1]*secondsPerBar)<.001);
    const passage=canvas===dance?sections[focus]:undefined;
    const variants=[];
    let lanes,frames;
    const patterns=panel.patterns??control.options.map((label,variation)=>({label,patch:{variation}}));
    for(const {label,patch} of patterns){
      const take=canvas.preview({...canvas.initial,...patch});
      const result=await render({...take,executionContext:context},'master',passage?{...options,tail:'truncate'}:options);
      assert.equal(result.measurements.clipping.samples,0);
      const wav=await readFile(result.path);
      frames??=(wav.length-44)/6;
      assert(frames/48000>=sections.at(-1).end-.001);
      const name=result.encodedFileHash.slice(-16)+'.wav';
      files.set(name,result.path);
      const preview=passage?undefined:await encode(result.path,'volume=-2dB,apad=whole_len='+frames+',atrim=end_sample='+frames);
      const selected=await renderParts(take,parts,frames,lanes?partIndex:null,passage?{trim:-1}:undefined);
      lanes??=selected;
      const signal=passageSignal(selected[partIndex].src,sections[focus],panel.plots);
      variants.push({label,values:panel.patterns?patch:panel.initial,name,preview,peaks:waveform(wav,frames,240),part:selected[partIndex],signal});
    }
    assert.equal(new Set(variants.map(v=>v.name)).size,variants.length);
    console.log({title,frames,variants:variants.map(v=>v.label)});
    const bank=panel.patterns?await noteBank(canvas,control):undefined;
    return {title,genre,tempo,code,sections,lanes,variants,duration:frames/48000,panel,bank,focus,passage,partIndex,loopBars:canvas.loopBars};
  }

  // Each instrument gets one short stereo render per note, using the score's
  // own instrument, routing, pan, space and gain. Edits can then play locally.
  async function noteBank(canvas,control){
    const files=[];
    const drums=control.type==='Steps';
    for(let i=1;i<(drums?3:control.levels.length);i++){
      const values=drums?{[control.key]:String(i).padEnd(16,'0')}:
        Object.fromEntries(control.keys.map((key,j)=>[key,j?0:i]));
      const take=canvas.preview(values),root=take.master.input;
      const voice=root.inputs.find(bus=>bus.explicitId===control.solo[0].id);
      assert.equal(voice.inputs.length,1);
      const single=project({tempo:take.tempo,executionContext:context,
        arrangement:arrange(section('note',{length:bars(1),layers:voice.inputs})),
        master:master({input:bus({id:'audition',input:voice,gain:root.gainDb})})});
      const result=await render(single,'master',options);
      assert.equal(result.measurements.clipping.samples,0);
      files.push(await encode(result.path,'volume=-2dB,atrim=end_sample='+(drums?36000:144000)));
    }
    return files;
  }

  // Measure the same trimmed preview that feeds the knobs, without fetching
  // audio in the browser until the first interaction.
  function passageSignal(src,{start,end},plots){
    const first=Math.round(start*48000), stop=Math.round(end*48000);
    const data=execFileSync('ffmpeg',['-v','error','-i',files.get(src),
      '-af',`atrim=start_sample=${first}:end_sample=${stop}`,'-f','f32le','pipe:1'],
      {maxBuffer:8*(stop-first)+65536});
    assert.equal(data.length,8*(stop-first));
    const {min,max,spectrum,rms}=projectSignal(new Float32Array(data.buffer,data.byteOffset,data.length/4),48000);
    const compact=values=>values.map(value=>Number(value.toFixed(6)));
    return {min:compact(min),max:compact(max),...(plots.includes('Spectrum')?{spectrum:compact(spectrum)}:{rms:compact(rms)})};
  }

  async function renderParts(score,parts,frames,only,{chain=[],trim=-2}={}){
    // Tap the real top-level routes. Keep sends with their source and group
    // the direct bass pattern in its own bus. Never change the master export.
    const root=score.master.input;
    const inputs=new Map(root.inputs.map(source=>[source.explicitId??'bass',source]));
    assert.deepEqual(parts.flatMap(([, ...keys])=>keys).sort(),[...inputs.keys()].sort());
    assert(!root.chain.length && root.panPosition.value===0);
    const groups=parts.map(([, ...keys],i)=>bus({
      id:'listen-'+i,input:keys.map(key=>inputs.get(key)),gain:root.gainDb,chain,
    }));
    const listening=project({tempo:score.tempo,meterMap:score.meterMap,arrangement:score.arrangement,
      master:master({input:bus({id:'audition',input:groups})}), executionContext:context});
    const lanes=[];
    for(const [i,group] of groups.entries()){
      if(only!==null && i!==only)continue;
      const part=await render(listening,group,options);
      assert.equal(part.measurements.clipping.samples,0);
      const peaks=waveform(await readFile(part.path),frames,360);
      // The stems bypass the final limiter. Leave the same headroom on all
      // previews so hiding one part cannot turn cancellation into clipping.
      const src=await encode(part.path,'volume='+trim+'dB,apad=whole_len='+frames+',atrim=end_sample='+frames);
      lanes[i]={label:parts[i][0],src,peaks};
    }
    return lanes;
  }

  await mkdir(projectRoot,{recursive:true});
  const tracks=[await arrangeSurge()];
  for(const row of alternate?[...collections.slice(0,-1),...alternatives]:collections)tracks.push(await arrangeTrack(row));
  return {tracks,files};
}
