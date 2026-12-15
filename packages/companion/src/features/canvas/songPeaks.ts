import {useEffect,useState,useSyncExternalStore} from 'react';
import {noteEnd,type NoteView} from '@/data/notes';
import type {Transport} from '@/transport/scheduler.js';

// One common scale for the entire timeline. Only store the display bins.
export function noteActivity(views:readonly NoteView[],end:number) {
  const bins = new Float32Array(200);
  for (const view of views) for (const note of view.notes) {
    const start = Math.floor(note.onsetFrame * bins.length/(end * view.sampleRate));
    const length = Math.max(1,Math.min(12,Math.ceil((noteEnd(note)-note.onsetFrame)*bins.length/(end*view.sampleRate))));
    for (let i=0;i<length && start+i<bins.length;i++) {
      bins[start+i] = bins[start+i]! + note.velocity * (1-i/length);
    }
  }
  return bins;
}

const empty = new Float32Array(200);
export function useAudioPeaks(transport:Transport,end:number,enabled:boolean) {
  const playing=useSyncExternalStore(transport.subscribe,()=>transport.getSnapshot().playing);
  const position=useSyncExternalStore(transport.subscribe,()=>{
    const state=transport.getSnapshot();
    return state.playing ? null : state.position;
  });
  const owner=useSyncExternalStore(transport.subscribe,()=>{
    const {revision,takeId,mode}=transport.getSnapshot();
    return JSON.stringify([revision,takeId,mode,end]);
  });
  // Audio-only fallback. Accumulate peaks as PCM comes and goes from the
  // bounded playback cache. Never mix a moving strip of PCM into note data.
  const [audio,setAudio]=useState({owner,bins:empty as Float32Array});
  useEffect(()=>{
    if(!enabled || !transport.peaks)return;
    const sample=()=>{
      const next=transport.peaks!(end);
      setAudio(previous=>{
        if(previous.owner===owner && previous.bins.length===next.length){
          if(next.every((v,i)=>v<=previous.bins[i]!))return previous;
          for(let i=0;i<next.length;i++)next[i]=Math.max(next[i]!,previous.bins[i]!);
        }
        return {owner,bins:next};
      });
    };
    sample();
    if(playing){
      const timer=setInterval(sample,400);
      return ()=>clearInterval(timer);
    }
  },[transport,owner,end,playing,position,enabled]);
  return audio.owner===owner ? audio.bins : empty;
}
