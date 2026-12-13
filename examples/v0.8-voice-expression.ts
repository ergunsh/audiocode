import {NotePattern,beats,bpm,cat,chord,dB,degrees,env,hz,key,ms,norm,notes,pitch,projectContext,standalone,subtractive,voicing} from 'audiocode';

// A retriggering mono melody over the same one-pool Nocturne progression.
const lead=subtractive({oscillators:[{wave:'saw',level:dB(-10)},{wave:'sine',octave:-1,level:dB(-15)}],
  filter:{type:'svf12',cutoff:hz(1800),resonance:norm(.15)},glide:ms(180),
  ampEnvelope:env.adsr({attack:ms(12),decay:ms(120),sustain:norm(.55),release:ms(90),curve:'exponential'}),
}).voices(1).id('mono-lead');
const melody=degrees('0 2 4 6 4 2 -1 0',{key:key('F','minor'),octave:3,duration:beats(.7),velocity:norm(.8)})
  .sound(lead).cycles(4).gain(dB(-12)).id('gliding-phrase');
const pad=subtractive({oscillators:[{wave:'triangle'}],ampEnvelope:env.adsr({
  attack:ms(70),decay:ms(180),sustain:norm(.6),release:ms(200),curve:'linear',
})}).voices(8).id('expression-pad');
const harmony=NotePattern.from(cat(...['Fm','Db','Ab','Eb'].map(symbol=>
  notes(voicing(chord(symbol,{octave:3}),{range:[pitch('C3'),pitch('C5')]}).pitches,{duration:beats(4),velocity:norm(.8)}),
))).sound(pad).cycles(4).gain(dB(-25)).id('expression-harmony');
export default standalone([melody,harmony],{tempo:bpm(88),executionContext:projectContext(import.meta.url)});
