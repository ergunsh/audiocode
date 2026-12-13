import {expect,test} from 'vitest';
import type {Arrangement} from '@/data/arrangement';
import {readSignal} from './signals';

test('Canvas plots reject stale identity, the wrong sound or range and malformed series',()=>{
  const model={projectHash:'hash',revision:'take1'} as Arrangement;
  const query={kind:'bus',source:'keys',startFrame:0,endFrame:24000};
  const data={...query,min:Array(256).fill(-.2),max:Array(256).fill(.25),
    rms:Array(256).fill(.1),spectrum:Array(64).fill(-50)};
  const body={ok:true,revision:model.revision,projectHash:model.projectHash,data};
  expect(readSignal(body,model,query).rms).toEqual(data.rms);
  for(const patch of [{ok:false},{revision:'take2'},{projectHash:'other'}]){
    expect(()=>readSignal({...body,...patch},model,query)).toThrow();
  }
  for(const patch of [{kind:'pattern'},{source:'kick'},{endFrame:36000},{startFrame:1},
    {min:[0]},{rms:Array(256).fill(NaN)},{spectrum:Array(64).fill(10)}]){
    expect(()=>readSignal({...body,data:{...data,...patch}},model,query)).toThrow();
  }
});
