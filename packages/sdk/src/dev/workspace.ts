import { createHash } from 'node:crypto';
import { lstat, opendir, readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import ts from 'typescript';
import { isDspArtifact } from '../dsp-build.js';
import { AudioCodeError } from '../units.js';

export const WORKSPACE_LIMITS = Object.freeze({files:4096,candidates:512,depth:32,directories:1024,entries:16384,sourceBytes:2*1024*1024,evaluations:2,listeners:8});
const excluded = new Set(['node_modules','dist','dist-tests','build','target','renders','coverage']);
export interface WorkspaceEntry {
  readonly id: string;
  readonly path: string;
  readonly filename: string;
  readonly folder: string;
  readonly status: 'candidate' | 'error';
  readonly error?: {readonly code:string;readonly message:string};
}
export interface WorkspaceCatalog {
  readonly root: string;
  readonly selected: string | null;
  readonly entries: readonly WorkspaceEntry[];
  readonly scannedFiles: number;
}
function inside(root:string,path:string):boolean {
  const rel=relative(root,path);return rel==='' || (!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'));
}
const entryId=(path:string)=>createHash('sha256').update(path).digest('hex').slice(0,32);

/** Syntax recognition only. No user code, assets or native preparation runs here. */
export function isProjectCandidate(path:string, source:string):boolean {
  const ast=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true);
  const factories=new Set<string>();
  for(const node of ast.statements) {
    if(ts.isFunctionDeclaration(node)&&node.name)factories.add(node.name.text);
    if(ts.isVariableStatement(node))for(const declaration of node.declarationList.declarations) {
      if(ts.isIdentifier(declaration.name)&&declaration.initializer&&(ts.isArrowFunction(declaration.initializer)||ts.isFunctionExpression(declaration.initializer)))factories.add(declaration.name.text);
    }
  }
  return ast.statements.some(node=>{
    if(ts.isExportAssignment(node)&&!node.isExportEquals) {
      const value=node.expression;
      return !ts.isArrowFunction(value)&&!ts.isFunctionExpression(value)&&!ts.isClassExpression(value)
        && !(ts.isIdentifier(value)&&factories.has(value.text));
    }
    return ts.isExportDeclaration(node)&&!!node.exportClause&&ts.isNamedExports(node.exportClause)
      &&node.exportClause.elements.some(item=>item.name.text==='default'&&!factories.has(item.propertyName?.text??item.name.text));
  });
}
export async function discoverWorkspace(input:string=process.cwd()):Promise<WorkspaceCatalog> {
  let canonical:string;
  try {canonical=await realpath(resolve(input));}catch {throw new AudioCodeError('PROJECT_NOT_FOUND',`workspace path not found: ${resolve(input)}`);}
  const info=await lstat(canonical),explicit=info.isFile()?canonical:null;
  if(!explicit&&!info.isDirectory())throw new AudioCodeError('INVALID_WORKSPACE','workspace must be a directory or source file');
  const root=explicit?dirname(canonical):canonical, entries:WorkspaceEntry[]=[];
  let scannedFiles=0,directories=0,visitedEntries=0;
  async function visit(directory:string,depth:number):Promise<void> {
    if(++directories>WORKSPACE_LIMITS.directories)throw new AudioCodeError('RESOURCE_LIMIT','workspace exceeds 1024 directories');
    if(depth>WORKSPACE_LIMITS.depth)throw new AudioCodeError('RESOURCE_LIMIT',`workspace exceeds ${WORKSPACE_LIMITS.depth} directory levels`);
    const dir=await opendir(directory);
    for await(const child of dir) {
      if(++visitedEntries>WORKSPACE_LIMITS.entries)throw new AudioCodeError('RESOURCE_LIMIT','workspace exceeds 16384 directory entries');
      if(child.name.startsWith('.')||excluded.has(child.name)||child.isSymbolicLink())continue;
      const path=resolve(directory,child.name);
      if(child.isDirectory()){await visit(path,depth+1);continue;}
      if(!child.isFile()||!['.ts','.mts','.js','.mjs'].includes(extname(path))||/\.d\.(?:ts|mts)$/.test(path))continue;
      if(++scannedFiles>WORKSPACE_LIMITS.files)throw new AudioCodeError('RESOURCE_LIMIT',`workspace exceeds ${WORKSPACE_LIMITS.files} source files`);
      const stat=await lstat(path);
      // Recheck against replacement races and never read a linked outside file.
      if(!stat.isFile()||!inside(root,await realpath(path)))continue;
      const rel=relative(root,path).split('\\').join('/');
      let error:WorkspaceEntry['error'];
      if(stat.size>WORKSPACE_LIMITS.sourceBytes)error={code:'RESOURCE_LIMIT',message:'source exceeds 2 MiB scan limit'};
      else {
        const source=await readFile(path,'utf8');
        // Generated processors export bytecode by default, not a playable score.
        if(isDspArtifact(source)||(path!==explicit&&!isProjectCandidate(path,source)))continue;
      }
      if(entries.length===WORKSPACE_LIMITS.candidates)throw new AudioCodeError('RESOURCE_LIMIT',`workspace exceeds ${WORKSPACE_LIMITS.candidates} candidates`);
      entries.push(Object.freeze({id:entryId(rel),path:rel,filename:child.name,folder:dirname(rel)==='.'?'':dirname(rel),status:error?'error':'candidate',...(error?{error}:{})}));
    }
  }
  await visit(root,0);
  if(explicit&&!entries.some(row=>row.path===relative(root,explicit)))throw new AudioCodeError('INVALID_PROJECT_EXPORT','explicit project must be an unexcluded .ts, .mts, .js or .mjs source');
  entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return Object.freeze({root,selected:explicit?entryId(relative(root,explicit)):null,entries:Object.freeze(entries),scannedFiles});
}
/** Browser IDs are catalog capabilities, never unrestricted filesystem paths. */
export async function resolveWorkspaceEntry(catalog:WorkspaceCatalog,id:string):Promise<string> {
  const entry=catalog.entries.find(row=>row.id===id);
  if(!entry)throw new AudioCodeError('UNKNOWN_PROJECT','project is not in this workspace catalog');
  const path=resolve(catalog.root,entry.path);
  let actual:string;
  try{actual=await realpath(path);}catch{throw new AudioCodeError('PROJECT_NOT_FOUND','workspace entry was removed');}
  if(actual!==path||!inside(catalog.root,actual)||(await lstat(path)).isSymbolicLink())throw new AudioCodeError('INVALID_PROJECT_PATH','workspace entry changed into a link or escaped its root');
  return actual;
}
