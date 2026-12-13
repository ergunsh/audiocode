import {expect,test} from 'vitest';
import {createDomains} from './domains';
import {validateWorkspace,type WorkspaceState} from '../data/contract';
test('unchanged workspace polls preserve subscribers while catalog and revision transitions publish',()=>{
 const domains=createDomains();let notifications=0;
 domains.workspace.subscribe(()=>notifications++);
 const initial:WorkspaceState={protocol:'workspace-v1',session:'session',root:'/workspace',entries:[{id:'a'.repeat(32),path:'song.ts',filename:'song.ts',folder:'',status:'candidate'}],selected:'a'.repeat(32),generation:1,status:'ready',error:null,catalogError:null,basePath:null};
 domains.acceptWorkspace(initial);
 for(let index=0;index<20;index++)domains.acceptWorkspace(structuredClone(initial));
 expect(notifications).toBe(1);expect(domains.workspace.getSnapshot()).toBe(initial);
 const canonical=validateWorkspace(initial);domains.acceptWorkspace(canonical);const beforeTelemetry=notifications,stable=domains.workspace.getSnapshot();
 for(let index=0;index<20;index++)domains.acceptWorkspace(validateWorkspace({...initial,resources:{activeRenders:index},evaluations:{active:index}}));
 expect(notifications).toBe(beforeTelemetry);expect(domains.workspace.getSnapshot()).toBe(stable);
 for(const patch of [{status:'building' as const},{generation:2},{selected:null},{entries:[]},{error:{code:'INVALID_PROJECT',message:'Source error'}},{catalogError:{code:'IO_ERROR',message:'Folder unavailable'}},{session:'new-session'}]){
  const next={...initial,...patch};const before=notifications;
  domains.acceptWorkspace(next);expect(notifications).toBe(before+1);expect(domains.workspace.getSnapshot()).toBe(next);
  domains.acceptWorkspace(structuredClone(next));expect(notifications).toBe(before+1);
 }
});

test('refresh restores bounded project views without restoring listening experiments',()=>{
 let saved='';const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value;}};
 const first=createDomains(storage);first.setPreferences({sidebarOpen:false,projects:{'/song.ts':{selection:'["bus","piano"]',start:1440000,end:2880000}}});
 first.acknowledgeListening({session:'s',project:'/song.ts',listener:'l',generation:1,adjustments:{piano:{trimDb:-3,mute:false,solo:false}}});
 const refreshed=createDomains(storage);
 expect(refreshed.preferences.getSnapshot()).toEqual(first.preferences.getSnapshot());
 expect(refreshed.listening.getSnapshot()).toBeNull();expect(refreshed.authored.getSnapshot()).toBeNull();
 refreshed.endSession();expect(refreshed.preferences.getSnapshot()).toEqual(first.preferences.getSnapshot());
 const valid={selection:null,start:0,end:48000};
 saved=JSON.stringify({theme:'paper',sidebarOpen:false,projects:{...Object.fromEntries(Array.from({length:40},(_,i)=>['/p'+i,valid])),bad:{...valid,start:-1},nan:{...valid,end:null},reverse:{...valid,start:48001},injected:{...valid,selection:{id:'fake'}}}});
 const bounded=createDomains(storage).preferences.getSnapshot();expect(Object.keys(bounded.projects)).toHaveLength(32);expect(bounded.projects.bad).toBeUndefined();
 saved=' '.repeat(262145);expect(createDomains(storage).preferences.getSnapshot().projects).toEqual({});
 expect(createDomains({getItem:()=>{throw Error('denied');},setItem:()=>{throw Error('denied');}}).preferences.getSnapshot()).not.toHaveProperty('theme');
});

test('listening policy persists by project without restoring playback or accepting arbitrary policies',()=>{
 let saved='';const storage={getItem:()=>saved,setItem:(_key:string,value:string)=>{saved=value;}};
 const domains=createDomains(storage);
 domains.setPreferences({listeningPolicies:{'/morning.ts':'stable','/other.ts':'responsive'}});
 const restored=createDomains(storage);
 expect(restored.preferences.getSnapshot().listeningPolicies).toEqual({'/morning.ts':'stable','/other.ts':'responsive'});
 expect(restored.authored.getSnapshot()).toBeNull();expect(restored.listening.getSnapshot()).toBeNull();
 saved=JSON.stringify({theme:'studio',sidebarOpen:true,listeningPolicies:{'/bad.ts':'unbounded','':'stable',...Object.fromEntries(Array.from({length:40},(_,i)=>['/p'+i,'stable']))}});
 const policies=createDomains(storage).preferences.getSnapshot().listeningPolicies!;
 expect(Object.keys(policies)).toHaveLength(32);expect(policies['/bad.ts']).toBeUndefined();expect(policies['']).toBeUndefined();
});

test('each newly opened project fits its extent, while saves and in-session switches retain navigation',()=>{
 const domains=createDomains();domains.setPreferences({projects:{'/p.ts':{selection:'piano',start:48000,end:96000}}});
 domains.initializeProjectView('/p.ts',480000);
 expect(domains.preferences.getSnapshot().projects['/p.ts']).toEqual({selection:'piano',start:0,end:480000});
 domains.setPreferences({projects:{'/p.ts':{selection:'piano',start:48000,end:96000}}});
 domains.initializeProjectView('/p.ts',960000);
 expect(domains.preferences.getSnapshot().projects['/p.ts']?.start).toBe(48000);
});

test('sidebar dimensions are clamped and restored without audio state',()=>{
 let raw='';const storage={getItem:()=>raw,setItem:(_key:string,value:string)=>{raw=value;}};
 const domains=createDomains(storage);domains.setPreferences({sidebarWidth:999,sidebarHeight:-1});
 expect(domains.preferences.getSnapshot().sidebarWidth).toBe(480);expect(domains.preferences.getSnapshot().sidebarHeight).toBe(80);
 expect(createDomains(storage).preferences.getSnapshot()).toEqual(domains.preferences.getSnapshot());
 domains.setPreferences({sidebarWidth:NaN,sidebarHeight:Infinity});expect(domains.preferences.getSnapshot().sidebarWidth).toBe(220);expect(domains.preferences.getSnapshot().sidebarHeight).toBe(120);
});

test('single-project startup collapses once and preserves later user expansion',()=>{
 const domains=createDomains();expect(domains.preferences.getSnapshot()).not.toHaveProperty('theme');
 const value:WorkspaceState={protocol:'workspace-v1',session:'s',root:'/workspace',entries:[{id:'a'.repeat(32),path:'song.ts',filename:'song.ts',folder:'',status:'candidate'}],selected:null,generation:0,status:'empty',error:null,catalogError:null,basePath:null};
 domains.acceptWorkspace(value);expect(domains.preferences.getSnapshot().sidebarOpen).toBe(false);
 domains.setPreferences({sidebarOpen:true});domains.acceptWorkspace({...value,generation:1});expect(domains.preferences.getSnapshot().sidebarOpen).toBe(true);
 const multiple=createDomains();multiple.acceptWorkspace({...value,entries:[...value.entries,{...value.entries[0]!,id:'b'.repeat(32)}]});expect(multiple.preferences.getSnapshot().sidebarOpen).toBe(true);
});

test('whole arrangement follows a structural edit, manual zoom stays put',()=>{
 const domains=createDomains();
 const here=()=>domains.preferences.getSnapshot().projects['/song.ts'];
 domains.initializeProjectView('/song.ts',480000);
 domains.initializeProjectView('/song.ts',720000);
 expect(here()).toEqual({start:0,end:720000,selection:null});
 domains.initializeProjectView('/song.ts',480000);
 expect(here()?.end).toBe(480000);
 domains.setPreferences({projects:{'/song.ts':{selection:'horns',start:0,end:180000}}});
 domains.initializeProjectView('/song.ts',720000);
 expect(here()).toEqual({start:0,end:180000,selection:'horns'});
});
