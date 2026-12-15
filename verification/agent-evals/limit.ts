import {
  arrange, beats, bpm, bus, delayFx, kick808, master, ms, norm, project,
  projectContext, reverb, s, section,
} from 'audiocode';

export const songTitle = 'Long Shadows';
const part = s(kick808()).pattern('x ~ ~ ~').id('part');
const arrangement = arrange(section('loop', {length:beats(16), layers:[part]}));
export default project({tempo:bpm(120), arrangement, master:master({
  input:bus({id:'main', input:arrangement, chain:[
    delayFx({time:ms(23000), feedback:norm(.25), mix:norm(.3), maxTail:ms(30000)}),
  ]}),
  chain:[reverb({size:norm(.7), predelay:ms(23000), decay:ms(1200), damping:norm(.5), mix:norm(.2), maxTail:ms(30000)})],
}), executionContext:projectContext(import.meta.url)});
