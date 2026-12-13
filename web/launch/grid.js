// The two editable scores repeat a single bar. Build just their featured
// part, in track time, so it can share the transport and any waveform slice.
export async function playGrid(context,track,values,fetchAudio) {
  const {control}=track.panel;
  const pattern=control.type==='Steps'?[...values[control.key]].map(Number):control.keys.map(key=>values[key]);
  const bank=await Promise.all(track.bank.map(fetchAudio));
  const rate=context.sampleRate;
  const output=context.createBuffer(2,Math.round(track.duration*rate),rate);
  const passage=track.sections[track.focus];
  const step=240/track.tempo/pattern.length;
  const bars=track.loopBars[1]-track.loopBars[0]+1;
  for(let i=0;i<bars*pattern.length;i++){
    const note=bank[pattern[i%pattern.length]-1];
    if(!note)continue;
    const start=Math.round((passage.start+i*step)*rate);
    const length=Math.min(note.length,output.length-start);
    for(let c=0;c<2;c++){
      const channel=output.getChannelData(c), samples=note.getChannelData(c);
      for(let j=0;j<length;j++)channel[start+j]+=samples[j];
    }
  }
  return output;
}
