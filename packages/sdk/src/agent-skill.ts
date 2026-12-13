import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,parse,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAgentDocs} from './agent-docs.js';
import {semanticHash} from './canonical.js';
import {AudioCodeError} from './units.js';

const names=['SKILL.md','references/codex.md'] as const;
const recordName='skill-install.json';
const cliPath=resolve(dirname(fileURLToPath(import.meta.url)),'cli.js');
interface InstallRecord {schemaVersion:1;procedureVersion:1;packageVersion:string;buildIdentity:string;docIdentity:string;cliPath:string;state:'installing'|'installed'|'removing';files:Record<string,string>}
function fail(code:string,message:string):never{throw new AudioCodeError(code,message);}
function plainDirectory(path:string):void{
 let current=parse(path).root;
 for(const part of path.slice(current.length).split(/[\\/]/).filter(Boolean)){
  current=join(current,part);let stat;try{stat=lstatSync(current);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
  if(!stat.isDirectory()||stat.isSymbolicLink())fail('SKILL_PATH',`skill location requires real directories without symlinks: ${current}`);
 }
}
function inventory(root:string,prefix=''):string[]{
 const result:string[]=[];
 for(const entry of readdirSync(join(root,prefix),{withFileTypes:true})){
  const name=prefix?`${prefix}/${entry.name}`:entry.name;
  if(entry.isSymbolicLink())fail('SKILL_CONFLICT',`symlinked skill content is preserved: ${name}`);
  if(entry.isDirectory()){
   if(name!=='references')fail('SKILL_CONFLICT',`unmanaged directory is preserved: ${name}`);
   result.push(...inventory(root,name));
  }else if(entry.isFile())result.push(name);else fail('SKILL_CONFLICT',`unmanaged filesystem entry is preserved: ${name}`);
 }
 return result;
}
function recordAt(root:string):InstallRecord{
 plainDirectory(root);
 const path=join(root,recordName);
 if(!existsSync(path)||!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())fail('SKILL_MISSING','no ordinary managed skill-install.json exists at this location');
 let value:InstallRecord;try{value=JSON.parse(readFileSync(path,'utf8')) as InstallRecord;}catch{fail('SKILL_INVALID','unreadable skill install record; preserve content and inspect manually');}
 if(!value||value.schemaVersion!==1||value.procedureVersion!==1||typeof value.packageVersion!=='string'||typeof value.buildIdentity!=='string'||typeof value.docIdentity!=='string'||(typeof value.cliPath!=='string'||!isAbsolute(value.cliPath))
  ||!['installing','installed','removing'].includes(value.state)||!value.files||typeof value.files!=='object'||Array.isArray(value.files)
  ||Object.keys(value.files).sort().join('|')!==[...names].sort().join('|')||!Object.values(value.files).every(x=>typeof x==='string'))fail('SKILL_INVALID','invalid managed skill identity/schema; no files were changed');
 return value;
}
function verifyFiles(root:string,record:InstallRecord,allowMissing=false):void{
 const found=inventory(root);
 for(const name of found)if(name!==recordName&&!names.includes(name as typeof names[number]))fail('SKILL_CONFLICT',`unmanaged file is preserved: ${name}`);
 for(const name of names){
  if(!found.includes(name)){if(allowMissing)continue;fail('SKILL_CONFLICT',`managed skill file is missing: ${name}`);}
  if(semanticHash(readFileSync(join(root,name),'utf8'))!==record.files[name])fail('SKILL_CONFLICT',`customized skill file is preserved: ${name}`);
 }
}
function save(root:string,record:InstallRecord):void{
 const temporary=join(root,`.skill-install-${process.pid}.tmp`);writeFileSync(temporary,JSON.stringify(record,null,2)+'\n',{flag:'wx'});renameSync(temporary,join(root,recordName));
}
export async function agentSkill(action?:string,destination?:string):Promise<unknown>{
 if(action!==undefined&&!['install','check','remove'].includes(action))fail('INVALID_COMMAND','audiocode skill [install|check|remove <skill-directory>] [--json]');
 if(action===undefined&&destination!==undefined||action!==undefined&&!destination)fail('INVALID_COMMAND','choose an explicit skill directory; no global configuration is written implicitly');
 const root=destination?resolve(destination):undefined;
 if(root)plainDirectory(root);
 // Removal needs the recorded ownership, not a still-installed old runtime.
 if(action==='remove'){
  const record=recordAt(root!);verifyFiles(root!,record,record.state==='removing');record.state='removing';save(root!,record);
  for(const name of names)if(existsSync(join(root!,name))){if(semanticHash(readFileSync(join(root!,name),'utf8'))!==record.files[name])fail('SKILL_CONFLICT',`file changed during removal: ${name}`);unlinkSync(join(root!,name));}
  if(existsSync(join(root!,'references')))rmdirSync(join(root!,'references'));
  if(inventory(root!).some(name=>name!==recordName))fail('SKILL_CONFLICT','new unmanaged content is preserved; inspect before retrying removal');
  unlinkSync(join(root!,recordName));rmdirSync(root!);
  return {ok:true,action:'removed',directory:root,removedPaths:[...names,recordName].map(name=>join(root!,name)),globalConfigurationChanged:false};
 }
 const docs=await readAgentDocs(),source=join(docs.root,'skills/audiocode');
 const contents=Object.fromEntries(await Promise.all(names.map(async name=>[name,await readFile(join(source,name),'utf8')])));
 const current:InstallRecord={schemaVersion:1,procedureVersion:1,packageVersion:docs.manifest.packageVersion,buildIdentity:docs.manifest.buildIdentity,docIdentity:docs.manifest.docIdentity,cliPath,state:'installed',files:Object.fromEntries(names.map(name=>[name,semanticHash(contents[name]!)]))};
 if(!action)return {ok:true,...current,state:'packaged',entry:join(source,'SKILL.md'),sourceDirectory:source,installCommand:'audiocode skill install <chosen-directory> --json',projectLocalExample:'.agents/skills/audiocode',globalConfigurationChanged:false};
 let existing:InstallRecord|undefined;
 if(existsSync(root!)){
  if(existsSync(join(root!,recordName)))existing=recordAt(root!);
  else if(action==='check')fail('SKILL_MISSING','install this optional skill explicitly before checking it');
  else if(readdirSync(root!).length)fail('SKILL_COLLISION','skill destination is not empty; no existing instructions were replaced');
 }
 if(existing){
  verifyFiles(root!,existing,action==='install'&&existing.state==='installing');
  if(existing.buildIdentity!==current.buildIdentity||existing.docIdentity!==current.docIdentity||existing.packageVersion!==current.packageVersion||semanticHash(existing.files)!==semanticHash(current.files))fail('SKILL_MISMATCH','skill and selected package identities differ; use the matching package, or explicitly reinstall an unchanged skill with this package');
  if(existing.state==='removing')fail('SKILL_CONFLICT','skill removal is in progress; finish remove before reinstalling');
  if(action==='check'&&existing.state!=='installed')fail('SKILL_PENDING','skill installation is incomplete; rerun skill install with its matching package');
  if(existing.state==='installed')return {ok:true,action:action==='check'?'checked':'unchanged',directory:root,entry:join(root!,'SKILL.md'),...current,globalConfigurationChanged:false};
 }else if(action==='check')fail('SKILL_MISSING','skill directory is absent; install explicitly or use the ordinary CLI');
 // A journal makes interrupted installation resumable without overwriting content.
 if(!existsSync(root!))mkdirSync(root!,{recursive:true});
 if(!existing){current.state='installing';writeFileSync(join(root!,recordName),JSON.stringify(current,null,2)+'\n',{flag:'wx'});}
 if(!existsSync(join(root!,'references')))mkdirSync(join(root!,'references'));
 for(const name of names)if(!existsSync(join(root!,name)))writeFileSync(join(root!,name),contents[name]!,{flag:'wx'});
 current.state='installed';save(root!,current);
 return {ok:true,action:'installed',directory:root,entry:join(root!,'SKILL.md'),...current,globalConfigurationChanged:false};
}
