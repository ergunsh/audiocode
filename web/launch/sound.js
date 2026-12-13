// Listening adjustments for the featured part only. Native masters and WAVs
// remain the original Canvas takes. Both the player and scope use this graph.
export const sameSound = (a,b) => Object.keys(a).every(key=>a[key]===b[key]);

// Each lane is rendered at its authored starting balance, including its
// pattern-specific trim. Apply only the knob delta to that recording.
export function balanceGain(key,sound,initial){
  if(!(key in initial))return 1;
  return sound[key]===-60?0:10**((sound[key]-initial[key])/20);
}

// A two-bar, eight-beat gain pattern repeats over the horn passage. A mono
// control buffer shares the stem's audio clock, offset and loop boundaries.
// Only this control signal changes while drawing. Smooth the steps to avoid clicks.
function accents(context,input,track,values,at,offset,loop){
  const gain=context.createGain(), smooth=context.createBiquadFilter();
  gain.gain.value=0;
  smooth.frequency.value=50;
  smooth.Q.value=-6;
  smooth.connect(gain.gain);
  input.connect(gain).connect(context.destination);
  const {start,end}=track.sections[track.focus];
  const keys=track.panel.control.keys;
  const rate=context.sampleRate;
  let previous,modulator;
  function update(sound,time,audible,position){
    if(previous && sameSound(sound,previous))return;
    previous=sound;
    const buffer=context.createBuffer(1,Math.ceil(track.duration*rate),rate);
    const data=buffer.getChannelData(0);
    data.fill(1);
    const beat=60/track.tempo;
    for(let i=0;i<16;i++){
      const level=sound[keys[i%keys.length]];
      data.fill(10**((level-5)*4/20),Math.round((start+i*beat)*rate),Math.round(Math.min(end,start+(i+1)*beat)*rate));
    }
    modulator?.stop(time);
    modulator=context.createBufferSource();
    modulator.buffer=buffer;
    if(loop){
      modulator.loop=true;
      modulator.loopStart=loop.start;
      modulator.loopEnd=loop.end;
    }
    modulator.connect(smooth);
    modulator.start(time,position);
  }
  update(values,at,true,offset);
  return {update,disconnect(){modulator.stop();gain.disconnect();smooth.disconnect();}};
}

export function shape(context,input,track,values,at,offset,loop) {
  if(track.panel.control.type==='Curve')return accents(context,input,track,values,at,offset,loop);
  const {tempo}=track;
  const tone=context.createBiquadFilter(), dry=context.createGain(), wet=context.createGain();
  const delay=context.createDelay(), output=context.createGain();
  const panner='pan' in values?context.createStereoPanner():null;
  tone.type=panner?'highshelf':'lowpass';
  tone.Q.value=-6;
  delay.delayTime.value=.75*60/tempo;
  input.connect(tone);
  tone.connect(dry).connect(output);
  tone.connect(delay).connect(wet).connect(output);
  if(panner)output.connect(panner).connect(context.destination);
  else output.connect(context.destination);

  function update({brightness=100,echo,level,pan,distance},at,audible=true){
    function set(param,value){
      if(at===undefined)param.value=value;
      else {
        param.cancelScheduledValues(at);
        param.setTargetAtTime(value,at,.006);
      }
    }
    // A single dotted eighth repeat. Crossfade instead of summing two
    // full-level copies, and silence the tail on mute or a change of take.
    if(panner){
      const depth=distance/100;
      set(panner.pan,pan/100);
      set(tone.frequency,2300);
      set(tone.gain,-10*depth);
      echo=35*depth;
      level=-15*depth;
    }else set(tone.frequency,200*(context.sampleRate/400)**(brightness/100));
    set(dry.gain,1-echo/100);
    set(wet.gain,echo/100);
    set(output.gain,audible ? 10**(level/20) : 0);
  }
  update(values);
  return {update,disconnect(){output.disconnect();panner?.disconnect();}};
}
