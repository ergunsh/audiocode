import {keysFor, validValues, type Control, type NativeControl, type PanelControl, type Values} from '../../../../sdk/src/canvas';

type Bind = PanelControl['bind'];

// Keep native steps, labels and units available to a reusable panel without
// exposing another panel's HTML or any keys outside this instance's bindings.
function localControls(controls: readonly Control[], bind?: Bind) {
  const native = controls.filter((c): c is NativeControl => c.type !== 'Panel');
  if (!bind) return native;
  const aliases = new Map(Object.entries(bind).map(([local,key]) => [key,local]));
  const rename = <T extends {readonly key:string}>(field:T) => ({...field,key:aliases.get(field.key)!});
  const visible = (field:{readonly key:string}) => aliases.has(field.key);
  return native.filter(c=>keysFor(c).some(k=>aliases.has(k))).map(c=>{
    switch (c.type) {
      case 'Knobs': return {...c,knobs:c.knobs.filter(visible).map(rename)};
      case 'Pad': {
        if (visible(c.x) && visible(c.y)) return {...c,x:rename(c.x),y:rename(c.y)};
        const {x,y,...rest}=c;
        return {...rest,type:'Slider',axis:rename(visible(x)?x:y)};
      }
      case 'MultiSelect': return {...c,options:c.options.filter(visible).map(rename)};
      case 'Curve':
      case 'PianoRoll': return 'key' in c ? rename(c) : {...c,keys:c.keys.filter(k=>aliases.has(k)).map(k=>aliases.get(k)!)};
      case 'Steps':
      case 'Choice': return rename(c);
      default: return {...c,axis:rename(c.axis)};
    }
  });
}

export function panelBindings(controls: readonly Control[], bind?: Bind) {
  const fields = bind && Object.entries(bind);
  return {
    controls: localControls(controls,bind),
    read(values:Values): Values {
      return fields ? Object.fromEntries(fields.map(([local,key])=>[local,values[key]!])) : values;
    },
    // Validate the entire translated patch before one history edit. Never fall
    // through to a global key if a bound panel sends an unknown local name.
    patch(input: unknown, current:Values): Values | undefined {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return;
      const entries=Object.entries(input);
      if (!entries.length || entries.length>32) return;
      const patch:Record<string,string|number>={};
      for (const [name,value] of entries) {
        if (!Object.hasOwn(bind ?? current,name)) return;
        const key=bind ? bind[name]! : name;
        if (!Object.hasOwn(current,key)) return;
        patch[key]=value;
      }
      if (validValues(controls,{...current,...patch})) return patch;
    },
  };
}
