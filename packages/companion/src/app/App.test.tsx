import { StrictMode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, expect, test, vi } from 'vitest';
import { formatTime } from '../features/transport/TransportControls';
import { App } from './App';
import { createDomains } from '../state/domains';
import { playbackProfiles, validateState } from '../data/contract';
import type { Transport, TransportSnapshot } from '../transport/scheduler.js';
const authored = validateState({protocol:'excerpt-player-v23',projectPath:'/workspace/song.ts',projectHash:'hash',revision:'revision-1',generation:1,durationSeconds:12,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,buildStatus:'ready',renderStatus:'idle',semanticNoop:false,buildError:null});
beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = vi.fn();
  window.HTMLElement.prototype.releasePointerCapture = vi.fn();
  globalThis.ResizeObserver = class {observe() {} unobserve() {} disconnect() {}};
});
function fixture() {
  const domains = createDomains(); domains.acceptAuthored(authored);
  domains.acknowledgeListening({session:'s',project:authored.projectPath,listener:'l',generation:2,adjustments:{piano:{trimDb:-3,mute:false,solo:true}}});
  const listeners = new Set<() => void>();
  let snapshot: TransportSnapshot = {status:{kind:'ready',label:'Playing',detail:'Native audio'},playing:true,position:3,duration:12,revision:'revision-1',requestedRevision:'revision-1',projectPath:authored.projectPath,buildStatus:'ready',mode:'interactive',loop:null,ready:true,sampleRate:48000,clientId:'l',transportEpoch:3,takeId:'take'};
  const transport: Transport = {ready:Promise.resolve(),getSnapshot:()=>snapshot,subscribe:listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};},currentTime:()=>snapshot.position,play:vi.fn(async()=>{}),pause:vi.fn(),seek:vi.fn(async()=>{}),replay:vi.fn(async()=>{}),setLoop:vi.fn(),rebuild:vi.fn(async()=>{}),destroy:vi.fn(async()=>{})};
  return {domains,transport,listeners,update:(patch:Partial<TransportSnapshot>)=>{snapshot={...snapshot,...patch};for(const listener of listeners)listener();}};
}
test('Strict Mode presentation remount and sidebar preferences preserve listening and transport ownership',async()=>{
  const f=fixture(), user=userEvent.setup();
  const mix=f.domains.listening.getSnapshot(), composition=f.domains.authored.getSnapshot();
  const view=render(<StrictMode><App domains={f.domains} transport={f.transport}/></StrictMode>);
  expect(f.listeners.size).toBe(1);
  await user.click(screen.getByRole('button',{name:'Collapse sidebar'}));
  expect(screen.getByRole('button',{name:'Expand sidebar'})).toBeVisible();
  expect(screen.queryByRole('combobox',{name:'Color theme'})).toBeNull();
  expect(f.domains.authored.getSnapshot()).toBe(composition);
  expect(f.domains.listening.getSnapshot()).toBe(mix);
  expect(f.transport.play).not.toHaveBeenCalled(); expect(f.transport.seek).not.toHaveBeenCalled();
  expect(f.transport.destroy).not.toHaveBeenCalled();
  view.unmount(); expect(f.listeners.size).toBe(0);
  render(<StrictMode><App domains={f.domains} transport={f.transport}/></StrictMode>);
  expect(f.listeners.size).toBe(1); expect(screen.getByRole('button',{name:'Pause'})).toBeVisible();
  expect(screen.getByText('00:03.00')).toBeVisible();
  expect(f.transport.destroy).not.toHaveBeenCalled();
});
test('keyboard activates pause and retry; loading disables playback and errors remain visible',async()=>{
  const f=fixture(),user=userEvent.setup();
  f.update({ready:false,status:{kind:'busy',label:'Connecting',detail:'Opening project'}});
  const view=render(<App domains={f.domains} transport={f.transport}/>);
  expect(screen.getByRole('button',{name:'Pause'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'Replay audition'})).toBeDisabled();
  view.unmount();
  f.update({ready:true,status:{kind:'error',label:'Build failed',detail:'Syntax error · revision-1 remains playable'}});
  render(<App domains={f.domains} transport={f.transport}/>);
  expect(screen.getByRole('status')).toHaveTextContent('Syntax error');
  screen.getByRole('button',{name:'Pause'}).focus();await user.keyboard('{Enter}');expect(f.transport.pause).toHaveBeenCalledOnce();
  await user.click(screen.getByLabelText('Playback options'));
  screen.getByRole('button',{name:'Replay audition'}).focus();await user.keyboard('{Enter}');expect(f.transport.replay).toHaveBeenCalledOnce();expect(f.transport.seek).not.toHaveBeenCalled();
  screen.getByRole('button',{name:'Rebuild project'}).focus();await user.keyboard('{Enter}');expect(f.transport.rebuild).toHaveBeenCalledOnce();
});
test('acknowledged reset and session teardown do not change preferences or authored data',()=>{
  const f=fixture();f.domains.setPreferences({sidebarOpen:false});
  const preferences=f.domains.preferences.getSnapshot(), composition=f.domains.authored.getSnapshot();
  f.domains.acknowledgeListening({session:'s',project:authored.projectPath,listener:'l',generation:3,adjustments:{}});
  expect(f.domains.listening.getSnapshot()?.adjustments).toEqual({});
  expect(f.domains.preferences.getSnapshot()).toBe(preferences);expect(f.domains.authored.getSnapshot()).toBe(composition);
  f.domains.endSession();expect(f.domains.listening.getSnapshot()).toBeNull();expect(f.domains.preferences.getSnapshot()).toBe(preferences);
});
test('boundary rejects malformed state and browser storage cannot restore listening experiments',()=>{
  expect(()=>validateState({...authored,durationSeconds:Infinity})).toThrow();
  expect(()=>validateState({...authored,buildError:{message:12}})).toThrow();
  const domains=createDomains({getItem:()=>JSON.stringify({theme:'paper',sidebarOpen:false,listening:{generation:9}}),setItem:vi.fn()});
  expect(domains.preferences.getSnapshot()).not.toHaveProperty('theme');expect(domains.listening.getSnapshot()).toBeNull();expect(domains.authored.getSnapshot()).toBeNull();
});

test('workspace sidebar exposes actual relative filenames and keyboard selection independently of playback',async()=>{
  const f=fixture(),user=userEvent.setup(),selectProject=vi.fn(async()=>{});
  f.domains.workspace.set({protocol:'workspace-v1',session:'s',root:'/workspace',selected:'a'.repeat(32),generation:1,status:'ready',error:null,catalogError:null,basePath:null,entries:[{id:'a'.repeat(32),path:'first/project.ts',filename:'project.ts',folder:'first',status:'candidate'},{id:'b'.repeat(32),path:'versions/project.ts',filename:'project.ts',folder:'versions',status:'error',error:{code:'INVALID_PROJECT_EXPORT',message:'Broken source'}}]});
  render(<App domains={f.domains} transport={{...f.transport,selectProject}}/>);
  const target=screen.getByRole('treeitem',{name:'versions/project.ts'});expect(target).toHaveTextContent('Needs attention');target.focus();await user.keyboard('{Enter}');
  expect(selectProject).toHaveBeenCalledWith('b'.repeat(32));expect(f.transport.play).not.toHaveBeenCalled();expect(f.domains.listening.getSnapshot()?.generation).toBe(2);
});

test('listening stability is accessible while paused and cannot interrupt active playback',async()=>{
 const f=fixture(),user=userEvent.setup(),selectListeningPolicy=vi.fn(()=>true);
 f.transport.selectListeningPolicy=selectListeningPolicy;
 const view=render(<App domains={f.domains} transport={f.transport}/>);
 await user.click(screen.getByLabelText('Playback options'));
 expect(screen.getByRole('combobox',{name:'Listening stability'})).toBeDisabled();
 view.unmount();f.update({playing:false});
 render(<App domains={f.domains} transport={f.transport}/>);
 await user.click(screen.getByLabelText('Playback options'));
 const control=screen.getByRole('combobox',{name:'Listening stability'});
 control.focus();await user.keyboard('{Enter}');
 await user.click(screen.getByRole('option',{name:'Stable (350 ms)'}));
 expect(selectListeningPolicy).toHaveBeenCalledWith('stable');
 expect(f.transport.play).not.toHaveBeenCalled();expect(f.transport.seek).not.toHaveBeenCalled();
 expect(f.domains.authored.getSnapshot()).toBe(authored);
});

test('folder tree supports collapse, arrow navigation and keyboard sidebar resizing',async()=>{
 const f=fixture(),user=userEvent.setup(),selectProject=vi.fn(async()=>{});
 f.domains.workspace.set({protocol:'workspace-v1',session:'s',root:'/workspace',selected:'a',generation:1,status:'ready',error:null,catalogError:null,basePath:null,entries:[{id:'a',path:'albums/one/song.ts',filename:'song.ts',folder:'albums/one',status:'candidate'},{id:'b',path:'albums/two/song.ts',filename:'song.ts',folder:'albums/two',status:'candidate'}]});
 render(<App domains={f.domains} transport={{...f.transport,selectProject}}/>);
 const folder=screen.getByRole('treeitem',{name:'albums'});folder.focus();await user.keyboard('{ArrowLeft}');
 expect(folder).toHaveAttribute('aria-expanded','false');expect(screen.queryByRole('treeitem',{name:'albums/one/song.ts'})).toBeNull();
 await user.keyboard('{ArrowRight}{ArrowRight}');expect(screen.getByRole('treeitem',{name:'one'})).toHaveFocus();
 await user.keyboard('{ArrowRight}{Enter}');expect(selectProject).toHaveBeenCalledWith('a');
 const resize=screen.getByRole('separator',{name:'Resize projects sidebar'});resize.focus();await user.keyboard('{ArrowRight}');
 expect(f.domains.preferences.getSnapshot().sidebarWidth).toBe(236);
 await user.keyboard('{End}');expect(resize).toHaveAttribute('aria-valuenow','480');
 expect(f.transport.play).not.toHaveBeenCalled();
});

test('Space toggles transport once, ignores repeat/editors and leaves button activation native',async()=>{
 const f=fixture(),user=userEvent.setup();const view=render(<StrictMode><App domains={f.domains} transport={f.transport}/></StrictMode>);
 expect(fireEvent.keyDown(document.body,{key:' ',code:'Space'})).toBe(false);expect(f.transport.pause).toHaveBeenCalledTimes(1);
 fireEvent.keyDown(document.body,{key:' ',code:'Space',repeat:true});expect(f.transport.pause).toHaveBeenCalledTimes(1);
 act(()=>f.update({playing:false}));fireEvent.keyDown(document.body,{key:' ',code:'Space'});expect(f.transport.play).toHaveBeenCalledTimes(1);
 const input=document.createElement('input');document.body.append(input);expect(fireEvent.keyDown(input,{key:' ',code:'Space'})).toBe(true);input.remove();
 fireEvent.keyDown(document.body,{key:' ',code:'Space',ctrlKey:true});expect(f.transport.play).toHaveBeenCalledTimes(1);
 screen.getByRole('button',{name:'Play'}).focus();await user.keyboard(' ');expect(f.transport.play).toHaveBeenCalledTimes(2);
 act(()=>f.update({ready:false}));fireEvent.keyDown(document.body,{key:' ',code:'Space'});expect(f.transport.play).toHaveBeenCalledTimes(2);
 view.unmount();expect(fireEvent.keyDown(document.body,{key:' ',code:'Space'})).toBe(true);
});

test('Playback options close on Escape and outside interaction without resuming audio',async()=>{
  const f=fixture(), user=userEvent.setup();
  render(<App domains={f.domains} transport={f.transport}/>);
  const toggle=screen.getByLabelText('Playback options');
  await user.click(toggle);
  expect(toggle.parentElement).toHaveAttribute('open');
  await user.keyboard('{Escape}');
  expect(toggle.parentElement).not.toHaveAttribute('open');
  expect(toggle).toHaveFocus();
  await user.click(toggle);
  await user.click(screen.getByRole('heading',{level:1}));
  expect(toggle.parentElement).not.toHaveAttribute('open');
  expect(f.transport.play).not.toHaveBeenCalled();
});
test('transport time carries a rounded second across the minute',()=>{
  expect(formatTime(59.999)).toEqual('01:00.00');
});

test('switching song views closes Preview and preserves the player and current controls',async()=>{
  const f=fixture(), user=userEvent.setup();
  const initial={tone:1};
  f.domains.acceptAuthored({...authored,songTitle:'Night Shift',canvas:{
    session:'session-1',sourceHash:'hash',initial,values:initial,kept:{},
    controls:[{type:'Choice',kind:'bus',id:'keys',label:'Keys',title:'Choose the keys',key:'tone',options:['Soft','Bright']}]
  }});
  const view=render(<App domains={f.domains} transport={f.transport}/>);
  const question={name:'Choose the keys'};
  expect(await screen.findByRole('heading',question)).toBeVisible();
  const player=screen.getByRole('button',{name:'Pause'});
  const parts=screen.getByRole('button',{name:'Preview'});
  expect(parts).toHaveAttribute('aria-expanded','false');
  await user.keyboard('c');
  expect(parts).toHaveAttribute('aria-expanded','true');
  await user.click(screen.getByRole('button',{name:'Arrangement'}));
  expect(parts).toHaveAttribute('aria-expanded','false');
  expect(screen.getByRole('button',{name:'Pause'})).toBe(player);
  await user.click(screen.getByRole('button',{name:'Canvas'}));
  expect(screen.getByRole('heading',question)).toBeVisible();
  expect(screen.getByRole('button',{name:'Pause'})).toBe(player);
  expect(f.transport.pause).not.toHaveBeenCalled();
  expect(f.transport.seek).not.toHaveBeenCalled();
  view.unmount();
});

test('mix reset only appears beside Arrangement when adjusted, preserving History and playback',async({onTestFinished})=>{
  const f=fixture(), user=userEvent.setup();
  const context=vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null);
  onTestFinished(()=>context.mockRestore());
  f.domains.acceptAuthored({...authored,songTitle:'Night Shift',canvas:{
    session:'session-1',sourceHash:'hash',initial:{},values:{},kept:{},controls:[],
    variations:[{number:1,receipt:'66666666-0000-0000-0000-aaaaaaaaaaaa',values:{}}]
  }});
  const node={kind:'bus' as const,id:'bass',key:'["bus","bass"]',origins:[],audiblePath:true,directToMaster:true};
  f.domains.arrangement.set({status:'ready',value:{projectPath:authored.projectPath,projectHash:'hash',
    generation:1,revision:'revision-1',durationFrames:576000,sampleRate:48000,graphExtentFromPreparedPlan:false,
    parts:{nodes:[node],edges:[],lanes:[{key:node.key,role:'part',sources:[node.key],noteData:'available'}]},spans:[]}});
  const mix={...f.domains.mixView.getSnapshot(),status:'ready' as const};
  f.domains.mixView.set(mix);
  const resetMix=vi.fn(()=>f.domains.mixView.set(mix));
  const view=render(<App domains={f.domains} transport={{...f.transport,resetMix}}/>);
  const history=await screen.findByRole('button',{name:'History'});
  const header=history.closest('header');
  const player=screen.getByLabelText('Playback controls');
  const reset=()=>screen.queryByRole('button',{name:'Hear full mix'});
  await user.click(screen.getByRole('button',{name:'Arrangement'}));
  expect(reset()).toBeNull();
  const lane={kind:'bus' as const,id:'bass',trimDb:-3.5,mute:false,solo:false};
  act(()=>f.domains.mixView.set({...mix,status:'pending',desired:[lane]}));
  const control=screen.getByRole('button',{name:'Hear full mix'});
  expect(screen.getByRole('heading',{name:'Arrangement'}).parentElement).toContainElement(control);
  expect(header).toContainElement(history);
  expect(header).not.toContainElement(control);
  expect(player).not.toContainElement(control);
  act(()=>f.domains.mixView.set({...mix,desired:[{...lane,solo:true},{...lane,id:'piano',solo:true}]}));
  expect(control.title).toContain('Bass, piano soloed');
  expect(screen.getByText('2 soloed')).toBeVisible();
  await user.click(screen.getByRole('button',{name:'Canvas'}));
  expect(reset()).toBeNull();
  await user.click(screen.getByRole('button',{name:'Arrangement'}));
  await user.click(screen.getByRole('button',{name:'Hear full mix'}));
  expect(resetMix).toHaveBeenCalledOnce();
  expect(reset()).toBeNull();
  expect(f.transport.pause).not.toHaveBeenCalled();
  await user.click(history);
  expect(screen.getByRole('region',{name:'Listening history'})).toBeVisible();
  view.unmount();
});

test('clock ticks update the song timer and scrubber without refreshing the editor',async()=>{
  const f=fixture(), initial={tone:1,hits:'0'.repeat(16)};
  f.domains.acceptAuthored({...authored,songTitle:'Night Shift',canvas:{
    session:'session-1',sourceHash:'hash',initial,values:initial,kept:{},
    controls:[
      {type:'Choice',kind:'bus',id:'keys',label:'Keys',title:'Choose the keys',key:'tone',options:['Soft','Bright']},
      {type:'Steps',kind:'bus',id:'tick',label:'Ticks',title:'Choose hits',key:'hits',presets:{Quiet:initial.hits}},
    ],
  }});
  const readMix=vi.fn(f.domains.mixView.getSnapshot);
  const domains={...f.domains,mixView:{...f.domains.mixView,getSnapshot:readMix}};
  const view=render(<App domains={domains} transport={f.transport}/>);
  await screen.findByRole('heading',{name:'Choose the keys'});
  const slider=screen.getByRole('slider',{name:'Song position'});
  expect(screen.getByLabelText('Step 5, off')).toHaveAttribute('data-now');
  readMix.mockClear();
  for(const position of [3.05,3.8,4.1]){
    act(()=>f.update({position,status:{...f.transport.getSnapshot().status}}));
    expect(slider).toHaveAttribute('aria-valuetext',position.toFixed(2)+' seconds');
  }
  expect(screen.getByText('0:04')).toBeVisible();
  expect(screen.getByLabelText('Step 5, off')).not.toHaveAttribute('data-now');
  expect(screen.getByLabelText('Step 6, off')).toHaveAttribute('data-now');
  expect(readMix).not.toHaveBeenCalled();
  act(()=>f.update({playing:false}));
  expect(view.container.querySelector('[data-now]')).toBeNull();
  expect(screen.getByRole('button',{name:'Play'})).toBeVisible();
  expect(readMix).toHaveBeenCalled();
  await userEvent.setup().click(screen.getByLabelText('Playback options'));
  const seek=await screen.findByRole('slider',{name:'Seek position in seconds'});
  act(()=>f.update({position:7.25}));
  expect(seek).toHaveAttribute('aria-valuenow','7.25');
  view.unmount();
  expect(f.listeners.size).toBe(0);
});

test('Canvas keeps live controls available as the buffer grows and only offers retry for a live limit',async()=>{
  const f=fixture(), user=userEvent.setup();
  f.transport.retryLive=vi.fn(async()=>{});
  f.domains.acceptAuthored({...authored,canvas:{
    session:'session-1',sourceHash:'hash',initial:{tone:1},values:{tone:1},kept:{},
    controls:[{type:'Choice',kind:'bus',id:'keys',label:'Keys',title:'Choose the keys',key:'tone',options:['Soft','Bright']}]
  }});
  const view=render(<App domains={f.domains} transport={f.transport}/>);
  await screen.findByRole('heading',{name:'Choose the keys'});
  act(()=>f.update({liveBufferSeconds:.35,processingLeadSeconds:3680/48000}));
  expect(view.container.querySelector('.listening-notice')).toBeNull();
  expect(view.container.querySelector('.composition')).not.toHaveAttribute('inert');
  await user.click(screen.getByLabelText('Playback options'));
  expect(screen.getByText(/Buffer target 350 ms · Processing lead 77 ms/)).toBeVisible();
  expect(screen.queryByRole('button',{name:/rendered/i})).toBeNull();
  expect(screen.queryByLabelText('Playback mode')).toBeNull();
  await user.click(screen.getByLabelText('Playback options'));
  act(()=>f.update({liveLimit:'Live session exceeds the available memory',requestedRevision:'revision-2'}));
  const notice=screen.getByText(/Live playback unavailable for revision-2/);
  expect(notice).toHaveTextContent('available memory');
  expect(notice).toHaveTextContent('The previous take (revision-1) is still selected.');
  expect(screen.queryByRole('button',{name:/rendered/i})).toBeNull();
  await user.click(screen.getByRole('button',{name:'Retry live playback'}));
  expect(f.transport.retryLive).toHaveBeenCalledOnce();
  act(()=>f.update({liveLimit:undefined,requestedRevision:'revision-1'}));
  expect(view.container.querySelector('.listening-notice')).toBeNull();
});

test.each(['Song overview','Custom layout'])('%s keeps its layout when note data is available',async heading=>{
  const {domains,transport}=fixture();
  domains.workspace.set({protocol:'workspace-v1',session:'s',root:'/workspace',selected:'a',songId:'a',
    generation:1,status:'ready',error:null,catalogError:null,basePath:null,entries:[]});
  const nodes=['hats','lead','sample'].map(id=>({kind:'pattern' as const,id,key:JSON.stringify(['pattern',id]),
    origins:[],audiblePath:true,directToMaster:true}));
  const identity={projectPath:authored.projectPath,generation:1,revision:'revision-1',sampleRate:48000};
  domains.arrangement.set({status:'ready',value:{...identity,projectHash:'hash',durationFrames:576000,
    graphExtentFromPreparedPlan:false,spans:[],parts:{nodes,edges:[],lanes:nodes.map(n=>({
      key:n.key,role:'part',sources:[n.key],noteData:n.id==='sample'?'unavailable':'available',
    }))}}});
  const zero={numerator:'0',denominator:'1'};
  domains.notePreviews.set({errors:{},views:nodes.slice(0,2).map((node,i)=>({...identity,lane:node.key,start:0,end:576000,
    unavailableSources:[],notes:[{sourceId:node.id,occurrenceId:'one',instrumentId:node.id,midi:60+i,
      frequencyHz:261.626,velocity:.8,onsetFrame:0,gateEndFrame:24000,sectionCutFrame:null,
      onsetBeats:zero,gateEndBeats:{...zero,numerator:'1'},onsetBars:zero}]}))});
  if(heading==='Custom layout'){
    const initial={tone:1};
    domains.acceptAuthored({...authored,canvas:{
      session:'session-1',sourceHash:'hash',initial,values:initial,kept:{},layout:'tone',
      controls:[{type:'Choice',id:'tone',label:'Tone',title:heading,key:'tone',options:['Soft','Bright']}],
    }});
  }
  const {container}=render(<App domains={domains} transport={transport}/>);
  expect(await screen.findByRole('heading',{name:heading})).toBeVisible();
  expect(container.querySelector('.score-preview')).toBeNull();
  expect(screen.queryByRole('combobox',{name:'Piano roll part'})).toBeNull();
  expect(domains.canvasOverview.getSnapshot()).toBe(false);
});
