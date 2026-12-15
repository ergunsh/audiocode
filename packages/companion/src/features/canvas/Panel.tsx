import {useEffect, useMemo, useRef} from 'react';
import type {CanvasPanel, PanelControl, Values} from '../../../../sdk/src/canvas';
import {same, type Audition} from './audition';
import {panelBindings} from './panel-bindings';

const schemeQuery='(prefers-color-scheme: dark)';

// Read the actual companion palette on each theme change. The CSS build
// may have resolved light-dark() before the variables reach the iframe.
function appearance(frame: HTMLIFrameElement) {
  const style=getComputedStyle(frame);
  const palette=Object.fromEntries(
    ['--paper','--soft','--ink','--dim','--line','--edge','--signal','--active','--wash']
      .map(key=>[key,style.getPropertyValue(key)])
  );
  return {palette,scheme:matchMedia(schemeQuery).matches?'dark':'light'};
}

export function Panel({panel,bind,edit,held,label}:{
  panel:CanvasPanel;bind?:PanelControl['bind'];edit:Pick<Audition,'controls'|'target'|'begin'|'end'|'change'>;held:boolean;label?:string;
}) {
  const scope=useMemo(()=>panelBindings(edit.controls,bind),[edit.controls,bind]);
  const sent=useRef<Values | undefined>(undefined);
  const gesture=useRef(Symbol('panel')).current;
  const frame=useRef<HTMLIFrameElement>(null);
  const channel=useRef<MessagePort | null>(null);
  const loaded=useRef(false);
  const current=useRef({edit,held});
  current.current={edit,held};
  useEffect(()=>{
    if (!channel.current) return;
    const values=scope.read(edit.target);
    if (sent.current && same(sent.current,values)) return;
    sent.current=values;
    channel.current.postMessage({values});
  },[edit.target,scope]);
  useEffect(()=>{
    // Browser theme emulation and system preferences can differ inside an opaque frame.
    const media=matchMedia(schemeQuery);
    const changed=()=>{if(frame.current) channel.current?.postMessage(appearance(frame.current));};
    media.addEventListener('change',changed);
    return ()=>{
      media.removeEventListener('change',changed);
      channel.current?.close();
      channel.current=null;
      current.current.edit.end(gesture);
    };
  },[gesture]);

  return <iframe ref={frame} className="project-panel" title={label && label!==panel.title ? label+' · '+panel.title : panel.title} height={panel.height} sandbox="allow-scripts"
    referrerPolicy="no-referrer" src="/canvas-panel.html" onLoad={event=>{
      // A panel that navigates away cannot reattach to this session.
      if (loaded.current) return;
      loaded.current=true;
      const {port1,port2}=new MessageChannel();
      channel.current=port1;
      port1.onmessage=({data})=>{
        const {edit,held}=current.current;
        if (data?.type==='end') return edit.end(gesture);
        if (held) return;
        if (data?.type==='begin') return edit.begin(gesture);
        if (data?.type!=='change') return;
        const patch=scope.patch(data.patch,edit.target);
        if (patch) edit.change(patch);
      };
      sent.current=scope.read(edit.target);
      event.currentTarget.contentWindow?.postMessage({
        type:'audiocode-panel-v1',html:panel.html,values:sent.current,controls:scope.controls,
        ...appearance(event.currentTarget),
      },'*',[port2]);
    }}/>;
}
