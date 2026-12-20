import {createHash} from 'node:crypto';
import {open,stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {EvaluatedProject} from './evaluate.js';

const MAX_ENTRIES=32,MAX_BYTES=16*1024*1024,MAX_INPUT_BYTES=64*1024*1024,MAX_FILES=2056;
const FILE_BATCH=8;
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
      for(let i=0;i<files.length;i+=FILE_BATCH){
        const infos=await Promise.all(files.slice(i,i+FILE_BATCH).map(path=>stat(path)));
        for(const info of infos){
          if(!info.isFile()||(total+=info.size)>MAX_INPUT_BYTES||Math.max(info.mtimeMs,info.ctimeMs)>=freshBefore)return false;
        }
      }
      return true;
    }catch{return false;}
  }
  async #signature(files:readonly string[]):Promise<string|null>{
    const hash=createHash('sha256');let total=0;
    // Hash files independently so I/O can overlap. Fold the digests in
    // sorted path order, retaining the existing byte and freshness limits.
    const digest=async(path:string)=>{
      let info;try{info=await stat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 'missing';throw error;}
      if(!info.isFile()||(total+=info.size)>MAX_INPUT_BYTES)return null;
      const fileHash=createHash('sha256'),file=await open(path,'r');
      try{
        const buffer=Buffer.allocUnsafe(Math.min(info.size,256*1024));
        let remaining=info.size;
        while(remaining>0){
          const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,remaining));
          if(!bytesRead)return null;
          fileHash.update(buffer.subarray(0,bytesRead));
          remaining-=bytesRead;
        }
      }finally{await file.close();}
      const after=await stat(path);
      if(after.size!==info.size||after.mtimeMs!==info.mtimeMs||after.ctimeMs!==info.ctimeMs||after.ino!==info.ino||after.dev!==info.dev)return null;
      return fileHash.digest('hex');
    };
    try{
      for(let i=0;i<files.length;i+=FILE_BATCH){
        const batch=files.slice(i,i+FILE_BATCH);
        // Drain the batch even on failure. The validation slot owns all
        // open file handles until each reader finishes its cleanup.
        const signatures=await Promise.all(batch.map(path=>digest(path).catch(()=>null)));
        if(signatures.includes(null))return null;
        hash.update(JSON.stringify([batch,signatures]));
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
    const valid=await this.#artifacts(entry.value)&&await this.#signature(entry.files)===entry.signature;
    // A newer evaluation may have replaced this entry during the file reads.
    if(this.#entries.get(key)!==entry)return;
    if(!valid){this.#remove(key);return;}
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
