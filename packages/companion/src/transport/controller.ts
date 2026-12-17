import {startMixController} from '../state/mix-controller';
import {validateMixReply,validateAdjustments} from '../data/mix';
import { startArrangementLoader } from "../data/arrangement";
import { startNoteLoader } from '../data/notes';
import { validateState, validateWorkspace } from '../data/contract';
import type { Domains } from '../state/domains';
import { store } from '../state/store';
import { createTransport, type Transport, type TransportSnapshot } from './scheduler.js';
export type CompanionSession=Transport & {selectProject(id:string):Promise<void>;retryMetadata():void};
const empty:TransportSnapshot={status:{kind:'busy',label:'Opening workspace',detail:''},playing:false,position:0,duration:0,revision:null,requestedRevision:null,projectPath:'',buildStatus:'building',mode:'interactive',requestedMode:'interactive',loop:null,ready:false,sampleRate:48000,clientId:'',transportEpoch:0,takeId:null};
export function startSession(domains: Domains):CompanionSession {
  let listener:string=crypto.randomUUID();
  try {listener=sessionStorage.getItem('audiocode.listener')??listener;sessionStorage.setItem('audiocode.listener',listener);}catch{}
  const owner=crypto.randomUUID();
  const channel=typeof window.BroadcastChannel==='function'?new BroadcastChannel('audiocode-listener-claims'):null;
  let collision=false;
  if(channel)channel.onmessage=event=>{
    const message=event.data;
    if(message?.listener!==listener||message.owner===owner)return;
    if(message.type==='probe')channel.postMessage({type:'taken',listener,owner,to:message.owner});
    if(message.type==='taken'&&message.to===owner)collision=true;
  };
  const claimIdentity=async()=>{
    if(channel){channel.postMessage({type:'probe',listener,owner});await new Promise(resolve=>setTimeout(resolve,80));}
    if(collision){listener=crypto.randomUUID();try{sessionStorage.setItem('audiocode.listener',listener);}catch{}}
  };
  let active:Transport|null=null,unsubscribe:(()=>void)|undefined,mount:string|null=null,closed=false,polling=false,legacy=false,intent=0,selecting=false;
  let automaticChoice:string|null=null;
  let mix:ReturnType<typeof startMixController>|undefined;
  let metadata:ReturnType<typeof startArrangementLoader>|undefined;
  let notes:ReturnType<typeof startNoteLoader>|undefined;
  const state=store(empty);
  async function json(path:string,body?:unknown) {
    const response=await fetch(path,{credentials:'same-origin',...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
    const result=await response.json();if(!response.ok)throw Object.assign(Error(result.error?.message??`HTTP ${response.status}`),{code:result.error?.code});return result;
  }
  async function stop() {
    notes?.destroy();notes=undefined;
    mix?.destroy();mix=undefined;
    metadata?.destroy();metadata=undefined;
    const previous=active;active=null;mount=null;unsubscribe?.();unsubscribe=undefined;
    domains.authored.set(null);previous?.pause();await previous?.destroy();
  }
  function attach(basePath:string) {
    mount=basePath;
    const transport=createTransport({
      initialMode:'interactive',
      listeningPolicyForProject:path=>domains.preferences.getSnapshot().listeningPolicies?.[path]??'responsive',
      // Stop extending the old native cursor as soon as the gesture starts,
      // including while a continuous fader change is still being coalesced.
      mixPending:()=>domains.mixView.getSnapshot().status==='pending',
      basePath,validateMix:validateMixReply,
      validateState(value){const next=validateState(value);if(active===transport)domains.acceptAuthored(next);return next;},
    });
    active=transport;metadata=startArrangementLoader(domains,basePath);unsubscribe=transport.subscribe(()=>state.set(transport.getSnapshot()));state.set(transport.getSnapshot());
    notes=startNoteLoader(domains,basePath);
    mix=startMixController(domains,transport,{session:domains.workspace.getSnapshot()?.session??owner,listener});
  }
  function failure(error:unknown) {state.set({...empty,status:{kind:'error',label:'Project unavailable',detail:error instanceof Error?error.message:String(error)}});}
  async function refresh() {
    if(closed||polling||legacy||selecting)return;polling=true;
    const started=intent;
    try{
      const next=validateWorkspace((await json(`/api/workspace?listener=${listener}`)).workspace);
      if(closed||started!==intent)return;
      domains.acceptWorkspace(next);intent=Math.max(intent,next.generation);
      const only=next.entries.length===1?next.entries[0]:undefined;
      const choice=only?`${next.session}:${only.id}`:null;
      if(only&&!next.songId&&!next.selected&&next.status==='empty'&&!next.catalogError&&choice!==automaticChoice){
        automaticChoice=choice;await selectProject(only.id);return;
      }
      if(next.status==='ready'&&next.basePath){if(mount!==next.basePath){await stop();if(!closed&&started===intent)attach(next.basePath);}}
      else {if(active)await stop();if(closed||started!==intent)return;state.set({...empty,status:{kind:next.status==='error'?'error':next.status==='building'?'busy':'ready',label:next.status==='building'?'Opening project':next.status==='error'?'Project unavailable':'Choose a project',detail:next.error?.message??next.catalogError?.message??`${next.entries.length} project candidates`}});}
    }catch(error){if(!closed&&started===intent)failure(error);}finally{polling=false;}
  }
  async function selectProject(id:string) {
    let selected=++intent;selecting=true;
    await stop();if(closed||selected!==intent)return;state.set({...empty,status:{kind:'busy',label:'Opening project',detail:''}});
    try{
      for(let attempt=0;;attempt++){
        try{await json('/api/workspace/select',{listener,owner,project:id,intent:selected});break;}
        catch(error){
          if(attempt!==0||!(error instanceof Error)||!('code' in error)||error.code!=='STALE_INTENT'||closed||selected!==intent)throw error;
          // Catalog invalidation can advance the server before the next poll.
          // Rebase only this still-current user choice, never a superseded click.
          const next=validateWorkspace((await json(`/api/workspace?listener=${listener}`)).workspace);
          if(closed||selected!==intent)return;
          domains.acceptWorkspace(next);selected=intent=Math.max(intent,next.generation)+1;
        }
      }
      if(selected===intent){selecting=false;await refresh();}
    }catch(error){if(selected===intent){selecting=false;failure(error);}}
  }
  const ready=(async()=>{
    await claimIdentity();
    const capability=new URLSearchParams(location.hash.slice(1)).get('bootstrap');
    let attachedSelection:string|null|undefined;
    if(capability){const bootstrap=await json('/api/bootstrap',{capability});attachedSelection=bootstrap.selected;history.replaceState(null,'',`${location.pathname}${location.search}`);}
    const response=await fetch(`/api/workspace?listener=${listener}`,{credentials:'same-origin'});
    if(response.status===404){legacy=true;if(!closed){domains.setPreferences({sidebarOpen:false});attach('');}return;}
    if(!response.ok)throw Error('Workspace authentication failed');
    const next=validateWorkspace((await json('/api/workspace/claim',{listener,owner,...(attachedSelection===undefined?{}:{initialSelection:attachedSelection})})).workspace);if(closed)return;domains.acceptWorkspace(next);intent=Math.max(intent,next.generation);
    const selected=attachedSelection===undefined?next.selected:attachedSelection;
    if(selected&&next.status==='empty')await selectProject(selected);else await refresh();
  })().catch(failure);
  let idleTicks=0;
  const timer=setInterval(()=>{
    // A selected build gets prompt readiness feedback; settled workspaces retain
    // the existing twice-per-second catalog poll. Audio remains independently scheduled.
    if(domains.workspace.getSnapshot()?.status==='building'||++idleTicks>=20){idleTicks=0;void refresh();}
  },25);
  return {ready,getSnapshot:state.getSnapshot,subscribe:state.subscribe,currentTime:()=>active?.currentTime()??0,
    channelLevels:()=>active?.channelLevels?.()??null,
    listenRendered:async()=>{await active?.listenRendered?.();},
    retryLive:async()=>{await active?.retryLive?.();},
    peaks:end=>active?.peaks?.(end)??new Float32Array(),
    play:async()=>{await active?.play();},pause:()=>active?.pause(),seek:async position=>{await active?.seek(position);},replay:async()=>{await active?.replay();},
    setMix:(target,patch)=>mix?.update(target,patch),setSolos:targets=>mix?.setSolos(targets),
    resetMix:()=>mix?.reset(),refreshMix:()=>mix?.refresh(),
    readMix:()=>{if(!active?.readMix)return Promise.reject(Error('No active project'));return active.readMix();},
    applyMix:(generation,adjustments)=>{if(!active?.applyMix)return Promise.reject(Error('No active project'));return active.applyMix(generation,validateAdjustments(adjustments));},
    selectListeningPolicy:policy=>{
      if(!active?.selectListeningPolicy?.(policy))return false;
      const path=active.getSnapshot().projectPath;
      domains.setPreferences({listeningPolicies:{...domains.preferences.getSnapshot().listeningPolicies,[path]:policy}});
      return true;
    },
    retryMetadata:()=>{metadata?.refresh();notes?.refresh();},selectMode:mode=>active?.selectMode(mode),
    setLoop:(range,options)=>active?.setLoop(range,options),selectProject,
    rebuild:async()=>{if(active)await active.rebuild();else{const workspace=domains.workspace.getSnapshot();const selected=workspace?.songId??workspace?.selected;if(selected)await selectProject(selected);}},
    destroy:async()=>{if(closed)return;closed=true;channel?.close();clearInterval(timer);const release=legacy?Promise.resolve():fetch('/api/workspace/release',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({listener,owner})}).catch(()=>{});await Promise.allSettled([stop(),release]);},
  };
}
