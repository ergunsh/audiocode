import { playGrid } from './grid.js';
import { shape } from './sound.js';

// All sources in a mix share a context and start time.
export const clock = t => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');

export function transport(button, { display, status, beforePlay }) {
  let context, duration=0, position=0, region, sources=[], start, frame;
  let revision=0, loading=false, requests=new Map(), abort=new AbortController();
  let levels=[], urls=[], needed=[], featured, song, sound;

  let tap;
  function now(at=context?.currentTime) {
    if (!sources.length) return position;
    const t=position+Math.max(0,at-start);
    if(region && t>=region.end)return region.start+(t-region.start)%(region.end-region.start);
    return Math.min(t,duration);
  }
  function stop() {
    revision++;
    tap?.stop();
    tap=null;
    position=now();
    for(const node of sources) {
      node.source.stop();
      node.source.disconnect();
      node.gain.disconnect();
      node.effects?.disconnect();
    }
    sources=[];
    loading=false;
    cancelAnimationFrame(frame);
    button.classList.remove('playing');
    button.setAttribute('aria-label','Play '+button.dataset.song);
    status('');
    display(position);
  }
  function tick() {
    const t=now();
    if(t>=duration){stop();position=0;display(0);return}
    display(t);
    frame=requestAnimationFrame(tick);
  }
  function fetchAudio(url) {
    if(!requests.has(url)) {
      const job=fetch(url,{signal:abort.signal}).then(response=>{
        if(!response.ok)throw Error('Missing audio');
        return response.arrayBuffer();
      }).then(data=>context.decodeAudioData(data));
      const cache=requests;
      cache.set(url,job);
      job.catch(()=>cache.delete(url));
    }
    return requests.get(url);
  }
  // Only edits get a new source. A note edit leaves every backing stem alone.
  const decode=indices=>Promise.all(indices.map(async index=>{
    if(index===urls.length){
      const grid=sound;
      return {index,grid,buffer:await playGrid(context,song,grid,fetchAudio)};
    }
    return {index,buffer:await fetchAudio(urls[index])};
  }));
  function attach(buffers, at, offset, fade=false) {
    buffers.forEach(({index,buffer,grid})=>{
      const source=context.createBufferSource(), gain=context.createGain();
      source.buffer=buffer;
      source.connect(gain);
      const effects=!song.bank&&featured.has(index)?shape(context,gain,song,sound,at,offset,region):null;
      if(!effects)gain.connect(context.destination);
      gain.gain.value=fade?0:levels[index];
      if(region) {
        source.loop=true;
        source.loopStart=region.start;
        source.loopEnd=region.end;
      }
      sources.push({source,gain,index,effects,grid});
      source.start(at,offset);
    });
  }
  async function play() {
    beforePlay?.();
    const token=++revision;
    loading=true;
    button.setAttribute('aria-label','Pause '+button.dataset.song);
    button.classList.add('playing');
    status('Loading…');
    try{
      context??=new AudioContext({sampleRate:48000});
      await context.resume();
      if(token!==revision)return;
      const inputs=needed, buffers=await decode(inputs);
      if(token!==revision)return;
      if(inputs!==needed)return play();
      if(position>=duration)position=0;
      if(region && (position<region.start || position>=region.end))position=region.start;
      start=context.currentTime+.025;
      attach(buffers,start,position);
      status('');
      loading=false;
      frame=requestAnimationFrame(tick);
    }catch{
      if(token===revision){ stop();status('Playback failed. Try again.'); }
    }
  }
  function seek(t,loop=region,resume=loading||sources.length) {
    stop();
    position=Math.min(duration,Math.max(0,t));
    region=loop;
    display(position);
    if(resume)void play();
  }
  button.onclick=()=>sources.length||loading?stop():play();
  window.addEventListener('pagehide',stop);
  return {
    now, stop, seek, fetchAudio,
    async tapNote(value){
      const token=revision;
      tap?.stop();
      tap=null;
      if(!value)return;
      try{
        const buffer=await fetchAudio(song.bank[value-1]);
        if(token!==revision)return;
        const gain=context.createGain();
        gain.gain.value=.5;
        tap=context.createBufferSource();
        tap.buffer=buffer;
        tap.connect(gain).connect(context.destination);
        tap.start();
      }catch{ /* The transport reports errors loading the same note bank. */ }
    },
    load(track,files,parts) {
      stop();
      abort.abort();
      abort=new AbortController();
      requests=new Map();
      duration=track.duration;
      song=track;
      featured=new Set(parts);
      urls=files;
      needed=[];
      region=null;
      position=0;
      button.dataset.song=track.title;
      button.setAttribute('aria-label','Play '+track.title);
      display(0);
    },
    async mix(values,inputs,settings,focus=null) {
      levels=values;
      sound=settings;
      if(inputs.length!==needed.length || inputs.some((n,i)=>n!==needed[i]) || inputs.includes(urls.length))needed=inputs;
      if(focus && (focus!==region || (!sources.length && !loading))){
        const t=now();
        return seek(t>=focus.start && t<focus.end?t:focus.start,focus,true);
      }
      if(!sources.length)return;
      const token=++revision;
      const missing=inputs.filter(index=>!sources.some(node=>node.index===index && (!node.grid||node.grid===settings)));
      try{
        let at=Math.max(start,context.currentTime);
        if(missing.length){
          status('Loading…');
          const buffers=await decode(missing);
          if(token!==revision)return;
          at=Math.max(start,context.currentTime+.02);
          attach(buffers,at,now(at),true);
        }
        // Aligned sources keep running. Change the audible take with a short crossfade.
        sources=sources.filter(({gain,source,grid})=>{
          if(!grid||grid===settings)return true;
          gain.gain.cancelScheduledValues(at);
          gain.gain.setTargetAtTime(0,at,.003);
          source.stop(at+.02);
          return false;
        });
        for(const {gain,index,effects} of sources){
          gain.gain.cancelScheduledValues(at);
          gain.gain.setTargetAtTime(levels[index],at,.006);
          effects?.update(sound,at,levels[index]>0,now(at));
        }
        status('');
      }catch{
        if(token===revision){stop();status('Could not load audio. Press play to retry.');}
      }
    },
  };
}
