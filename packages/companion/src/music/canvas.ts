export function token(canvas:HTMLCanvasElement,name:string):string {canvas.style.color=`var(${name})`;return getComputedStyle(canvas).color;}

// These bounded 2D views favor CPU rasterization: the headed Chromium accelerated
// path can stall paint while repeatedly uploading small waveform/overlay draws.
// The context hint keeps the same geometry and avoids that measured GPU cost.
export function musicContext(canvas:HTMLCanvasElement):CanvasRenderingContext2D|null {
 return canvas.getContext('2d',{willReadFrequently:true});
}
