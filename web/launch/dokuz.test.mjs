import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function checkPicker(alternate,{browser,evaluate,wait}){
  const names=['Surge','Side Street','Dokuz Adım','Night Ferry',...alternate?['Felt Room','Cut Through']:['Neap Tide']];
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.songs b')].map(b=>b.textContent)"),names);
  const selected="document.querySelector('.songs [aria-pressed=true]').dataset.song";
  for(const width of [1440,390,320]){
    await browser('set','viewport',String(width),'850');
    assert(await evaluate(`(() => {
      const bounds=selector=>document.querySelector(selector).getBoundingClientRect();
      const player=bounds('.track-picker + .deck');
      return bounds('.track-picker').bottom<=player.top && player.bottom<=bounds('.deck + .audition #request').top;
    })()`),'player between picker and prompt at '+width);
    assert(await evaluate(`(() => {
      const rail=document.querySelector('.songs'),buttons=[...rail.children];
      return rail.scrollWidth>rail.clientWidth && document.body.scrollWidth<=innerWidth &&
        buttons.every(b=>b.offsetTop===buttons[0].offsetTop && b.scrollWidth<=b.clientWidth+1);
    })()`),'single-row track picker at '+width);
    await browser('click','[aria-label="Scroll tracks right"]');
    await wait("!document.querySelector('[aria-label=\"Scroll tracks left\"]').disabled");
    assert.equal(await evaluate(selected),'Surge','browsing should not interrupt the song');
    await browser('click','[aria-label="Scroll tracks left"]');
    await wait("document.querySelector('.songs').scrollLeft<1");
  }
  await browser('focus','.songs button:first-child');
  await browser('press','ArrowRight');
  assert.equal(await evaluate(selected),'Side Street');
  assert.equal(await evaluate('location.search+location.hash'),'?track=side-street#listen');
  await browser('press','End');
  assert.equal(await evaluate(selected),names.at(-1));
  await wait("document.querySelector('[aria-label=\"Scroll tracks right\"]').disabled");
  await browser('press','Home');
  await wait("document.querySelector('.songs').scrollLeft<1");
  assert.equal(await evaluate(selected),'Surge');
}

export async function checkTrackLinks({browser,evaluate,wait}){
  const active="document.querySelector('.songs [aria-pressed=true]')?.dataset.song";
  const url='location.search+location.hash';
  assert.equal(await evaluate(url),'?local=1');
  await browser('click','.songs button[data-song="Side Street"]');
  assert.equal(await evaluate(url),'?local=1&track=side-street#listen');
  await browser('click','.songs button[data-song="Dokuz Adım"]');
  await browser('click','.songs button[data-song="Dokuz Adım"]');
  assert.equal(await evaluate(url),'?local=1&track=dokuz-adim#listen');
  await browser('back');
  await wait(active+"==='Side Street'");
  assert.equal(await evaluate(url),'?local=1&track=side-street#listen');
  await browser('forward');
  await wait(active+"==='Dokuz Adım'");
  await browser('reload');
  await wait(active+"==='Dokuz Adım'");
  assert.equal(await evaluate("document.querySelector('#play').ariaLabel"),'Play Dokuz Adım loop');
}

export async function checkDance(outDir,{browser,evaluate,wait}){
  await browser('click','.songs button[data-song="Dokuz Adım"]');
  await browser('set','viewport','390','850');
  await wait(`(() => {
    const rail=document.querySelector('.songs').getBoundingClientRect();
    const active=document.querySelector('.songs [aria-pressed=true]').getBoundingClientRect();
    return active.left>=rail.left && active.right<=rail.right;
  })()`);
  await browser('set','viewport','1440','850');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.choices button')].map(b=>b.textContent)"),
    ['Clarinet','Trumpet','Trade lines']);
  // Measure both sides of the actual stereo output with the lead soloed.
  await evaluate(`(() => {
    starts.length=0;
    const connect=StereoPannerNode.prototype.connect;
    const meters=[];
    StereoPannerNode.prototype.connect=function(destination){
      if(this.context instanceof AudioContext && destination===this.context.destination){
        const splitter=this.context.createChannelSplitter(2);
        connect.call(this,splitter);
        for(let side=0;side<2;side++){
          meters[side]??=new AnalyserNode(this.context,{fftSize:8192});
          splitter.connect(meters[side],side);
        }
      }
      return connect.apply(this,arguments);
    };
    window.sidePeak=side=>{
      const block=new Float32Array(8192);
      meters[side].getFloatTimeDomainData(block);
      return Math.max(...block,-Math.min(...block));
    };
  })()`);
  await browser('click','.listen-solo');
  await wait("starts.length===7 && sidePeak(0)>.005 && sidePeak(1)>.005");
  assert(await evaluate("starts.every(s=>s.at===starts[0].at && s.loop && s.node.loopStart===0 && s.node.loopEnd===14.4 && s.audio.length===691200)"));
  const wavs=new Set();
  for(let i=0;i<3;i++){
    await browser('click','.choices button:nth-child('+(i+1)+')');
    await wait("starts["+(i+4)+"].gain.value>.999 && starts.filter(s=>s.gain.value>.001).length===1 && sidePeak(0)>.005");
    const filename=await evaluate("document.querySelector('#download').getAttribute('href')");
    wavs.add(filename);
    assert.equal((await readFile(resolve(outDir,filename))).length,44+691200*6);
  }
  assert.equal(wavs.size,3);
  const peak=()=>evaluate("parseFloat(document.querySelector('.visual-scale span:nth-child(2)').textContent)");
  const close=await peak();
  await browser('focus','.pad .grab');
  await browser('press','ArrowUp');
  await wait("document.querySelector('.visual[aria-busy=false]') && document.querySelector('.grab').ariaValueText.includes('10 %')");
  assert(await peak()<close);
  for(let i=0;i<10;i++)await browser('press','ArrowRight');
  await wait("sidePeak(1)>.005 && sidePeak(0)<.00001");
  assert.equal(await evaluate('starts.length'),7);
  await browser('click','.save');
  await browser('click','.songs button[data-song="Side Street"]');
  await browser('click','.songs button[data-song="Dokuz Adım"]');
  assert.match(await evaluate("document.querySelector('.grab').ariaValueText"),/100 %.*10 %/);
  assert.equal(await evaluate("document.querySelector('.choices [aria-pressed=true]').textContent"),'Trade lines');
  await browser('click','#reset-sound');
  await browser('click','.code-head button');
  assert.match(await evaluate("document.querySelector('#music').textContent"),/variation: 2, pan: 0, distance: 0/);
  await browser('click','.code-head button');
}
