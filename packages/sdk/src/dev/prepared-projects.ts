import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {EvaluatedProject} from './evaluate.js';

const MAX_ENTRIES=32,MAX_BYTES=16*1024*1024,MAX_INPUT_BYTES=64*1024*1024,MAX_FILES=2056;
interface Entry {value:EvaluatedProject;files:readonly string[];signature:string;bytes:number}
// Only immutable evaluation records are retained: no workers, audio or watchers.
// Every activation hashes the current watched inputs and compiler artifacts.
export class PreparedProjects {
  #entries=new Map<string,Entry>();
  #bytes=0;
  #pending=new Map<string,symbol>();
  #reading=0;
  #key(path:string,roots:readonly string[],variant?:string){return JSON.stringify([resolve(path),roots,variant]);}
  async #freshSources(files:readonly string[],freshBefore:number):Promise<boolean>{
    let total=0;
    try{
      for(const path of files){
        const info=await stat(path);
        if(!info.isFile()||(total+=info.size)>MAX_INPUT_BYTES||Math.max(info.mtimeMs,info.ctimeMs)>=freshBefore)return false;
      }
      return true;
    }catch{return false;}
  }
  async #signature(files:readonly string[]):Promise<string|null>{
    const hash=createHash('sha256');let total=0,readTotal=0;
    try{
      for(const path of files){
        hash.update(JSON.stringify(path));
        let info;try{info=await stat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){hash.update(':missing;');continue;}throw error;}
        if(!info.isFile()||(total+=info.size)>MAX_INPUT_BYTES)return null;
        hash.update(`:file:${info.size}:`);let read=0;
        for await(const bytes of createReadStream(path)){read+=bytes.length;readTotal+=bytes.length;if(readTotal>MAX_INPUT_BYTES)return null;hash.update(bytes);}
        const after=await stat(path);if(read!==info.size||after.size!==info.size||after.mtimeMs!==info.mtimeMs||after.ctimeMs!==info.ctimeMs)return null;
        hash.update(';');
      }
      return hash.digest('hex');
    }catch{return null;}
  }
  async #artifacts(value:EvaluatedProject){
    try{return (await Promise.all([value.prepared.irPath,value.provenancePath].map(path=>stat(path)))).every(info=>info.isFile());}catch{return false;}
  }
  async get(path:string,roots:readonly string[],variant?:string):Promise<EvaluatedProject|undefined>{
    const key=this.#key(path,roots,variant),entry=this.#entries.get(key);if(!entry||this.#reading>=2)return;
    this.#reading++;try{
    if(!await this.#artifacts(entry.value)||await this.#signature(entry.files)!==entry.signature){this.#remove(key);return;}
    // A newer evaluation may have replaced this entry during the file reads.
    if(this.#entries.get(key)!==entry)return;
    this.#entries.delete(key);this.#entries.set(key,entry);return entry.value;
    }finally{this.#reading--;}
  }
  async remember(value:EvaluatedProject,roots:readonly string[],startedAt:number,variant?:string):Promise<void>{
    const key=this.#key(value.path,roots,variant),token=Symbol();this.#pending.set(key,token);this.#remove(key);
    try{
    const sources=[...new Set(value.watchFiles.filter(path=>path!==resolve(value.prepared.artifactRoot,'manifest.lock')))];
    // The freshness guards need timestamps, not two discarded content hashes.
    // A write during evaluation cannot be certified by a later fingerprint.
    if(sources.length>MAX_FILES||!await this.#freshSources(sources,startedAt))return;
    const files=[...new Set([...value.watchFiles,value.prepared.irPath,value.provenancePath,...['package.json','tsconfig.json','audiocode.config.ts','audiocode.config.json'].map(name=>resolve(value.prepared.projectRoot,name))])].sort();
    if(files.length>MAX_FILES)return;
    const signature=await this.#signature(files);if(signature===null)return;
    // Recheck the source write window after hashing all artifacts.
    if(!await this.#freshSources(sources,startedAt))return;
    const bytes=Buffer.byteLength(JSON.stringify(value))+Buffer.byteLength(JSON.stringify(files))+signature.length;
    if(bytes>MAX_BYTES||!await this.#artifacts(value)||this.#pending.get(key)!==token)return;
    while(this.#entries.size>=MAX_ENTRIES||this.#bytes+bytes>MAX_BYTES)this.#remove(this.#entries.keys().next().value!);
    if(this.#pending.get(key)!==token)return;
    this.#remove(key);this.#entries.set(key,{value,files,signature,bytes});this.#bytes+=bytes;
    }finally{if(this.#pending.get(key)===token)this.#pending.delete(key);}
  }
  #remove(key:string){const entry=this.#entries.get(key);if(entry){this.#bytes-=entry.bytes;this.#entries.delete(key);}}
  clear(){this.#entries.clear();this.#pending.clear();this.#bytes=0;}
  snapshot(){return {entries:this.#entries.size,bytes:this.#bytes,entryLimit:MAX_ENTRIES,byteLimit:MAX_BYTES,validations:this.#reading,validationLimit:2};}
}
