import {NotePattern,arrange,bars,beats,bpm,bus,cat,chord,dB,degrees,env,hz,key,kick808,master,ms,norm,notes,project,projectContext,s,section,subtractive,transition} from 'audiocode';

const pad=subtractive({oscillators:[{wave:'triangle'}],ampEnvelope:env.adsr({
  attack:ms(80),decay:ms(160),sustain:norm(.6),release:ms(400),curve:'linear',
})}).voices(8).id('form-pad');
const harmony=NotePattern.from(cat(...['Fm','Db','Ab','Eb'].map(symbol=>
  notes(chord(symbol,{octave:3}).pitches,{duration:beats(1),velocity:norm(.7)}),
))).sound(pad).gain(dB(-24)).id('form-harmony');
const lead=subtractive({oscillators:[{wave:'saw',level:dB(-12)}],
  filter:{type:'svf12',cutoff:hz(1600),resonance:norm(.12)},glide:ms(100),
  ampEnvelope:env.adsr({attack:ms(10),decay:ms(100),sustain:norm(.5),release:ms(80),curve:'exponential'}),
}).voices(1).id('form-lead');
const melody=degrees('0 2 4 2',{key:key('F','minor'),octave:3,duration:beats(.7),velocity:norm(.8)})
  .sound(lead).gain(dB(-17)).id('form-melody');
const drums=s(kick808().id('form-kick')).pattern('x ~ x ~').gain(dB(-17)).id('form-drums');

const intro=section('intro',{length:bars(1),layers:[harmony],
  transitionIn:transition.fade({duration:bars(.5)}),transitionOut:transition.overlap({duration:beats(1)})});
const main=section('main',{length:bars(1),layers:[harmony,melody,drums],transitionOut:transition.cut()});
const breakdown=section('breakdown',{length:bars(1),layers:[harmony],transitionOut:transition.overlap({duration:beats(1)})});
const changedReturn=main.repeat(1,{variations:[value=>value.withoutLayer('form-melody')]});
const outro=section('outro',{length:bars(1),layers:[harmony,melody],transitionOut:transition.fade({duration:bars(1)})});
const song=arrange(intro,main.repeat(2),breakdown,changedReturn,outro).id('section-form');
export default project({arrangement:song,tempo:bpm(100),
  master:master({input:bus({id:'music',input:song})}),executionContext:projectContext(import.meta.url)});
