import {useVariations} from '@/features/canvas/audition';
import type {CanvasSpec} from '../../../sdk/src/canvas';
import {events} from './fixtures';
import {controls} from './elements';
import {Preview} from './Preview';

const {Steps,Knobs} = controls;
const spec:CanvasSpec = {
  controls:[
    {type:'PianoRoll',id:'keys',label:'Electric piano',title:'Electric piano',key:'notes',bars:2},
    Steps.control,Knobs.control,
  ],
  initial:{notes:JSON.stringify(events),...Steps.initial,...Knobs.initial},
  layout:{type:'Stack',children:['keys',{type:'Row',children:['hats','delay']}]},
};

export function ScorePreview({animate}:{animate:boolean}) {
  const history=useVariations(spec.initial);
  return <div className="score-layout">
    <Preview spec={spec} animate={animate} values={history.target} change={history.change} history={history}/>
  </div>;
}
