import {mixKey,validateAdjustments,type MixAdjustment,type MixReply} from '../data/mix';
import type {Domains} from './domains';
import type {Transport} from '../transport/scheduler.js';
export interface MixView {readonly status:'idle'|'loading'|'ready'|'pending'|'suspended'|'error';readonly revision:string|null;readonly desired:readonly MixAdjustment[];readonly accepted:MixReply|null;readonly error:string|null}
export const emptyMix:MixView=Object.freeze({status:'idle',revision:null,desired:[],accepted:null,error:null});
/** One gesture owner per selected page session. React only subscribes. */
export function startMixController(domains:Domains,transport:Transport,identity:{session:string;listener:string}) {
  let closed=false,busy=false,key='',version=0,readNeeded=true,retries=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const view=domains.mixView;
  const schedule=(delay:number)=>{clearTimeout(timer);if(!closed)timer=setTimeout(()=>void pump(),delay);};
  const eligible=()=>{const source=domains.authored.getSnapshot(),playback=transport.getSnapshot();return source&&playback.ready&&!playback.liveLimit&&playback.mode==='interactive'&&playback.requestedMode==='interactive'&&playback.revision===source.revision?source:null;};
  const acknowledge=(reply:MixReply)=>{
    const source=domains.authored.getSnapshot()!;
    domains.acknowledgeListening({session:identity.session,project:source.projectPath,listener:identity.listener,generation:reply.mixState.generation,
      mixHash:reply.mixState.hash,projectHash:reply.projectHash,takeId:reply.takeId,removedMixTargets:reply.removedMixTargets,
      adjustments:Object.fromEntries(reply.mixState.adjustments.map(row=>[mixKey(row),Object.freeze({trimDb:row.trimDb,mute:row.mute,solo:row.solo})]))});
  };
  function sync() {
    if(closed)return;
    const source=eligible(),next=source?JSON.stringify([source.projectPath,source.projectHash,source.revision]):'';
    if(next!==key){key=next;version++;readNeeded=true;retries=0;domains.endSession();view.set({...emptyMix,status:source?'loading':'idle',revision:source?.revision??null});if(source)void pump();}
    if(source&&source.buildStatus!=='ready'){
      const current=view.getSnapshot();if(current.status!=='suspended'){version++;readNeeded=true;view.set({...current,status:'suspended',desired:current.accepted?.mixState.adjustments??[],error:null});}
    }else if(source&&view.getSnapshot().status==='suspended'){view.set({...view.getSnapshot(),status:'loading'});schedule(0);}
  }
  async function pump() {
    if(closed||busy||!key)return;
    const source=eligible();if(!source||source.buildStatus!=='ready')return;
    const capturedKey=key,capturedVersion=version,reading=readNeeded,snapshot=view.getSnapshot();
    if(!reading&&snapshot.status!=='pending')return;
    busy=true;
    try {
      const reply=reading?await transport.readMix!():await transport.applyMix!(snapshot.accepted!.mixState.generation,snapshot.desired);
      if(closed||capturedKey!==key||reply.projectHash!==source.projectHash||reply.revision!==source.revision)return;
      retries=0;readNeeded=false;acknowledge(reply);
      const suspended=domains.authored.getSnapshot()?.buildStatus!=='ready',newer=version!==capturedVersion;
      readNeeded=suspended;
      view.set({status:suspended?'suspended':newer?'pending':'ready',revision:source.revision,accepted:reply,desired:!suspended&&newer?view.getSnapshot().desired:reply.mixState.adjustments,error:null});
      if(newer&&!suspended)schedule(0);
    } catch(error) {
      if(closed||capturedKey!==key||view.getSnapshot().status==='suspended')return;
      const message=error instanceof Error?error.message:String(error);
      if((error instanceof Error&&'code' in error&&error.code==='STALE_MIX'||/Transport change is still pending|Interactive mix requires the current ready project/.test(message))&&retries++<20){schedule(100);return;}
      view.set({...view.getSnapshot(),status:'error',error:message});
    } finally {busy=false;if(!closed&&capturedKey!==key&&key)schedule(0);}
  }
  const unsubscribeSource=domains.authored.subscribe(sync),unsubscribeTransport=transport.subscribe(sync);sync();
  function submit(rows:readonly MixAdjustment[],delay:number){
    const current=view.getSnapshot();
    if(closed||!key||!current.accepted||!['ready','pending'].includes(current.status))return;
    try {const desired=validateAdjustments(rows);version++;view.set({...current,status:'pending',desired,error:null});schedule(delay);}
    catch(error){view.set({...current,status:'error',error:error instanceof Error?error.message:String(error)});}
  }
  return {
    update(target:Pick<MixAdjustment,'kind'|'id'>,patch:Partial<Pick<MixAdjustment,'trimDb'|'mute'|'solo'>>){
      const current=view.getSnapshot();if(closed||!key||!current.accepted||!['ready','pending'].includes(current.status))return;
      const values=new Map(current.desired.map(row=>[mixKey(row),row]));const id=mixKey(target);
      const next={kind:target.kind,id:target.id,trimDb:0,mute:false,solo:false,...values.get(id),...patch};
      if(next.trimDb===0&&!next.mute&&!next.solo)values.delete(id);else values.set(id,next);
      submit([...values.values()],patch.trimDb === undefined ? 0 : 4);
    },
    // Replace the solo set in a single native transition. Preserve unrelated
    // listening trims and mutes, even when switching between groups.
    setSolos(targets:readonly Pick<MixAdjustment,'kind'|'id'>[]){
      const values=new Map<string,MixAdjustment>();
      for(const row of view.getSnapshot().desired){
        if(row.trimDb!==0||row.mute)values.set(mixKey(row),{...row,solo:false});
      }
      for(const {kind,id} of targets){
        const key=mixKey({kind,id});
        values.set(key,{kind,id,trimDb:values.get(key)?.trimDb??0,mute:false,solo:true});
      }
      submit([...values.values()],0);
    },
    reset(){submit([],0);},
    refresh(){if(closed||!key)return;version++;readNeeded=true;retries=0;view.set({...view.getSnapshot(),status:'loading',error:null});schedule(0);},
    destroy(){closed=true;clearTimeout(timer);unsubscribeSource();unsubscribeTransport();domains.endSession();view.set(emptyMix);},
  };
}
