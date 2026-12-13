import { songName } from '@/data/song';
import { MixStatus } from '@/features/mix/MixControls';
import { ArrangementView } from '@/features/arrangement/ArrangementView';
import { lazy, Suspense, useEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { AudioLines, PanelLeft } from 'lucide-react';

import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ProjectSidebar } from '@/features/workspace/ProjectSidebar';
import { TransportControls } from '@/features/transport/TransportControls';
import type { Domains } from '@/state/domains';
import type { Transport } from '@/transport/scheduler.js';
const Canvas = lazy(()=>import('@/features/canvas/Canvas'));
function Opening({transport}:{transport:Transport}) {
  const {status}=useSyncExternalStore(transport.subscribe,transport.getSnapshot);
  return <main className="song-loading"><AudioLines/>
    {status.kind==='error'?<>
      <h1>Unable to connect</h1>
      <p role="alert">Open a fresh listening link from your agent if this one has expired.</p>
      <button onClick={()=>location.reload()}>Reconnect</button>
      <details><summary>Technical details</summary>{status.detail}</details>
    </>:<p role="status">Opening AudioCode…</p>}
  </main>;
}

export function App({domains, transport}: {domains: Domains; transport: Transport & {selectProject?:(id:string)=>Promise<void>;retryMetadata?:()=>void}}) {
  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      if(event.code!=='Space'&&event.key!==' ')return;
      if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
      if(event.target instanceof Element&&event.target.closest('button,a,input,textarea,select,summary,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="combobox"],[role="menu"],[role="listbox"],[role="dialog"]'))return;
      event.preventDefault();if(event.repeat)return;
      const current=transport.getSnapshot();if(!current.ready)return;
      if(current.playing)transport.pause();else void transport.play();
    };
    document.addEventListener('keydown',keydown);
    return()=>document.removeEventListener('keydown',keydown);
  },[transport]);
  useEffect(()=>{
    // Radix selects open in a portal outside their owning disclosure.
    const opened=()=>document.querySelectorAll<HTMLDetailsElement>('.playback-options[open], .viewport-options[open]');
    const outside=(event:Event)=>{
      if(!(event.target instanceof Element)||event.target.closest('[data-radix-popper-content-wrapper]'))return;
      for(const menu of opened())if(!menu.contains(event.target))menu.open=false;
    };
    const dismiss=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||document.querySelector('[role=listbox]'))return;
      for(const menu of opened()){
        event.preventDefault();
        menu.open=false;
        menu.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('pointerdown',outside);
    document.addEventListener('focusin',outside);
    document.addEventListener('keydown',dismiss,true);
    return()=>{
      document.removeEventListener('pointerdown',outside);
      document.removeEventListener('focusin',outside);
      document.removeEventListener('keydown',dismiss,true);
    };
  },[]);
  const preferences = useSyncExternalStore(domains.preferences.subscribe, domains.preferences.getSnapshot);
  const authored = useSyncExternalStore(domains.authored.subscribe, domains.authored.getSnapshot);
  const workspace = useSyncExternalStore(domains.workspace.subscribe, domains.workspace.getSnapshot);
  const arrangement = useSyncExternalStore(domains.arrangement.subscribe, domains.arrangement.getSnapshot);
  const selected = workspace?.entries.find(entry=>entry.id===workspace.selected);
  const path = selected?.path ?? authored?.projectPath ?? '';
  const filename = path.split('/').at(-1) ?? '';
  const grid = arrangement.status==='ready'&&arrangement.value.grid?.status==='ready'?arrangement.value.grid.value:null;
  const firstBar=grid?.bars[0];
  const rate=arrangement.status==='ready'?arrangement.value.sampleRate:0;
  const firstBeat=firstBar?.beats[0],secondBeat=firstBar?.beats[1];
  const tempo=firstBar&&firstBeat&&secondBeat?60*rate/(secondBeat.frame-firstBeat.frame)*4/firstBar.denominator:null;
  const authoredBars=arrangement.status==='ready'?arrangement.value.spans.filter(span=>span.kind==='section').reduce((end,span)=>Math.max(end,Number(span.endBars.numerator)/Number(span.endBars.denominator)),0):0;
  const song=!!workspace?.songId;
  const lastSong=useRef<{id:string;title:string;path:string}|null>(null);
  const recent=workspace?.songId && lastSong.current?.id===workspace.songId?lastSong.current:null;
  const title=authored?.songTitle || (!path && recent?.title) || (song && !authored && !workspace?.error ? '' : songName(path));
  useEffect(()=>{
    if(workspace?.songId && authored)lastSong.current={id:workspace.songId,title,path};
  },[workspace?.songId,authored,title,path]);
  useEffect(()=>{
    // Embedded hosts own their document title.
    if(workspace)document.title=(title&&(song||authored) ? title+' · ' : '')+'AudioCode';
  },[title,song,!!workspace,!!authored]);
  if(!workspace&&!authored)return <Opening transport={transport}/>;
  const player=authored && (song||authored.canvas) && <Suspense fallback={<div role="status">Opening song…</div>}>
    <Canvas key={path} source={authored} title={title} progress={workspace?.progress}
      base={workspace?.basePath??''} domains={domains} transport={transport} retry={()=>transport.retryMetadata?.()}/>
  </Suspense>;
  if(song || (!workspace && player))return <TooltipProvider>{player||<main className="song-loading">
    <AudioLines/>{title&&<h1>{title}</h1>}
    {workspace?.error||workspace?.catalogError ? <>
      <p role="alert">This song is unavailable. Reconnect when the score is ready.</p>
      <button onClick={()=>void transport.rebuild()}>Reconnect</button>
      <details><summary>Technical details</summary>{path||recent?.path} · {workspace.error?.message??workspace.catalogError?.message}</details>
    </>:<p role="status">Opening song…</p>}
  </main>}</TooltipProvider>;
  return <TooltipProvider><div className="companion-frame">
    <header className="app-chrome">
      <button className="projects-toggle" aria-label={preferences.sidebarOpen?'Collapse sidebar':'Expand sidebar'}
        aria-expanded={preferences.sidebarOpen} title="Projects" onClick={()=>domains.setPreferences({sidebarOpen:!preferences.sidebarOpen})}><PanelLeft/></button>
      <div className="brand"><AudioLines/><strong>audiocode</strong></div>
      <h1 title={path}>{authored?.songTitle || filename || 'Choose a project'}</h1>
    </header>
    <SidebarProvider style={{'--projects-width':`${preferences.sidebarWidth??220}px`,'--projects-height':`${preferences.sidebarHeight??120}px`} as CSSProperties} className={`companion-shell ${preferences.sidebarOpen?'':'projects-collapsed'}`} open={preferences.sidebarOpen} onOpenChange={sidebarOpen => domains.setPreferences({sidebarOpen})}>
    <ProjectSidebar domains={domains} onSelect={id=>void transport.selectProject?.(id)}/>
    {player || <main className="companion-main">
      <TransportControls transport={transport} domains={domains}>
        {firstBar&&<div className="song-facts" aria-label="Initial tempo, meter and score length">
          {tempo!==null&&<span>{Number(tempo.toFixed(1))} BPM</span>}
          <span>{firstBar.numerator}/{firstBar.denominator}</span>
          <span>{authoredBars||grid?.bars.length} {(authoredBars||grid?.bars.length)===1?'bar':'bars'}</span>
        </div>}
        <MixStatus domains={domains} transport={transport}/>
      </TransportControls>
      <ArrangementView domains={domains} transport={transport} retry={()=>transport.retryMetadata?.()}/>
    </main>}
  </SidebarProvider></div></TooltipProvider>;
}