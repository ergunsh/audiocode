import {progressLifetimeMs,type ProgressUpdate,type SongProgress} from '../progress.js';
import {PreparedProjects} from './prepared-projects.js';
import {MixMemoryBank} from './mix-memory.js';
import {randomBytes} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {AttachmentCapabilities} from './attachment.js';
import {lstat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {AudioCodeError} from '../units.js';
import {evaluateProject,warmEvaluator,type EvaluationSession} from './evaluate.js';
import {bodyJson,cookie,sessionCookieName,errorValue,json,openBrowser,serveBrowserAsset,startEmbeddedProject,type EmbeddedProject} from './server.js';
import {discoverWorkspace,resolveWorkspaceEntry,WORKSPACE_LIMITS,type WorkspaceCatalog} from './workspace.js';

type Failure=ReturnType<typeof errorValue>;
interface Listener {
  mixes:MixMemoryBank; id:string; owner:string|null; songId:string|null; selected:string|null; generation:number; mount:string|null;
  status:'empty'|'building'|'ready'|'error'; error:Failure|null;
  errors:Map<string,Failure>; controller:AbortController|null; project:EmbeddedProject|null; touched:number; closing:Promise<void>;
}
export interface WorkspaceServer {
  readonly url:string; readonly browserUrl:string; readonly projectPath:string;
  readonly port:number;readonly pid:number;close():Promise<void>;
}
/** FIFO bounded evaluation shared by startup and watched rebuilds. */
export function evaluationPool() {
  let active=0,highWater=0;
  // Warm Canvas children count against the same two slots as cold loads.
  const idle = new Set<EvaluationSession>();
  let spare: ReturnType<typeof warmEvaluator> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  function discard() {
    clearTimeout(timer);
    spare?.close();
    spare = undefined;
  }
  // After a watched edit during playback use at most one otherwise idle
  // slot to absorb Node and parser startup for the next save. Let the
  // listener finish its handoff before competing for CPU.
  function warmAfterEdit() {
    if (closed || spare) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (active || idle.size >= WORKSPACE_LIMITS.evaluations || process.availableMemory() < 128 * 1024 * 1024) return;
      try { spare = warmEvaluator(); } catch { return; }
      timer = setTimeout(discard, 30_000).unref();
    }, 400).unref();
  }
  const waiting:{start():void;reject(error:Error):void;signal:AbortSignal|undefined;cancel():void}[]=[];
  const cancelled=()=>new AudioCodeError('CANCELLED','workspace evaluation was superseded');
  function pump() {
    while(active<WORKSPACE_LIMITS.evaluations&&waiting.length){const job=waiting.shift()!;job.signal?.removeEventListener('abort',job.cancel);if(job.signal?.aborted){job.reject(cancelled());continue;}active++;highWater=Math.max(highWater,active);job.start();}
  }
  const evaluate:typeof evaluateProject=(path,roots,signal,preview,owner)=>new Promise((resolve,reject)=>{
    if(signal?.aborted){reject(cancelled());return;}
    const job={signal,reject,cancel:()=>{const index=waiting.indexOf(job);if(index>=0){waiting.splice(index,1);reject(cancelled());}},start:()=>{
      if(owner)idle.delete(owner);
      const fresh = owner && !preview ? spare?.take() : undefined;
      if (fresh) { spare = undefined; clearTimeout(timer); }
      if (active + idle.size >= WORKSPACE_LIMITS.evaluations) discard();
      if(active+idle.size>WORKSPACE_LIMITS.evaluations){
        const displaced=idle.values().next().value!;
        idle.delete(displaced);displaced.close();
      }
      const result = owner && fresh ? owner.run(path,roots,signal,undefined,fresh)
        : evaluateProject(path,roots,signal,preview,owner);
      void result.then(value=>{
        if(owner&&value.canvas)idle.add(owner);
        if(!preview && owner?.onPublished && /\.[cm]?ts$/.test(path)) warmAfterEdit();
        resolve(value);
      },reject).finally(()=>{active--;pump();});
    }};
    waiting.push(job);signal?.addEventListener('abort',job.cancel,{once:true});pump();
  });
  return {evaluate,close(){closed=true;discard();},snapshot:()=>({active,queued:waiting.length,highWater})};
}
export async function startWorkspaceServer(options:{path?:string;playbackBudgetBytes?:number;port?:number;open?:boolean;watchRoots?:readonly string[];prepared?:PreparedProjects;localControl?:(request:IncomingMessage,response:ServerResponse,issue:(selected:string|null)=>{url:string;expiresAt:number},publish:(id:string,update:ProgressUpdate)=>SongProgress)=>Promise<void>}={}):Promise<WorkspaceServer> {
  const input=resolve(options.path??process.cwd()),port=options.port??0;
  if(!Number.isInteger(port)||port<0||port>65535)throw new AudioCodeError('INVALID_COMMAND','--port must be an integer from 0 through 65535');
  let catalog=await discoverWorkspace(input),catalogError:Failure|null=null,closed=false,scanning=false;
  const initialSelected=catalog.selected, session=randomBytes(16).toString('hex'),capabilities=new AttachmentCapabilities(catalog.selected),credential=randomBytes(32).toString('base64url');
  let origin='',expectedHost='',admittedRenders=0,admittedMetadata=0;
  const listeners=new Map<string,Listener>(),pool=evaluationPool(),prepared=options.prepared??new PreparedProjects();
  // One short-lived message per catalog entry, independent of audio revisions,
  // playback clients, attachments and listening experiments.
  const activity=new Map<string,{sentAt:number;progress:SongProgress}>();
  function publish(id:string,update:ProgressUpdate):SongProgress {
    if(!catalog.entries.some(entry=>entry.id===id))throw new AudioCodeError('UNKNOWN_PROJECT','progress must name a current song');
    const expiresAt=Date.now()+progressLifetimeMs;
    const progress:SongProgress=update.phase==='ready'?{phase:'ready',expiresAt}:
      {phase:'working',expiresAt,...(update.message?{message:update.message.trim()}:{})};
    activity.set(id,{sentAt:performance.now(),progress});
    return progress;
  }
  function progressFor(id:string|null){
    const value=id?activity.get(id)?.progress:undefined;
    return value&&value.expiresAt>Date.now()?value:undefined;
  }
  const evaluate:typeof evaluateProject=async(path,roots,signal,preview,owner)=>{
    const startedAt=Date.now(),value=await pool.evaluate(path,roots,signal,preview,owner);
    if(!preview&&!closed&&!signal?.aborted)await prepared.remember(value,roots,startedAt);
    return value;
  };
  function listener(id:unknown):Listener {
    if(typeof id!=='string'||!/^[a-zA-Z0-9_-]{16,64}$/.test(id))throw new AudioCodeError('INVALID_DEV_REQUEST','listener must be a 16..64 character opaque ID');
    let value=listeners.get(id);
    if(!value){
      if(listeners.size>=WORKSPACE_LIMITS.listeners){const idle=[...listeners.values()].filter(x=>!x.project&&!x.controller&&!x.mixes.hasExperiments).sort((a,b)=>a.touched-b.touched)[0];if(idle)listeners.delete(idle.id);else throw new AudioCodeError('RESOURCE_LIMIT','workspace supports at most eight active listeners');}
      value={mixes:new MixMemoryBank(),id,owner:null,songId:initialSelected,selected:initialSelected,generation:0,mount:null,status:'empty',error:null,errors:new Map(),controller:null,project:null,touched:Date.now(),closing:Promise.resolve()};listeners.set(id,value);
    }
    value.touched=Date.now();return value;
  }
  async function release(value:Listener):Promise<void>{value.controller?.abort();value.controller=null;const old=value.project;value.project=null;value.mount=null;const prior=value.closing;value.closing=Promise.all([prior,old?.close()]).then(()=>{});await value.closing;}
  function view(value:Listener) {return {protocol:'workspace-v1',session,root:catalog.root,entries:catalog.entries.map(entry=>value.errors.has(entry.id)?{...entry,status:'error',error:value.errors.get(entry.id)}:entry),catalogError,songId:value.songId,selected:value.selected,progress:progressFor(value.selected),generation:value.generation,status:value.status,error:value.error,
    basePath:value.mount?`/api/listeners/${value.id}/${value.mount}`:null,limits:WORKSPACE_LIMITS,evaluations:pool.snapshot(),prepared:prepared.snapshot(),resources:{listeners:listeners.size,projects:[...listeners.values()].filter(x=>x.project).length,...[...listeners.values()].reduce((total,item)=>{const usage=item.project?.snapshot().resourceUsage;return {playbackClients:total.playbackClients+(usage?.playbackClients??0),activeRenders:total.activeRenders+(usage?.activeRenders??0),eventClients:total.eventClients+(usage?.eventClients??0)};},{playbackClients:0,activeRenders:0,eventClients:0})}};}
  async function select(value:Listener,id:string,intent:number):Promise<void> {
    // Accept intent before awaiting old-owner teardown; a newer intent wins.
    const generation=value.generation=intent;value.selected=id;value.status='building';value.error=null;
    await release(value);
    if(closed||generation!==value.generation)return;
    const controller=new AbortController();value.controller=controller;
    try{
      const path=await resolveWorkspaceEntry(catalog,id);
      const roots=options.watchRoots??[],cached=await prepared.get(path,roots);
      if(closed||controller.signal.aborted||generation!==value.generation)return;
      const settings={projectPath:path,watchRoots:roots,open:false,
        ...(options.playbackBudgetBytes===undefined?{}:{playbackBudgetBytes:options.playbackBudgetBytes}),listenerId:value.id,mixMemory:value.mixes.project(id),signal:controller.signal,evaluate,
        onTake:(startedAt:number)=>{
          // A slower listener processing the same save must not erase a later update.
          const current=activity.get(id);
          if(current&&current.sentAt<=startedAt)activity.delete(id);
        }};
      let project=await startEmbeddedProject({...settings,...(cached?{initialPrepared:cached}:{})});
      // Install watchers before the second check, closing the activation gap.
      if(cached&&await prepared.get(path,roots)!==cached){await project.close();project=await startEmbeddedProject(settings);}
      if(closed||controller.signal.aborted||generation!==value.generation){await project.close();return;}
      value.project=project;value.mount=randomBytes(16).toString('hex');value.status='ready';value.error=null;value.errors.delete(id);
    }catch(error){if(!closed&&!controller.signal.aborted&&generation===value.generation){value.status='error';value.error=errorValue(error);value.errors.set(id,value.error);}}
    finally{if(value.controller===controller)value.controller=null;}
  }
  async function scan() {
    if(closed||scanning)return;scanning=true;
    try{
      const next=await discoverWorkspace(catalog.root);
      const entries=[...next.entries];
      // Preserve a recognized entry during syntax damage, without inventing a new candidate.
      for(const old of catalog.entries)if(!entries.some(x=>x.id===old.id)){
        try{if((await lstat(resolve(catalog.root,old.path))).isFile())entries.push({...old,status:'error',error:{code:'INVALID_PROJECT_EXPORT',message:'Previously recognized entry no longer has a project default export'}});}catch{}
      }
      if(entries.length>WORKSPACE_LIMITS.candidates)throw new AudioCodeError('RESOURCE_LIMIT','retained catalog exceeds 512 candidates');
      for(const value of listeners.values())for(const id of value.errors.keys())if(!entries.some(entry=>entry.id===id))value.errors.delete(id);
      const ids=new Set(entries.map(entry=>entry.id));
      for(const value of listeners.values())value.mixes.retainProjects(ids);
      for(const id of activity.keys())if(!ids.has(id)||!progressFor(id))activity.delete(id);
      entries.sort((a,b)=>a.path.localeCompare(b.path));catalog={...next,entries};catalogError=null;
      for(const value of listeners.values())if(value.project&&Date.now()-value.touched>30000&&value.project.snapshot().resourceUsage.eventClients===0){++value.generation;await release(value);value.status='empty';}
      for(const value of listeners.values())if(value.selected&&!entries.some(x=>x.id===value.selected)){
        const generation=++value.generation;value.selected=null;await release(value);
        if(value.generation===generation){value.status='error';value.error={code:'PROJECT_NOT_FOUND',message:'Selected workspace entry was removed'};}
      }
    }catch(error){catalogError=errorValue(error);}finally{scanning=false;}
  }
  const poller=setInterval(()=>void scan(),1000);
  const server=createServer(async(request,response)=>{
    try{
      if(request.headers.host!==expectedHost){json(response,403,{ok:false,error:{code:'INVALID_HOST',message:'request Host does not match this workspace'}});return;}
      const url=new URL(request.url??'/',origin),api=url.pathname.startsWith('/api/');
      if(url.pathname==='/api/local-instance'&&options.localControl){
        if(closed)throw new AudioCodeError('DEV_INSTANCE_NOT_READY','workspace coordinator is closing');
        await options.localControl(request,response,selected=>{
          if(selected!==null&&!catalog.entries.some(entry=>entry.id===selected))throw new AudioCodeError('UNKNOWN_PROJECT','attachment must name a current workspace entry');
          const value=capabilities.issue(selected);return {url:`${origin}/#bootstrap=${value.capability}`,expiresAt:value.expiresAt};
        },publish);return;
      }
      if(api&&request.headers.origin!==origin&&!(request.headers.origin===undefined&&request.headers['sec-fetch-site']==='same-origin')){json(response,403,{ok:false,error:{code:'INVALID_ORIGIN',message:'cross-origin workspace request rejected'}});return;}
      if(request.method==='POST'&&url.pathname==='/api/bootstrap'){
        const body=await bodyJson(request);let selected:string|null;
        try{selected=capabilities.consume(body.capability);}catch(error){json(response,403,{ok:false,error:errorValue(error)});return;}
        json(response,200,{ok:true,selected},{'Set-Cookie':`${sessionCookieName(origin)}=${credential}; HttpOnly; SameSite=Strict; Path=/`});return;
      }
      if(api&&cookie(request,sessionCookieName(origin))!==credential){json(response,401,{ok:false,error:{code:'UNAUTHORIZED',message:'workspace credential required'}});return;}
      if(request.method==='GET'&&url.pathname==='/api/workspace'){
        const value=listener(url.searchParams.get('listener'));json(response,200,{ok:true,workspace:view(value)});return;
      }
      if(request.method==='POST'&&url.pathname==='/api/workspace/claim'){
        const body=await bodyJson(request),value=listener(body.listener);
        if(typeof body.owner!=='string'||!/^[a-zA-Z0-9_-]{16,64}$/.test(body.owner))throw new AudioCodeError('INVALID_DEV_REQUEST','page owner must be an opaque ID');
        if(Object.hasOwn(body,'initialSelection')){
          if(body.initialSelection!==null&&(typeof body.initialSelection!=='string'||!catalog.entries.some(entry=>entry.id===body.initialSelection)))throw new AudioCodeError('UNKNOWN_PROJECT','initial selection must name a catalog entry or null');
          value.songId=value.selected=body.initialSelection as string|null;
        }
        value.owner=body.owner;++value.generation;await release(value);value.status='empty';json(response,200,{ok:true,workspace:view(value)});return;
      }
      if(request.method==='POST'&&url.pathname==='/api/workspace/select'){
        const body=await bodyJson(request),value=listener(body.listener);
        if(value.owner&&body.owner!==value.owner)throw new AudioCodeError('STALE_OWNER','page ownership was replaced');
        if(typeof body.project!=='string'||!catalog.entries.some(row=>row.id===body.project))throw new AudioCodeError('UNKNOWN_PROJECT','selection must name a catalog ID');
        if(!Number.isSafeInteger(body.intent)||Number(body.intent)<=value.generation){json(response,409,{ok:false,error:{code:'STALE_INTENT',message:'selection intent was superseded'}});return;}
        void select(value,body.project,Number(body.intent));json(response,202,{ok:true,workspace:view(value)});return;
      }
      if(request.method==='POST'&&url.pathname==='/api/workspace/release'){
        const body=await bodyJson(request),value=listener(body.listener);if(value.owner&&body.owner!==value.owner){json(response,200,{ok:true,stale:true});return;}++value.generation;await release(value);value.status='empty';json(response,200,{ok:true});return;
      }
      const match=/^\/api\/listeners\/([a-zA-Z0-9_-]{16,64})\/([a-f0-9]{32})(\/api\/(?:state|events|rebuild|release|cancel|candidate|mix|excerpts|canvas\/(?:preview|keep|take|ack)|metadata\/(?:parts|timeline|notes|grid|waveform|scope)|audio\/[a-zA-Z0-9_-]+))$/.exec(url.pathname);
      if(match){
        const value=listeners.get(match[1]!);if(!value?.project||value.mount!==match[2]){json(response,409,{ok:false,error:{code:'STALE_PROJECT',message:'project selection was replaced'}});return;}
        const usage=[...listeners.values()].map(item=>item.project?.snapshot().resourceUsage);
        if(match[3]==='/api/events'&&usage.reduce((sum,item)=>sum+(item?.eventClients??0),0)>=8)throw new AudioCodeError('RESOURCE_LIMIT','workspace supports at most eight event streams');
        if(match[3]==='/api/excerpts'&&admittedRenders>=8)throw new AudioCodeError('RESOURCE_LIMIT','workspace supports at most eight active renders');
        const metadata=match[3]!.startsWith('/api/metadata/');
        if(metadata&&admittedMetadata>=2)throw new AudioCodeError('RESOURCE_LIMIT','workspace supports at most two metadata queries');
        value.touched=Date.now();request.url=match[3]!+url.search;
        const rendering=match[3]==='/api/excerpts';if(rendering)admittedRenders++;if(metadata)admittedMetadata++;
        try{await value.project.dispatch(request,response);}finally{if(rendering)admittedRenders--;if(metadata)admittedMetadata--;}return;
      }
      if(request.method==='GET'&&await serveBrowserAsset(url.pathname,response))return;
      json(response,404,{ok:false,error:{code:'NOT_FOUND',message:'workspace route not found'}});
    }catch(error){const failure=errorValue(error);if(!response.headersSent)json(response,failure.code==='RESOURCE_LIMIT'?413:400,{ok:false,error:failure});else response.end();}
  });
  try{await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok);});}
  catch(error){clearInterval(poller);throw new AudioCodeError('DEV_SERVER_START_FAILED',errorValue(error).message);}
  const address=server.address();if(!address||typeof address==='string')throw new AudioCodeError('DEV_SERVER_START_FAILED','no loopback address');
  expectedHost=`127.0.0.1:${address.port}`;origin=`http://${expectedHost}`;const browserUrl=`${origin}/#bootstrap=${capabilities.initial}`;
  if(options.open!==false)openBrowser(browserUrl);
  return {url:origin,browserUrl,projectPath:input,port:address.port,pid:process.pid,close:async()=>{
    if(closed)return;closed=true;pool.close();prepared.clear();clearInterval(poller);await Promise.all([...listeners.values()].map(release));
    await new Promise<void>((ok,fail)=>{server.close(error=>error?fail(error):ok());server.closeAllConnections();});
  }};
}
