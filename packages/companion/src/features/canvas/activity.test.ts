import {afterEach, expect, test, vi} from 'vitest';
import {act, renderHook} from '@testing-library/react';
import {playbackProfiles, validateWorkspace, type DevState, type WorkspaceState} from '@/data/contract';
import {useSongActivity} from './activity';

const song: DevState = {protocol:'excerpt-player-v23',projectPath:'/project.ts',projectHash:'hash',take:1,
  generation:1,revision:'r1',durationSeconds:4,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,
  buildStatus:'ready',renderStatus:'idle',semanticNoop:false,buildError:null};
type Props = {source:DevState; progress?:WorkspaceState['progress']; playable:boolean};
const mount = (initialProps:Props) => renderHook(
  ({source,progress,playable}:Props)=>useSongActivity(source,progress,playable), {initialProps});
afterEach(()=>vi.useRealTimers());

test('active messages leave the trailing ellipsis to the animated dots',()=>{
  const props={source:song,playable:true};
  const progress={phase:'working' as const,expiresAt:Date.now()+120000};
  const {result,rerender}=mount({...props,progress});
  expect(result.current?.detail).toBe('Working on the next take');
  for(const message of ['Adding bass…','Adding bass...','Adding bass']) {
    rerender({...props,progress:{...progress,message}});
    expect(result.current?.detail).toBe('Adding bass');
  }
  rerender({...props,source:{...song,buildStatus:'building'}});
  expect(result.current?.detail).toBe('Preparing the next take');
});

test('working expires offline and a newer milestone replaces the old timer',()=>{
  vi.useFakeTimers();
  const props={source:song,playable:true};
  const {result,rerender}=mount({...props,progress:{phase:'working',expiresAt:Date.now()+120000}});
  expect(result.current?.label).toBe('Working');
  act(()=>vi.advanceTimersByTime(60000));
  rerender({...props,progress:{phase:'working',message:'Adding bass',expiresAt:Date.now()+120000}});
  act(()=>vi.advanceTimersByTime(60000));
  expect(result.current?.detail).toBe('Adding bass');
  act(()=>vi.advanceTimersByTime(60000));
  expect(result.current).toBeNull();
});

test('updates wait for the adopted take and ignore auditions, failed and held saves',()=>{
  vi.useFakeTimers();
  const next={...song,generation:2,revision:'r2',take:2,takeNote:'Listen to the hats.'};
  const {result,rerender}=mount({source:song,playable:true});
  expect(result.current).toBeNull();
  rerender({source:{...song,generation:2,revision:'audition'},playable:true});
  expect(result.current).toBeNull();
  rerender({source:{...song,buildStatus:'building'},playable:true});
  expect(result.current?.label).toBe('Updating');
  for(const source of [{...song,buildStatus:'error' as const},{...song,comparing:true},{...song,incoming:''}]){
    rerender({source,playable:true,progress:{phase:'ready',expiresAt:Date.now()+120000}});
    expect(result.current).toBeNull();
  }
  rerender({source:next,playable:false});
  expect(result.current?.label).toBe('Updating');
  rerender({source:next,playable:true});
  expect(result.current).toEqual({label:'Updated',detail:next.takeNote});
  act(()=>vi.advanceTimersByTime(10000));
  expect(result.current).toBeNull();
  rerender({source:next,playable:true,progress:{phase:'ready',expiresAt:Date.now()+120000}});
  expect(result.current?.detail).toContain('Ready for feedback.');
});

test('Ready and Updated stay visible when the same take is auditioned',()=>{
  vi.useFakeTimers();
  const progress={phase:'ready' as const,expiresAt:Date.now()+120000};
  const {result,rerender}=mount({source:song,progress,playable:false});
  expect(result.current).toBeNull();
  rerender({source:song,progress,playable:true});
  const ready=result.current;
  expect(ready?.label).toBe('Ready');
  const knob={...song,generation:2,revision:'knob'};
  rerender({source:knob,progress,playable:false});
  expect(result.current).toEqual(ready);
  rerender({source:knob,progress,playable:true});
  expect(result.current).toEqual(ready);

  const next={...song,take:2,generation:3,revision:'r2',takeNote:'New bass.'};
  rerender({source:next,playable:false,progress});
  expect(result.current?.label).toBe('Updating');
  rerender({source:next,playable:true});
  expect(result.current?.label).toBe('Updated');
  act(()=>vi.advanceTimersByTime(9000));
  rerender({source:{...next,generation:4,revision:'knob2'},playable:false});
  expect(result.current).toEqual({label:'Updated',detail:'New bass.'});
  act(()=>vi.advanceTimersByTime(1000));
  expect(result.current).toBeNull();
});

test('a late poll cannot flash the previous milestone when the new take arrives',()=>{
  vi.useFakeTimers();
  const progress={phase:'working' as const,message:'Building the drop',expiresAt:Date.now()+120000};
  const {result,rerender}=mount({source:song,progress,playable:true});
  const saving={...song,generation:2,buildStatus:'building' as const};
  const next={...song,generation:2,revision:'r2',take:2,takeNote:'Listen at bar nine.'};
  rerender({source:saving,progress,playable:true});
  expect(result.current?.label).toBe('Updating');
  rerender({source:next,progress,playable:false});
  expect(result.current?.label).toBe('Updating');
  rerender({source:next,progress,playable:true});
  expect(result.current).toEqual({label:'Updated',detail:next.takeNote});
  rerender({source:next,playable:true});
  expect(result.current?.label).toBe('Updated');
  rerender({source:next,progress:{...progress,message:'Balancing the bass',expiresAt:progress.expiresAt+1},playable:true});
  expect(result.current?.label).toBe('Working');
});

test('malformed optional progress is discarded without rejecting the workspace',()=>{
  const workspace={protocol:'workspace-v1',session:'session',root:'/',entries:[],selected:null,
    status:'empty',generation:1,error:null,catalogError:null,basePath:null};
  const valid={phase:'working',message:'Adding bass',expiresAt:Date.now()+120000};
  expect(validateWorkspace({...workspace,progress:valid}).progress).toEqual(valid);
  for(const progress of [null,{...valid,phase:'ready'},{...valid,expiresAt:'later'},{...valid,message:'\n'}]){
    expect(validateWorkspace({...workspace,progress}).progress).toBeUndefined();
  }
});
