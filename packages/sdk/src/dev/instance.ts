import {randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {request as httpRequest,type IncomingMessage,type ServerResponse} from 'node:http';
import {join,resolve} from 'node:path';
import {validProgressUpdate,type ProgressUpdate,type SongProgress} from '../progress.js';
import {readAgentDocs} from '../agent-docs.js';
import {checkProject} from '../project-check.js';
import {semanticHash} from '../canonical.js';
import {nativeEnginePath} from '../runtime.js';
import {AudioCodeError} from '../units.js';
import {bodyJson,json,openBrowser} from './server.js';
import {discoverWorkspace} from './workspace.js';
import {evaluateProject} from './evaluate.js';
import {PreparedProjects} from './prepared-projects.js';
import {startWorkspaceServer,type WorkspaceServer} from './workspace-server.js';

export const INSTANCE_PROTOCOL='audiocode-local-instance-v1';
const WAIT_MS=10_000,REQUEST_MS=1_000,MAX_RECORD_BYTES=128*1024;
interface Identity {schemaVersion:1;protocol:typeof INSTANCE_PROTOCOL;instanceId:string;pid:number;workspace:string;buildIdentity:string;runtimeIdentity:string;watchRoots:string[];origin:string|null;state:'starting'|'ready'}
interface RecordValue extends Identity {secret:string}
interface Scope {root:string;selected:string|null;projectPath:string|null;buildIdentity:string;runtimeIdentity:string;watchRoots:string[];directory:string;claim:string;record:string}
export interface InstanceOptions {path?:string;watchRoots?:readonly string[];port?:number;open?:boolean;reuse?:boolean}
export interface InstanceResult {result:unknown;server?:WorkspaceServer}
function fail(code:string,message:string):never{throw new AudioCodeError(code,message);}
const code=(error:unknown):string|undefined=>(error as NodeJS.ErrnoException)?.code;
const equal=(a:string,b:string):boolean=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
const publicIdentity=({secret:_,...value}:RecordValue):Identity=>value;
const alive=(pid:number):boolean=>{try{process.kill(pid,0);return true;}catch(error){return code(error)!=='ESRCH';}};

async function scope(options:InstanceOptions):Promise<Scope>{
  if(process.getuid===undefined)fail('DEV_INSTANCE_UNSUPPORTED','local instance ownership requires the qualified Unix host permissions');
  const catalog=await discoverWorkspace(options.path),docs=await readAgentDocs();
  let nativeIdentity:string;
  try{const path=nativeEnginePath(),info=await stat(path);if(info.size>64*1024*1024)fail('RESOURCE_LIMIT','native executable exceeds 64 MiB identity bound');nativeIdentity=semanticHash((await readFile(path)).toString('base64'));}
  catch(error){throw new AudioCodeError('DEV_INSTANCE_NATIVE',`cannot identify the installed native engine: ${error instanceof Error?error.message:String(error)}`);}
  const runtimeIdentity=semanticHash({sdk:docs.manifest.buildIdentity,native:nativeIdentity});
  const watchRoots=[...new Set(await Promise.all((options.watchRoots??[]).map(path=>realpath(resolve(path)))))].sort();
  if(watchRoots.length>64)fail('INVALID_COMMAND','at most 64 explicit watch roots');
  const directory=join(catalog.root,'.audio/dev-instance'),claim=join(directory,'owner');
  return {root:catalog.root,selected:catalog.selected,projectPath:catalog.selected?join(catalog.root,catalog.entries.find(x=>x.id===catalog.selected)!.path):null,
    buildIdentity:docs.manifest.buildIdentity,runtimeIdentity,watchRoots,directory,claim,record:join(claim,'record.json')};
}
async function checkedDirectory(path:string,privateMode:boolean):Promise<boolean>{
  let stat;try{stat=await lstat(path);}catch(error){if(code(error)==='ENOENT')return false;throw error;}
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid!()||(privateMode?(stat.mode&0o777)!==0o700:(stat.mode&0o022)!==0))fail('DEV_INSTANCE_UNSAFE',`ownership directory must be current-user owned, unlinked and ${privateMode?'0700':'not group/world writable'}: ${path}`);
  return true;
}
async function readRecord(s:Scope):Promise<RecordValue|undefined>{
  if(!await checkedDirectory(join(s.root,'.audio'),false)||!await checkedDirectory(s.directory,true)||!await checkedDirectory(s.claim,true))return undefined;
  let file;
  try{file=await open(s.record,constants.O_RDONLY|constants.O_NOFOLLOW);}
  catch(error){if(code(error)==='ENOENT')fail('DEV_INSTANCE_STARTING','startup claim has no published record; retry briefly, then inspect its owner before manual recovery');fail('DEV_INSTANCE_UNSAFE','cannot safely read the local instance record');}
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.uid!==process.getuid!()||(stat.mode&0o777)!==0o600||stat.size>MAX_RECORD_BYTES)fail('DEV_INSTANCE_UNSAFE','instance record must be a bounded 0600 file owned by this user');
    let value:RecordValue;try{value=JSON.parse(await file.readFile('utf8')) as RecordValue;}catch{fail('DEV_INSTANCE_RECORD','malformed instance record; preserve it for inspection instead of trusting its PID or port');}
    if(!value||value.schemaVersion!==1||typeof value.protocol!=='string'||!Number.isSafeInteger(value.pid)||value.pid<=0
      ||typeof value.secret!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value.secret)||typeof value.instanceId!=='string'||!/^[a-f0-9]{32}$/.test(value.instanceId)
      ||typeof value.buildIdentity!=='string'||typeof value.runtimeIdentity!=='string'||!Array.isArray(value.watchRoots)||!value.watchRoots.every(x=>typeof x==='string')
      ||!['starting','ready'].includes(value.state)||(value.origin!==null&&(typeof value.origin!=='string'||!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value.origin))))fail('DEV_INSTANCE_RECORD','invalid local instance identity; no process or port was trusted');
    if(value.origin&&Number(new URL(value.origin).port)>65535)fail('DEV_INSTANCE_RECORD','invalid loopback port');
    if(value.workspace!==s.root)fail('DEV_INSTANCE_RECORD','record belongs to a different canonical workspace');
    return value;
  }finally{await file.close();}
}
async function publish(s:Scope,value:RecordValue):Promise<void>{
  const text=JSON.stringify(value);if(Buffer.byteLength(text)>MAX_RECORD_BYTES)fail('RESOURCE_LIMIT','instance configuration exceeds record bound');
  const temporary=join(s.claim,`record-${value.instanceId}.tmp`);await writeFile(temporary,text,{flag:'wx',mode:0o600});await rename(temporary,s.record);
}
async function removeOwn(s:Scope,record:RecordValue):Promise<void>{
  const current=await readRecord(s);
  if(current?.instanceId===record.instanceId&&equal(current.secret,record.secret))await rm(s.claim,{recursive:true});
}
async function control(record:RecordValue,action:'status'|'attach'|'progress',selected:string|null=null,update?:ProgressUpdate):Promise<any>{
  if(!record.origin)throw new AudioCodeError('DEV_INSTANCE_STARTING','coordinator is not listening yet');
  return new Promise((ok,failRequest)=>{
    const request=httpRequest(record.origin+'/api/local-instance',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${record.secret}`}},response=>{
      let text='';response.setEncoding('utf8');response.on('data',(chunk:string)=>{text+=chunk;if(Buffer.byteLength(text)>MAX_RECORD_BYTES)request.destroy(new Error('oversized local control response'));});
      response.on('end',()=>{try{const value=JSON.parse(text);if(response.statusCode!==200||value.ok!==true)throw new AudioCodeError(value.error?.code??'DEV_INSTANCE_AUTH',value.error?.message??'local instance rejected ownership challenge');
        if(value.instance?.instanceId!==record.instanceId||value.instance?.workspace!==record.workspace||value.instance?.protocol!==record.protocol||value.instance?.buildIdentity!==record.buildIdentity||value.instance?.runtimeIdentity!==record.runtimeIdentity||value.instance?.origin!==record.origin||value.instance?.pid!==record.pid)throw new AudioCodeError('DEV_INSTANCE_AUTH','live instance identity does not match the private record');ok(value);
      }catch(error){failRequest(error);}});
    });
    const timer=setTimeout(()=>request.destroy(new Error('local control request timed out')),REQUEST_MS);
    request.once('close',()=>clearTimeout(timer));request.on('error',failRequest);
    request.end(JSON.stringify({action,instanceId:record.instanceId,selected,update}));
  });
}
function compatible(s:Scope,record:RecordValue,options:InstanceOptions):void{
  if(record.protocol!==INSTANCE_PROTOCOL||record.buildIdentity!==s.buildIdentity||record.runtimeIdentity!==s.runtimeIdentity)fail('DEV_INSTANCE_INCOMPATIBLE','running instance belongs to another protocol/SDK/native build; preserve it and use its matching package or stop it explicitly yourself');
  if(options.port&&record.origin&&Number(new URL(record.origin).port)!==options.port)fail('DEV_INSTANCE_OPTIONS','running instance uses a different fixed port; it was not restarted');
  if(options.watchRoots!==undefined&&JSON.stringify(record.watchRoots)!==JSON.stringify(s.watchRoots))fail('DEV_INSTANCE_OPTIONS','running instance uses different watch roots; it was not reconfigured');
}
async function localHandler(record:RecordValue,request:IncomingMessage,response:ServerResponse,issue:(selected:string|null)=>{url:string;expiresAt:number},publish:(id:string,update:ProgressUpdate)=>SongProgress):Promise<void>{
  const authorization=request.headers.authorization;
  if(request.method!=='POST'||request.headers.origin!==undefined||request.headers['sec-fetch-site']!==undefined||typeof authorization!=='string'||!equal(authorization,`Bearer ${record.secret}`)){
    json(response,403,{ok:false,error:{code:'DEV_INSTANCE_AUTH',message:'authorized local control channel required'}});return;
  }
  const body=await bodyJson(request);
  if(body.instanceId!==record.instanceId||!['status','attach','progress'].includes(String(body.action)))throw new AudioCodeError('DEV_INSTANCE_AUTH','local instance challenge mismatch');
  if(body.action==='progress'){
    if(typeof body.selected!=='string'||!validProgressUpdate(body.update))throw new AudioCodeError('INVALID_DEV_REQUEST','invalid song progress');
    const progress=publish(body.selected,body.update);
    json(response,200,{ok:true,instance:publicIdentity(record),progress});
    return;
  }
  if(body.action==='attach'&&body.selected!==null&&typeof body.selected!=='string')throw new AudioCodeError('INVALID_DEV_REQUEST','attachment selection must be a catalog ID or null');
  json(response,200,{ok:true,instance:publicIdentity(record),...(body.action==='attach'?issue(body.selected as string|null):{})});
}
async function waitRecord(s:Scope,deadline:number):Promise<RecordValue|undefined>{
  for(;;){try{return await readRecord(s);}catch(error){if(code(error)!=='DEV_INSTANCE_STARTING'||Date.now()>=deadline)throw error;await new Promise(r=>setTimeout(r,50));}}
}
export async function publishProgress(path:string,update:ProgressUpdate){
  const s=await scope({path});
  if(!s.selected)fail('INVALID_COMMAND','progress needs a song file');
  const record=await readRecord(s);
  if(!record)fail('DEV_INSTANCE_ABSENT','open the song preview before sending progress');
  compatible(s,record,{});
  if(record.state!=='ready')fail('DEV_INSTANCE_STARTING','the preview is still opening');
  try{
    const {progress}=await control(record,'progress',s.selected,update);
    return {ok:true,projectPath:s.projectPath,phase:progress.phase,expiresAt:progress.expiresAt};
  }catch(error){
    if(error instanceof AudioCodeError)throw error;
    throw new AudioCodeError('DEV_INSTANCE_UNREACHABLE',error instanceof Error?error.message:String(error));
  }
}
export async function inspectInstance(options:InstanceOptions,attach=false):Promise<unknown>{
  const s=await scope(options),deadline=Date.now()+WAIT_MS;let record=await waitRecord(s,deadline);
  while(attach&&record?.state==='starting'&&Date.now()<deadline){await new Promise(r=>setTimeout(r,100));record=await waitRecord(s,deadline);}
  if(!record){if(attach)fail('DEV_INSTANCE_ABSENT','no registered workspace server; run audiocode dev <path> --reuse --no-open');return {ok:true,schemaVersion:1,state:'absent',workspace:s.root,projectPath:s.projectPath};}
  compatible(s,record,options);
  if(record.state==='starting'){if(attach)fail('DEV_INSTANCE_TIMEOUT','coordinator did not become ready for attachment within 10 seconds');return {ok:true,...publicIdentity(record),authenticated:false,ownership:'borrowed',projectPath:s.projectPath};}
  let result;try{result=await control(record,attach?'attach':'status',s.selected);}catch(error){throw new AudioCodeError('DEV_INSTANCE_UNREACHABLE',`registered server did not authenticate; no process was stopped: ${error instanceof Error?error.message:String(error)}`);}
  return {ok:true,...result.instance,authenticated:true,ownership:'borrowed',projectPath:s.projectPath,...(attach?{url:result.url,expiresAt:result.expiresAt}:{})};
}
export async function startOrReuseInstance(options:InstanceOptions & {check?:boolean}):Promise<InstanceResult>{
  const s=await scope(options);
  if(options.port!==undefined&&(!Number.isInteger(options.port)||options.port<0||options.port>65535))fail('INVALID_COMMAND','--port must be an integer from 0 through 65535');
  const prepared=new PreparedProjects();
  if(options.check){
    if(!s.projectPath)fail('INVALID_COMMAND','dev --check requires an explicit project file');
    checkProject(join(s.root,'tsconfig.json'),s.projectPath);
    await checkedDirectory(join(s.root,'.audio'),false);
    // Keep score code in the normal isolated evaluator. Only a new coordinator
    // can take this cache. A reused instance keeps its own listener state.
    const startedAt=Date.now();
    const value=await evaluateProject(s.projectPath,s.watchRoots);
    if(!value.build.ok)throw new AudioCodeError('BUILD_FAILED','project build failed',{diagnostics:value.build.diagnostics});
    await prepared.remember(value,s.watchRoots,startedAt);
  }
  const deadline=Date.now()+WAIT_MS;
  await mkdir(join(s.root,'.audio'),{recursive:true,mode:0o700});await checkedDirectory(join(s.root,'.audio'),false);
  try{await mkdir(s.directory,{mode:0o700});}catch(error){if(code(error)!=='EEXIST')throw error;}await checkedDirectory(s.directory,true);
  for(;;){
    let acquired=false;try{await mkdir(s.claim,{mode:0o700});acquired=true;}catch(error){if(code(error)!=='EEXIST')throw error;}
    if(acquired){
      const record:RecordValue={schemaVersion:1,protocol:INSTANCE_PROTOCOL,instanceId:randomBytes(16).toString('hex'),pid:process.pid,workspace:s.root,buildIdentity:s.buildIdentity,runtimeIdentity:s.runtimeIdentity,watchRoots:s.watchRoots,origin:null,state:'starting',secret:randomBytes(32).toString('base64url')};
      let server:WorkspaceServer|undefined;
      try{
        await publish(s,record);
        server=await startWorkspaceServer({...(options.path===undefined?{}:{path:options.path}),...(options.port===undefined?{}:{port:options.port}),watchRoots:s.watchRoots,prepared,open:false,localControl:(request,response,issue,publish)=>localHandler(record,request,response,issue,publish)});
        record.origin=server.url;record.state='ready';await publish(s,record);
        const owned=server;
        const wrapped:WorkspaceServer={...owned,close:async()=>{await owned.close();await removeOwn(s,record);}};
        if(options.open!==false)openBrowser(owned.browserUrl);
        return {server:wrapped,result:{ok:true,...publicIdentity(record),ownership:'owned',started:true,reused:false,url:owned.browserUrl,projectPath:s.projectPath}};
      }catch(error){await server?.close();await removeOwn(s,record).catch(()=>{});throw error;}
    }
    const record=await waitRecord(s,deadline);if(!record)continue;
    if(record.state==='ready'){
      let live=false;try{await control(record,'status');live=true;}catch{}
      if(live){compatible(s,record,options);if(!options.reuse)fail('DEV_INSTANCE_EXISTS','a live workspace server already exists; use --reuse or dev-attach');
        const attachment=await control(record,'attach',s.selected);if(options.open!==false)openBrowser(attachment.url);
        return {result:{ok:true,...attachment.instance,ownership:'borrowed',started:false,reused:true,url:attachment.url,expiresAt:attachment.expiresAt,projectPath:s.projectPath}};
      }
    }
    if(!alive(record.pid)){await removeOwn(s,record);continue;}
    if(Date.now()>=deadline)fail('DEV_INSTANCE_TIMEOUT','registered owner is live or its PID was reused but did not become an authenticated ready instance within 10 seconds; inspect it without killing it automatically');
    await new Promise(r=>setTimeout(r,100));
  }
}
