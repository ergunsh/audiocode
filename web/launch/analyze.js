import { projectSignal } from '../../dist/dev/scope.js';

// Keep the stereo FFT off the audio controls' main thread.
self.onmessage = ({data:{left,right,rate}}) => {
  const pcm=new Float32Array(left.length*2);
  for(let i=0;i<left.length;i++){
    pcm[2*i]=left[i];
    pcm[2*i+1]=right[i];
  }
  self.postMessage(projectSignal(pcm,rate));
};
