import {useEffect,useMemo,useRef,useState,useSyncExternalStore,type CSSProperties} from 'react';
import {FileAudio,Folder,FolderOpen,ChevronRight,ChevronDown} from 'lucide-react';
import {Sidebar,SidebarContent,SidebarHeader} from '@/components/ui/sidebar';
import {Button} from '@/components/ui/button';
import type {Domains} from '@/state/domains';
import type {WorkspaceState} from '@/data/contract';
type Entry=WorkspaceState['entries'][number];
type Node={key:string;name:string;parent:string|null;children:Node[];entry?:Entry};
export function projectTree(entries:readonly Entry[]):Node[]{
 const roots:Node[]=[],folders=new Map<string,Node>();
 for(const entry of entries){let children=roots,parent:string|null=null,path='';
  for(const name of entry.folder.split('/').filter(part=>part&&part!=='.')){
   path=path?`${path}/${name}`:name;let node=folders.get(path);
   if(!node){node={key:`folder:${path}`,name,parent,children:[]};folders.set(path,node);children.push(node);}children=node.children;parent=node.key;
  }
  children.push({key:entry.id,name:entry.filename,parent,children:[],entry});
 }
 const sort=(nodes:Node[])=>{nodes.sort((a,b)=>Number(!!a.entry)-Number(!!b.entry)||a.name.localeCompare(b.name));nodes.forEach(node=>sort(node.children));};sort(roots);return roots;
}
export function ProjectSidebar({domains,onSelect}:{domains:Domains;onSelect?:(id:string)=>void}){
 const preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
 const authored=useSyncExternalStore(domains.authored.subscribe,domains.authored.getSnapshot);
 const workspace=useSyncExternalStore(domains.workspace.subscribe,domains.workspace.getSnapshot);
 const tree=useMemo(()=>projectTree(workspace?.entries??[]),[workspace]);
 const [closed,setClosed]=useState<ReadonlySet<string>>(new Set()),[focus,setFocus]=useState('');
 const [narrow,setNarrow]=useState(()=>window.innerWidth<=650);
 const host=useRef<HTMLDivElement>(null),drag=useRef<{coordinate:number;size:number}|null>(null);
 useEffect(()=>{const resize=()=>setNarrow(window.innerWidth<=650);window.addEventListener('resize',resize);return()=>window.removeEventListener('resize',resize);},[]);
 useEffect(()=>{setClosed(new Set());setFocus('');},[workspace?.root]);
 const visible:{node:Node;level:number;position:number;size:number}[]=[];
 const visit=(nodes:Node[],level:number)=>nodes.forEach((node,index)=>{visible.push({node,level,position:index+1,size:nodes.length});if(!closed.has(node.key))visit(node.children,level+1);});visit(tree,1);
 const toggle=(key:string)=>setClosed(current=>{const next=new Set(current);next.has(key)?next.delete(key):next.add(key);return next;});
 const move=(key:string)=>{setFocus(key);host.current?.querySelectorAll<HTMLButtonElement>('[role=treeitem]').forEach(item=>{if(item.dataset.key===key)item.focus();});};
 const active=visible.some(row=>row.node.key===focus)?focus:visible.find(row=>row.node.key===workspace?.selected)?.node.key??visible[0]?.node.key;
 const size=narrow?preferences.sidebarHeight??120:preferences.sidebarWidth??220;
 const minimum=narrow?80:160,maximum=narrow?320:480;
 const resize=(value:number)=>domains.setPreferences(narrow?{sidebarHeight:value}:{sidebarWidth:value});
 if(!preferences.sidebarOpen)return null;
 return <Sidebar collapsible="none" className="project-sidebar" aria-label="Projects">
  <SidebarHeader className="sidebar-heading"><span className="sidebar-title">Projects <span>{workspace?.entries.length??(authored?1:0)}</span></span></SidebarHeader>
  <SidebarContent ref={host}>
   {workspace?<div role="tree" aria-label="Project folders" className="project-tree">{visible.map(({node,level,position,size:count},index)=><Button key={node.key} variant="ghost" role="treeitem" data-key={node.key} aria-level={level} aria-posinset={position} aria-setsize={count} aria-expanded={node.entry?undefined:!closed.has(node.key)} aria-selected={node.entry?workspace.selected===node.key:undefined} aria-label={node.entry?.path??node.name} tabIndex={active===node.key?0:-1} className={`project-tree-row ${node.entry?'project-entry':''}`} style={{'--tree-indent':`${8+(level-1)*14}px`} as CSSProperties} title={node.entry?.path??node.name} onFocus={()=>setFocus(node.key)} onClick={()=>node.entry?onSelect?.(node.key):toggle(node.key)} onKeyDown={event=>{
    let target:string|undefined;
    if(event.key==='ArrowDown')target=visible[Math.min(visible.length-1,index+1)]?.node.key;
    else if(event.key==='ArrowUp')target=visible[Math.max(0,index-1)]?.node.key;
    else if(event.key==='Home')target=visible[0]?.node.key;
    else if(event.key==='End')target=visible.at(-1)?.node.key;
    else if(event.key==='ArrowRight'&&!node.entry){if(closed.has(node.key))toggle(node.key);else target=node.children[0]?.key;}
    else if(event.key==='ArrowLeft'){if(!node.entry&&!closed.has(node.key))toggle(node.key);else target=node.parent??undefined;}
    else return;event.preventDefault();if(target)move(target);
   }}>{node.entry?<FileAudio/>:<>{closed.has(node.key)?<ChevronRight/>:<ChevronDown/>}{closed.has(node.key)?<Folder/>:<FolderOpen/>}</>}<span><strong>{node.name}</strong>{node.entry?.status==='error'&&<small>Needs attention</small>}</span></Button>)}</div>:<div className="project-entry" title={authored?.projectPath}><FileAudio/><span><strong>{authored?.projectPath.split('/').at(-1)??'Opening project…'}</strong></span></div>}
   {workspace?.entries.length===0&&<p className="empty-catalog">No project entries in this folder.</p>}
  </SidebarContent>
  <div className="sidebar-resize" role="separator" aria-label="Resize projects sidebar" aria-orientation={narrow?'horizontal':'vertical'} aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={size} tabIndex={0} onDoubleClick={()=>resize(narrow?120:220)} onKeyDown={event=>{const decrease=narrow?'ArrowUp':'ArrowLeft',increase=narrow?'ArrowDown':'ArrowRight';if([decrease,increase,'Home','End'].includes(event.key)){event.preventDefault();resize(event.key==='Home'?minimum:event.key==='End'?maximum:size+(event.key===decrease?-16:16));}}} onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.focus();event.currentTarget.setPointerCapture(event.pointerId);drag.current={coordinate:narrow?event.clientY:event.clientX,size};}} onPointerMove={event=>{if(drag.current)resize(drag.current.size+(narrow?event.clientY:event.clientX)-drag.current.coordinate);}} onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}} onLostPointerCapture={()=>{drag.current=null;}}/>
 </Sidebar>;
}
