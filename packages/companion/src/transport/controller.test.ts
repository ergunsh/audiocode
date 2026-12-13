import {afterEach,expect,test,vi} from 'vitest';
import {createDomains} from '../state/domains';
import {startSession} from './controller';
import type {WorkspaceState} from '../data/contract';
const entry={id:'a'.repeat(32),path:'song.ts',filename:'song.ts',folder:'',status:'candidate' as const};
const workspace:WorkspaceState={protocol:'workspace-v1',session:'s',root:'/workspace',selected:null,generation:0,status:'empty',error:null,catalogError:null,basePath:null,entries:[entry]};
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();sessionStorage.clear();});
function server(initial:WorkspaceState,fail=false){
 vi.stubGlobal('BroadcastChannel',undefined);
 let current=initial;const selections:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(path:string,options?:RequestInit)=>{
  if(path==='/api/workspace/select'){
   const body=JSON.parse(String(options?.body));selections.push(body.project);
   if(fail)return {ok:false,json:async()=>({error:{code:'BUILD_ERROR',message:'Cannot open'}})};
   current={...current,selected:body.project,status:'building',generation:body.intent};
  }
  return {ok:true,status:200,json:async()=>({workspace:current})};
 }));
 return {selections,set:(value:WorkspaceState)=>{current=value;}};
}
test('a sole project is automatically selected once without starting playback',async()=>{
 vi.useFakeTimers();const mock=server(workspace),domains=createDomains(),session=startSession(domains);
 try{await session.ready;expect(mock.selections).toEqual([entry.id]);await vi.advanceTimersByTimeAsync(1500);expect(mock.selections).toEqual([entry.id]);expect(session.getSnapshot().playing).toBe(false);}finally{await session.destroy();}
});
test('multiple projects wait for selection and a later sole project is selected',async()=>{
 vi.useFakeTimers();const mock=server({...workspace,entries:[entry,{...entry,id:'b'.repeat(32),path:'other.ts'}]}),session=startSession(createDomains());
 try{await session.ready;expect(mock.selections).toEqual([]);mock.set(workspace);await vi.advanceTimersByTimeAsync(600);expect(mock.selections).toEqual([entry.id]);}finally{await session.destroy();}
});
test('an existing selected project is preserved and automatic failures do not retry every poll',async()=>{
 vi.useFakeTimers();const mock=server({...workspace,selected:entry.id,status:'building'}),session=startSession(createDomains());
 try{await session.ready;await vi.advanceTimersByTimeAsync(600);expect(mock.selections).toEqual([]);}finally{await session.destroy();}
 const failure=server(workspace,true),failed=startSession(createDomains());
 try{await failed.ready;await vi.advanceTimersByTimeAsync(1500);expect(failure.selections).toEqual([entry.id]);}finally{await failed.destroy();}
});
