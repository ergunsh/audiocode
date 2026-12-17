import {fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import {useState} from 'react';
import {soundLabel,validHistory,type CanvasHistoryItem,type CanvasSnapshot} from '../../../../sdk/src/canvas';
import {playbackProfiles,type DevState} from '@/data/contract';
import {useAudition} from './audition';
import {History} from './History';
import {Surface} from './Surface';

const id='66666666-0000-0000-0000-aaaaaaaaaaaa';
const earlier:CanvasHistoryItem={id,round:1,take:1,variation:1,label:'Rolling'};
const canvas:CanvasSnapshot={
  session:'session',sourceHash:'identity',kept:{color:2},initial:{color:0},values:{color:0},
  controls:[{id:'color',label:'Keys',title:'Background',type:'Choice',key:'color',options:['Bare','Muted','Taps']}],
  variations:[{number:1,receipt:id,values:{color:1}},{number:2,receipt:'77777777-0000-0000-0000-aaaaaaaaaaaa',values:{color:2}}],
};

test('a stale preset name cannot hide a change on another axis',()=>{
  const spec={...canvas,initial:{color:0,depth:0},layout:{type:'Button',label:'Soft',patch:{color:1}} as const,
    controls:[...canvas.controls,{id:'fx',label:'FX',title:'FX',type:'Choice' as const,key:'depth',options:['Dry','Echo']}]};
  expect(soundLabel(spec,{color:1,depth:0})).toBe('Soft');
  expect(soundLabel(spec,{color:1,depth:1})).toBe('Muted · Echo');
  expect(validHistory([earlier],id)).toBe(true);
  for(const rows of [[earlier,earlier],[{...earlier,label:''}],[{...earlier,project:{}}],[{...earlier,round:0}],
    Array.from({length:13},(_,i)=>({...earlier,id:i.toString(16)+id.slice(1)}))])expect(validHistory(rows,id)).toBe(false);
  expect(validHistory([earlier],'stale')).toBe(false);
});

test('one visible save, older versions in History, return to draft with undo intact',async()=>{
  const calls:unknown[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
    calls.push(JSON.parse(String(options.body)));
    return {ok:true,json:async()=>({ok:true})};
  }));
  function Session({source}:{source:DevState}) {
    const [history,set]=useState(false);
    const edit=useAudition('',source,true);
    return history?<History edit={edit} source={source} close={()=>set(false)}/>:<>
      <button onClick={()=>set(true)}>History</button>
      <Surface edit={edit} snapshot={source.canvas!} blocked={false} held={false} step={0}/>
    </>;
  }
  const state:DevState={canvas,canvasHistory:[earlier],generation:1,buildStatus:'ready',
    protocol:'excerpt-player-v23',projectPath:'/song.ts',projectHash:'hash',revision:'r1',
    durationSeconds:20,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,
    renderStatus:'idle',semanticNoop:false,buildError:null};
  const click=(name:string|RegExp)=>fireEvent.click(screen.getByRole('button',{name}));
  try {
    const {rerender}=render(<Session source={state}/>);
    const bar=within(screen.getByRole('group',{name:'Variations'}));
    expect(bar.queryByText('Variation 1')).toBeNull();
    expect(bar.getByText('Variation 2')).toBeVisible();
    click(/Muted/);
    const revised={...state,generation:2,canvas:{...canvas,values:{color:1}}};
    rerender(<Session source={revised}/>);
    click('History');
    expect(screen.getByText('Variation 2')).toBeVisible();
    click(/Rolling/);
    await waitFor(()=>expect(calls).toEqual([{action:'history',generation:2,id}]));
    rerender(<Session source={{...revised,generation:3,comparing:true,historyId:id}}/>);
    expect(screen.queryByRole('button',{name:'Save variation'})).toBeNull();
    click('Back to current');
    await waitFor(()=>expect(calls.at(-1)).toEqual({action:'current',generation:3}));
    rerender(<Session source={{...revised,generation:4}}/>);
    expect(screen.getByRole('button',{name:/Muted/})).toHaveAttribute('aria-pressed','true');
    click('Undo');
    expect(screen.getByRole('button',{name:/Bare/})).toHaveAttribute('aria-pressed','true');
    click('Redo');
    expect(screen.getByRole('button',{name:/Muted/})).toHaveAttribute('aria-pressed','true');
  } finally {vi.unstubAllGlobals();}
});
