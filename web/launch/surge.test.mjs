import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function checkSurge(outDir,{browser,evaluate,wait}){
  await browser('click','.songs button:first-child');
  const knobs="[...document.querySelectorAll('#editor [role=slider]')].map(e=>[e.ariaLabel,parseInt(e.ariaValueText)])";
  const initial=[['Grit',-18],['Rumble',1],['Pulse',-3],['Hats',0]];
  assert.deepEqual(await evaluate(knobs),initial);
  assert.equal(await evaluate("document.querySelector('.choices [aria-pressed=true]').textContent"),'Surge');
  assert.equal(await evaluate("document.querySelectorAll('.channels>div').length"),6);
  assert.equal(await evaluate("document.querySelector('video')"),null);
  assert.equal(await evaluate("document.querySelectorAll('.demo .deck').length"),1);
  assert.equal(await evaluate("document.querySelector('#download').textContent.trim()"),'Loop WAV');

  // Listen to the sum delivered to the hardware destination. The tap runs in
  // parallel with the real output so the test cannot make a silent mix audible.
  await evaluate(`(() => {
    window.starts.length=0;
    const connect=GainNode.prototype.connect;
    const meters=new Map();
    GainNode.prototype.connect=function(destination){
      if(destination===this.context.destination){
        if(!meters.has(this.context))meters.set(this.context,new AnalyserNode(this.context,{fftSize:8192}));
        connect.call(this,meters.get(this.context));
      }
      return connect.apply(this,arguments);
    };
    window.peak=index=>{
      const block=new Float32Array(8192);
      meters.get(starts[index].node.context).getFloatTimeDomainData(block);
      return Math.max(...block,-Math.min(...block));
    };
  })()`);
  await browser('click','#play');
  await wait("starts.length===8 && peak(0)>.01");
  assert(await evaluate(`starts.every(s=>s.loop && s.at===starts[0].at &&
    s.node.loopStart===0 && Math.abs(s.node.loopEnd*48000-667826)<1 && s.audio.length===667826)`));
  assert(await evaluate("starts[7].gain.value===1 && starts[4].gain.value===0 && starts[6].gain.value===0"));
  // Bound both polarities for any mute, solo, knob combination and crossfade.
  const ceiling=await evaluate(`(() => {
    let high=0;
    for(const pattern of [4,6,7])for(let c=0;c<2;c++){
      const parts=[0,1,2,3,pattern,5].map(i=>starts[i].audio.getChannelData(c));
      const gains=[0,5,0,6,9,24].map(db=>10**(db/20));
      for(let f=0;f<parts[0].length;f++){
        let pos=0,neg=0;
        for(let i=0;i<parts.length;i++){
          const x=parts[i][f]*gains[i];
          if(x>0)pos+=x;else neg-=x;
        }
        high=Math.max(high,pos,neg);
      }
    }
    return high;
  })()`);
  assert(ceiling<.96,'Surge mix peak '+ceiling);
  await browser('click','.listen-solo');
  const downloads=new Set(), readings={};
  for(const [i,name] of ['Tunnel','Steel','Surge'].entries()){
    await browser('click','.choices button:nth-child('+(i+1)+')');
    const active=[4,6,7][i];
    await wait("starts["+active+"].gain.value>.999 && starts.filter(s=>s.gain.value>.001).length===1 && peak(0)>.001");
    const filename=await evaluate("document.querySelector('#download').getAttribute('href')");
    const wav=await readFile(resolve(outDir,filename));
    assert.equal((wav.length-44)/6,667826,'only the eight-bar loop is offered');
    downloads.add(filename);
    readings[name]=await evaluate('peak(0)');
  }
  assert.equal(downloads.size,3);
  assert(await evaluate("new Set([4,6,7].map(i=>starts[i].audio)).size===3"));
  await browser('click','.listen-solo');
  for(const [[name,value],index] of initial.map((pair,i)=>[pair,[5,1,7,3][i]])){
    await browser('click','[aria-label="Solo '+name+'"]');
    await browser('focus','#editor [aria-label="'+name+'"]');
    await browser('press','Home');
    await wait("starts["+index+"].gain.value<.00001 && peak(0)<.00001");
    await browser('press','End');
    const gain=10**((6-value)/20);
    await wait("Math.abs(starts["+index+"].gain.value-"+gain+")<.001 && peak(0)>.002");
    readings[name]=await evaluate('peak(0)');
    await browser('click','#reset');
  }
  assert.equal(await evaluate('starts.length'),8,'changes must preserve the eight-bar clock');
  console.log('Surge browser peaks',readings,'mix bound',ceiling);
  await browser('click','.save');
  await browser('click','.songs button:nth-child(2)');
  await wait("peak(0)<.00001");
  await browser('click','.songs button:first-child');
  assert.deepEqual(await evaluate(knobs),initial.map(([name])=>[name,6]));
  await browser('dblclick','#editor [aria-label="Grit"]');
  assert.deepEqual(await evaluate(knobs),initial.map(([name,value])=>[name,name==='Grit'?value:6]));
  await browser('click','#reset-sound');
  assert.deepEqual(await evaluate(knobs),initial);
}
