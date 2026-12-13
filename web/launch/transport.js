// All sources in a mix share a context and start time.
export const clock = t => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');

export function transport(button, { display, status }) {
  let context, duration=0, position=0, region, sources=[], start, frame;
  let revision=0, loading=false, requests=new Map(), abort=new AbortController();
  let levels=[], urls=[], needed=[];

  function now(at=context?.currentTime) {
    if (!sources.length) return position;
    const t=position+Math.max(0,at-start);
    if(region && t>=region.end)return region.start+(t-region.start)%(region.end-region.start);
    return Math.min(t,duration);
  }
  function stop() {
    revision++;
    position=now();
    for(const node of sources) {
      node.source.stop();
      node.source.disconnect();
      node.gain.disconnect();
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
  const decode=indices=>Promise.all(indices.map(async index=>({index,buffer:await fetchAudio(urls[index])})));
  function attach(buffers, at, offset, fade=false) {
    buffers.forEach(({index,buffer})=>{
      const source=context.createBufferSource(), gain=context.createGain();
      source.buffer=buffer;
      source.connect(gain).connect(context.destination);
      gain.gain.value=fade?0:levels[index];
      if(region) {
        source.loop=true;
        source.loopStart=region.start;
        source.loopEnd=region.end;
      }
      sources.push({source,gain,index});
      source.start(at,offset);
    });
  }
  async function play() {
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
    now, stop, seek,
    load(name,seconds,files,values) {
      stop();
      abort.abort();
      abort=new AbortController();
      requests=new Map();
      duration=seconds;
      urls=files;
      levels=values;
      needed=[values.findIndex(Boolean)];
      region=null;
      position=0;
      button.dataset.song=name;
      button.setAttribute('aria-label','Play '+name);
      display(0);
    },
    async mix(values,inputs=urls.map((_,i)=>i),focus=null) {
      levels=values;
      needed=inputs;
      if(focus && (focus!==region || !sources.length)){
        const t=now();
        return seek(t>=focus.start && t<focus.end?t:focus.start,focus,true);
      }
      if(!sources.length)return;
      const token=++revision;
      const missing=inputs.filter(index=>!sources.some(node=>node.index===index));
      try{
        let at=context.currentTime;
        if(missing.length){
          status('Loading…');
          const buffers=await decode(missing);
          if(token!==revision)return;
          at=Math.max(start,context.currentTime+.02);
          attach(buffers,at,now(at),true);
        }
        // Aligned sources keep running. Change the audible take with a short crossfade.
        for(const {gain,index} of sources){
          gain.gain.cancelScheduledValues(at);
          gain.gain.setTargetAtTime(levels[index],at,.006);
        }
        status('');
      }catch{
        if(token===revision){stop();status('Could not load audio. Press play to retry.');}
      }
    },
  };
}
