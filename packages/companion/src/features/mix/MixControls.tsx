import {useSyncExternalStore} from 'react';
import {RotateCcw} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Slider} from '@/components/ui/slider';
import {Toggle} from '@/components/ui/toggle';
import {mixKey} from '@/data/mix';
import {ChannelMeter} from './ChannelMeter';
import type {PartNode} from '@/data/arrangement';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
export function MixStatus({domains,transport}:{domains:Domains;transport:Transport}) {
  const state=useSyncExternalStore(domains.mixView.subscribe,domains.mixView.getSnapshot);
  const enabled=!!transport.resetMix&&['ready','pending'].includes(state.status);
  return <div className="mix-status"><div aria-live="polite"><strong>Listening mix</strong><span>{state.status==='idle'?'Use Interactive playback on a ready project':state.status==='suspended'?'Previous revision mix · waiting for a valid build':state.status==='loading'?'Restoring mix…':state.status==='pending'?'Applying changes…':state.status==='error'?state.error:state.accepted?.mixState.adjustments.length?`${state.accepted.mixState.adjustments.length} adjustment${state.accepted.mixState.adjustments.length===1?'':'s'} active`:'Authored mix'}</span>{!!state.accepted?.removedMixTargets.length&&<small>{state.accepted.removedMixTargets.map(row=>`${row.kind} ${row.id}: ${row.reason}`).join(' · ')}</small>}</div>{state.status==='error'&&<Button variant="outline" size="sm" onClick={()=>transport.refreshMix?.()}>Retry mix</Button>}<Button variant="outline" size="sm" disabled={!enabled||!state.desired.length} onClick={()=>transport.resetMix?.()}><RotateCcw/>Reset mix</Button></div>;
}
export function PartMix({node,label,domains,transport,compact=false,selected=false}:{node:PartNode;label:string;domains:Domains;transport:Transport;compact?:boolean;selected?:boolean}) {
  const state=useSyncExternalStore(domains.mixView.subscribe,domains.mixView.getSnapshot);
  if(node.kind==='master')return null;
  const target={kind:node.kind,id:node.id};
  const value=state.desired.find(row=>mixKey(row)===mixKey(target))??{trimDb:0,mute:false,solo:false};
  const enabled=!!transport.setMix&&['ready','pending'].includes(state.status);
  return <div className={`${compact?'lane-mix':''} ${!compact||selected?'part-mix':''}`.trim()} role="group" aria-busy={state.status==='pending'} aria-label={`${compact?'Lane':'Selected part'} listening controls for ${label}`}>
    <label className={compact?'lane-trim':'trim-control'} title="Double-click to reset to 0 dB"
      onDoubleClick={()=>{if(enabled)transport.setMix?.(target,{trimDb:0});}}>
      {!compact&&<span>Relative gain</span>}<Slider aria-label={`${compact&&!selected?'Lane gain':'Relative gain'} for ${label}`} aria-valuetext={`${value.trimDb} decibels relative to authored gain`} min={-24} max={12} step={.5} value={[value.trimDb]} disabled={!enabled} onValueChange={values=>transport.setMix?.(target,{trimDb:values[0]!})}/><output>{value.trimDb>0?'+':''}{value.trimDb.toFixed(1)}{compact?'':' dB'}</output>
    </label>
    <div className="mix-buttons">
    <Toggle size="sm" pressed={value.mute} disabled={!enabled} aria-label={`Mute ${label}`} onPressedChange={mute=>transport.setMix?.(target,{mute})}>M</Toggle>
    <Toggle size="sm" pressed={value.solo} disabled={!enabled} aria-label={`Solo ${label}`} onPressedChange={solo=>transport.setMix?.(target,{solo})}>S</Toggle></div>
    {compact&&<ChannelMeter target={node.key} label={label}/>}
  </div>;
}
