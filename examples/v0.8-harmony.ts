import {NotePattern,beats,bpm,cat,chord,dB,env,ms,norm,notes,pitch,projectContext,standalone,subtractive,voicing} from 'audiocode';

// Nocturne's F-minor progression, expressed as one part and one voice pool.
const pad=subtractive({oscillators:[{wave:'triangle'}],ampEnvelope:env.adsr({
  attack:ms(70),decay:ms(180),sustain:norm(.6),release:ms(200),
})}).voices(8).id('nocturne-pad');
const harmony=NotePattern.from(cat(...['Fm','Db','Ab','Eb'].map((symbol,index)=>
  notes(voicing(chord(symbol,{octave:3}),{
    inversion:[0,1,2,1][index]!,range:[pitch('C3'),pitch('C5')],
  }).pitches,{duration:beats(4),velocity:norm(.8)}),
))).sound(pad).cycles(4).gain(dB(-22)).id('nocturne-harmony');
export default standalone(harmony,{tempo:bpm(88),executionContext:projectContext(import.meta.url)});
