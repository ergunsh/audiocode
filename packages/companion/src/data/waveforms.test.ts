import {afterEach,expect,test,vi} from 'vitest';
import {createWaveformData,validateWaveform} from './waveforms';
import {createDomains} from '../state/domains';
import type {Arrangement,PartNode} from './arrangement';
import {waveformEnvelope,waveformExtrema} from '../music/waveforms';
const source:PartNode={key:'["graph","main"]',id:'main',kind:'graph',origins:[{kind:'authored',authoredId:'tone'}],audiblePath:true,directToMaster:true};
const lane={key:source.key,role:'part' as const,sources:[source.key],noteData:'unavailable' as const};
const model:Arrangement={projectPath:'a.ts',projectHash:'hash',revision:'r',generation:1,sampleRate:48000,durationFrames:48000*60,parts:{nodes:[source],lanes:[lane],edges:[]},spans:[],graphExtentFromPreparedPlan:true};
const response=(start=0,end=48000,bins=1024)=>({version:'companion-waveform-v1',projectHash:'hash',kind:'graph',sourceId:'main',sampleRate:48000,startFrame:start,endFrame:end,bins,identity:'sha256:'+'a'.repeat(64),pcmHash:'sha256:'+'b'.repeat(64),signal:'authored-source-pre-routing-v1',channels:[Array.from({length:bins},()=>[-.4,.8]),Array.from({length:bins},()=>[-.2,.3])]});
afterEach(()=>vi.unstubAllGlobals());
test('waveform validation rejects wrong source/range/signal, malformed PCM bins and mutable nested values',()=>{
 const data=response(0,48000,2),wave=validateWaveform(data,model,source,0,48000,2);
 expect(Object.isFrozen(wave.channels[0]![0])).toBe(true);expect(waveformExtrema(wave)).toEqual([{min:-.4,max:.8},{min:-.2,max:.3}]);expect(waveformEnvelope([wave])).toEqual([[-.4,.8],[-.4,.8]]);
 for(const patch of [{projectHash:'old'},{kind:'clip'},{sourceId:'other'},{startFrame:1},{bins:3},{identity:'bad'},{signal:'post-fader'},{channels:[[]]},{channels:[[[.2,-.1],[-.1,.1]],data.channels[1]]},{channels:[[[NaN,1],[-.1,.1]],data.channels[1]]}])expect(()=>validateWaveform({...data,...patch},model,source,0,48000,2)).toThrow();
});
test('source cache reuses identical queries, evicts at 32 entries and clears at teardown',async()=>{
 const domains=createDomains(),fetcher=vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));return {ok:true,json:async()=>({projectHash:'hash',revision:'r',data:response(query.startFrame,query.endFrame,query.bins)})};});vi.stubGlobal('fetch',fetcher);
 const data=createWaveformData(domains,'');
 const load=(start:number,force=false)=>data.load(model,[lane],start,start+48000,new AbortController(),force);
 await load(0);await load(0);expect(fetcher).toHaveBeenCalledTimes(1);
 for(let i=1;i<33;i++)await load(i*48000);expect(fetcher).toHaveBeenCalledTimes(33);
 await load(0);expect(fetcher).toHaveBeenCalledTimes(34);await load(0,true);expect(fetcher).toHaveBeenCalledTimes(35);
 data.destroy();expect(domains.waveforms.getSnapshot().views).toEqual([]);
});
test('late aborted responses cannot publish waveform data for a new viewport',async()=>{
 const domains=createDomains(),pending:((value:unknown)=>void)[]=[];vi.stubGlobal('fetch',vi.fn(()=>new Promise(resolve=>pending.push(resolve))));const data=createWaveformData(domains,''),old=new AbortController();
 const obsolete=data.load(model,[lane],0,48000,old,false).catch(error=>error.name);old.abort();
 const current=data.load(model,[lane],48000,96000,new AbortController(),false);
 pending[0]!({ok:true,json:async()=>({projectHash:'hash',revision:'r',data:response()})});expect(await obsolete).toBe('AbortError');expect(domains.waveforms.getSnapshot().views).toEqual([]);
 pending[1]!({ok:true,json:async()=>({projectHash:'hash',revision:'r',data:response(48000,96000)})});await current;expect(domains.waveforms.getSnapshot().views[0]!.start).toBe(48000);data.destroy();
});
test('visible waveform admission stops at 32 sources with an explicit lane error',async()=>{
 const domains=createDomains(),nodes=Array.from({length:33},(_,index)=>({...source,kind:'clip' as const,id:`c${index}`,key:JSON.stringify(['clip',`c${index}`])})),many={...lane,sources:nodes.map(node=>node.key)};
 const fetcher=vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));return {ok:true,json:async()=>({projectHash:'hash',revision:'r',data:{...response(),kind:'clip',sourceId:query.sourceId}})};});vi.stubGlobal('fetch',fetcher);
 const data=createWaveformData(domains,'');await data.load({...model,parts:{nodes,lanes:[many],edges:[]}},[many],0,48000,new AbortController(),false);
 expect(fetcher).toHaveBeenCalledTimes(32);expect(domains.waveforms.getSnapshot().errors[many.key]).toContain('32 audio sources');expect(domains.waveforms.getSnapshot().views).toEqual([]);data.destroy();
});
test('full-project waveform pages merge exact native edges without inventing a combined PCM hash',async()=>{
 const domains=createDomains(),requests:{startFrame:number;endFrame:number;bins:number}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));requests.push(query);return {ok:true,json:async()=>({projectHash:'hash',revision:'r',data:{...response(query.startFrame,query.endFrame,query.bins),identity:'sha256:'+String(requests.length).padStart(64,'0')}})};}));
 const data=createWaveformData(domains,''),end=48000*64+1;
 await data.load({...model,durationFrames:end},[lane],0,end,new AbortController(),false);
 const wave=domains.waveforms.getSnapshot().views[0]!.sources[0]!;expect(requests).toHaveLength(2);expect(requests.reduce((sum,q)=>sum+q.bins,0)).toBe(1024);expect(wave.bins).toBe(1024);expect(wave.pcmHash).toBeNull();expect(wave.pages).toHaveLength(2);expect(wave.binFrames).toHaveLength(1025);expect(wave.binFrames![0]).toBe(0);expect(wave.binFrames!.at(-1)).toBe(end);expect(wave.binFrames![requests[0]!.bins]).toBe(requests[0]!.endFrame);expect(Object.isFrozen(wave.binFrames)).toBe(true);
 await data.load({...model,durationFrames:end},[lane],0,end,new AbortController(),false);expect(requests).toHaveLength(2);data.destroy();
});

test('initial waveform work yields to native owner preparation and releases on error, abort and teardown',async()=>{
 const domains=createDomains(),fetcher=vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));return {ok:true,json:async()=>({projectHash:'hash',revision:'r',data:response(query.startFrame,query.endFrame,query.bins)})};});vi.stubGlobal('fetch',fetcher);
 const data=createWaveformData(domains,'');
 const loading=()=>domains.mixView.set({...domains.mixView.getSnapshot(),status:'loading',accepted:null});
 loading();const first=data.load(model,[lane],0,48000,new AbortController(),false);await Promise.resolve();expect(fetcher).not.toHaveBeenCalled();
 domains.mixView.set({...domains.mixView.getSnapshot(),status:'error',error:'Native preparation failed'});await first;expect(fetcher).toHaveBeenCalledTimes(1);
 loading();await data.load(model,[lane],0,48000,new AbortController(),false);expect(fetcher).toHaveBeenCalledTimes(1);
 const controller=new AbortController(),aborted=data.load(model,[lane],48000,96000,controller,false).catch(error=>error.name);controller.abort();expect(await aborted).toBe('AbortError');
 domains.mixView.set({...domains.mixView.getSnapshot(),status:'idle'});await Promise.resolve();expect(fetcher).toHaveBeenCalledTimes(1);
 loading();const detached=data.load(model,[lane],96000,144000,new AbortController(),false);data.destroy();await detached;expect(fetcher).toHaveBeenCalledTimes(1);expect(domains.waveforms.getSnapshot().views).toEqual([]);
});

test('cached waveform lanes publish together while native work preserves partial progress',async()=>{
 const domains=createDomains(),lanes=Array.from({length:10},(_,index)=>({...lane,key:`lane-${index}`}));
 vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({projectHash:'hash',revision:'r',data:response()})})));
 const data=createWaveformData(domains,'');await data.load(model,lanes,0,48000,new AbortController(),false);
 const sizes:number[]=[];const unsubscribe=domains.waveforms.subscribe(()=>sizes.push(domains.waveforms.getSnapshot().views.length));
 await data.load(model,lanes,0,48000,new AbortController(),false);
 expect(sizes).toEqual([0,10]);
 // A cached selected lane must remain available while another source is fetched.
 const other={...source,key:'["graph","other"]',id:'other'},otherLane={...lane,key:other.key,sources:[other.key]};
 let finish!:(value:unknown)=>void;
 vi.stubGlobal('fetch',vi.fn(()=>new Promise(resolve=>{finish=resolve;})));
 const pending=data.load({...model,parts:{...model.parts,nodes:[source,other]}},[lane,otherLane],0,48000,new AbortController(),false);
 expect(domains.waveforms.getSnapshot().views.map(view=>view.lane)).toEqual([lane.key]);
 finish({ok:true,json:async()=>({projectHash:'hash',revision:'r',data:{...response(),sourceId:'other'}})});
 await pending;expect(domains.waveforms.getSnapshot().views).toHaveLength(2);unsubscribe();data.destroy();
});
