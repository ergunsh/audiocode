import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  const master=await evaluate("document.querySelector('#master-wav').getAttribute('href')");
  const wav=await readFile(resolve(outDir,master));
  assert.equal(createHash('sha256').update(wav).digest('hex'),'88ddfc9fb209462950c2bf46abbd9882a43631162e6b22a456c5d9cb4b736695');

  // Listen to the sum delivered to each hardware destination. The tap runs in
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
  await browser('click','#full-play');
  await wait("starts.length===1 && peak(0)>.005");
  assert(await evaluate("!starts[0].loop && starts[0].audio.length===2003478"));
  await browser('click','#play');
  await wait("starts.length===9 && peak(0)<.00001 && peak(1)>.01");
  assert(await evaluate(`starts.slice(1).every(s=>s.loop && s.at===starts[1].at &&
    s.node.loopStart===0 && Math.abs(s.node.loopEnd*48000-667826)<1 && s.audio.length===667826)`));
  assert(await evaluate("starts[8].gain.value===1 && starts[5].gain.value===0 && starts[7].gain.value===0"));
  // Bound both polarities for any mute, solo, knob combination and crossfade.
  const ceiling=await evaluate(`(() => {
    let high=0;
    for(const pattern of [5,7,8])for(let c=0;c<2;c++){
      const parts=[1,2,3,4,pattern,6].map(i=>starts[i].audio.getChannelData(c));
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
    const active=[5,7,8][i];
    await wait("starts["+active+"].gain.value>.999 && starts.slice(1).filter(s=>s.gain.value>.001).length===1 && peak(1)>.001");
    downloads.add(await evaluate("document.querySelector('#download').href"));
    readings[name]=await evaluate('peak(1)');
  }
  assert.equal(downloads.size,3);
  assert(await evaluate("new Set([5,7,8].map(i=>starts[i].audio)).size===3"));
  await browser('click','.listen-solo');
  for(const [[name,value],index] of initial.map((pair,i)=>[pair,[6,2,8,4][i]])){
    await browser('click','[aria-label="Solo '+name+'"]');
    await browser('focus','#editor [aria-label="'+name+'"]');
    await browser('press','Home');
    await wait("starts["+index+"].gain.value<.00001 && peak(1)<.00001");
    await browser('press','End');
    const gain=10**((6-value)/20);
    await wait("Math.abs(starts["+index+"].gain.value-"+gain+")<.001 && peak(1)>.002");
    readings[name]=await evaluate('peak(1)');
    await browser('click','#reset');
  }
  assert.equal(await evaluate('starts.length'),9,'changes must preserve the eight-bar clock');
  console.log('Surge browser peaks',readings,'mix bound',ceiling);
  await browser('click','.save');
  await browser('click','#full-play');
  await wait("starts.length===10 && peak(1)<.00001 && peak(9)>.005");
  await browser('click','.songs button:nth-child(2)');
  await wait("document.querySelector('.recording').hidden && peak(9)<.00001");
  await browser('click','.songs button:first-child');
  assert.deepEqual(await evaluate(knobs),initial.map(([name])=>[name,6]));
  await browser('click','#reset-sound');
  assert.deepEqual(await evaluate(knobs),initial);
}
