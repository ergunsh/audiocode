import {expect, test} from 'vitest';
import {keysFor, validSpec, validValues, type Control, type PanelControl} from '../../../../sdk/src/canvas';
import {panelBindings} from './panel-bindings';

const axis=(key:string)=>({key,label:key,low:'dry',high:'wet',unit:'norm',values:[0,.5,1]});
const tape={title:'Oxide',height:160,html:'<main></main>'};
const a:PanelControl={type:'Panel',id:'a',label:'A',...tape,bind:{wear:'left',drift:'speed'}};
const b:PanelControl={...a,id:'b',label:'B',bind:{wear:'right'}};
const owners:Control[]=[
  {type:'Knobs',id:'bank',label:'Bank',title:'Bank',knobs:[axis('left'),axis('right')]},
  {type:'Choice',id:'mode',label:'Mode',title:'Mode',key:'speed',options:['slow','fast']},
];
const controls=[a,...owners,b];
const initial={left:0,right:1,speed:1};
const spec={controls,initial,layout:{type:'Row',children:['a','bank','b','mode']}};

test('a panel is a view, can precede its owners and can share keys with other views',()=>{
  expect(validSpec(spec)).toBe(true);
  expect(validSpec({...spec,panel:tape})).toBe(true);
  expect(validSpec({initial,controls:[...controls,{...a,id:'mirror'}]})).toBe(true);
  expect(validValues(controls,initial)).toBe(true);
  expect(validValues(controls,{...initial,wear:0})).toBe(false);
  expect(validValues(controls,{left:0,right:1},true)).toBe(true);
  expect(validValues(controls,{left:0},true)).toBe(false);
  expect(controls.flatMap(keysFor)).toEqual(['left','right','speed']);
  expect(controls.filter(c=>keysFor(c).includes('left')).map(c=>c.id)).toEqual(['bank']);
});

test('rejects invalid aliases, duplicate targets, panels without owners and malformed layouts',()=>{
  for(const bind of [undefined,[],null,{}, {wear:'missing'},{wear:'a'},{a:'left',b:'left'},
    {'bad key':'left'},{constructor:'left'},JSON.parse('{"__proto__":"left"}'),{wear:42}]){
    expect(validSpec({...spec,controls:[{...a,bind},...owners,b]})).toBe(false);
  }
  for(const bad of [{height:79},{height:721},{html:' '},{html:'x'.repeat(64001)},{extra:1},{id:'bank'}])
    expect(validSpec({...spec,controls:[{...a,...bad},...owners,b]})).toBe(false);
  expect(validSpec({controls:[a],initial:{}})).toBe(false);
  for(const children of [['bank','b','mode'],['a','a','bank','b','mode']])
    expect(validSpec({...spec,layout:{type:'Stack',children}})).toBe(false);
});

test('identical panel code sees only its local names and can only edit declared steps',()=>{
  const left=panelBindings(controls,a.bind),right=panelBindings(controls,b.bind);
  expect(left.read(initial)).toEqual({wear:0,drift:1});
  expect(right.read(initial)).toEqual({wear:1});
  expect(left.controls).toMatchObject([{knobs:[{key:'wear'}]},{key:'drift'}]);
  expect(right.controls).toMatchObject([{knobs:[{key:'wear'}]}]);
  expect(left.patch({wear:.5,drift:0},initial)).toEqual({left:.5,speed:0});
  expect(right.patch({wear:0},initial)).toEqual({right:0});
  for(const input of [null,[],{}, {wear:1,drift:2}, {wear:.2},{wear:1,right:0},{left:1},
    {wear:NaN},{wear:'1'}, {constructor:1}, JSON.parse('{"__proto__":0}')])
    expect(left.patch(input,initial)).toBeUndefined();
  const legacy=panelBindings(controls);
  expect(legacy.controls).toEqual(owners);
  expect(legacy.read(initial)).toEqual(initial);
  expect(legacy.patch({left:.5},initial)).toEqual({left:.5});
});

test('partial pad, multi-select and sequence metadata only include bound fields',()=>{
  const c={title:'Group',label:'Group'};
  const {label:_,...x}=axis('x'), y={...x,key:'y'};
  const scope=panelBindings([
    {...c,id:'xy',type:'Pad',x,y},
    {...c,id:'set',type:'MultiSelect',options:[{key:'kick',label:'Kick'},{key:'hat',label:'Hat'}]},
    {...c,id:'line',type:'Curve',keys:['first','last'],levels:['low','high']},
  ],{tone:'y',mute:'hat',end:'last'});
  expect(scope.controls).toMatchObject([
    {type:'Slider',axis:{key:'tone'}},{options:[{key:'mute'}]},{keys:['end']},
  ]);
  expect(scope.controls[0]).not.toHaveProperty('x');
});

test('a roll binds one bounded clip and validates the whole chord before preview',()=>{
  const roll:Control={type:'PianoRoll',id:'piano',label:'Keys',title:'Keys',key:'notes',bars:2};
  const notes='[[0,4,60,96],[0,4,64,80],[4,2,60,120]]';
  const binding=panelBindings([roll],{clip:'notes'});
  expect(binding.controls).toEqual([{...roll,key:'clip'}]);
  expect(binding.patch({clip:notes},{notes:'[]'})).toEqual({notes});
  expect(validValues([roll],{notes:'[]'})).toBe(true);
  expect(validValues([roll],{notes:'[[31,1,127,127],[0,1,0,1]]'})).toBe(true);
  expect(validSpec({controls:[{...roll,bars:3}],initial:{notes}})).toBe(false);
  for(const clip of ['[','{}','[null]','[[0,1,60]]','[[0,4,60,96],[3,1,60,80]]',
    '[[31,2,60,96]]','[[-1,1,60,96]]','[[0,0,60,96]]','[[0,1,128,96]]','[[0,1,60,0]]',
    '[[0,1,60,128]]','[[0.5,1,60,96]]','[[0,1,"60",96]]',JSON.stringify(Array.from({length:65},(_,i)=>[0,1,i,64]))]){
    expect(binding.patch({clip},{notes})).toBeUndefined();
  }
});
