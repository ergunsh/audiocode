// Resolve light-dark() in the canvas's own CSS scope. Repeated style writes
// followed by getComputedStyle force a style flush on every playhead tick.
const palettes = new WeakMap<HTMLCanvasElement, {
  scheme: MediaQueryList | undefined; dark: boolean; colors: Map<string, string>;
}>();
export function token(canvas: HTMLCanvasElement, name: string): string {
  let palette = palettes.get(canvas);
  if (!palette) {
    const scheme = canvas.ownerDocument.defaultView?.matchMedia?.('(prefers-color-scheme: dark)');
    palette = {scheme, dark: scheme?.matches ?? false, colors: new Map()};
    palettes.set(canvas, palette);
  } else if (palette.scheme && palette.dark !== palette.scheme.matches) {
    palette.dark = palette.scheme.matches;
    palette.colors.clear();
  }
  const cached = palette.colors.get(name);
  if (cached !== undefined) return cached;
  canvas.style.color = `var(${name})`;
  const color = getComputedStyle(canvas).color;
  palette.colors.set(name, color);
  return color;
}

// These bounded 2D views favor CPU rasterization: the headed Chromium accelerated
// path can stall paint while repeatedly uploading small waveform/overlay draws.
// The context hint keeps the same geometry and avoids that measured GPU cost.
export function musicContext(canvas:HTMLCanvasElement):CanvasRenderingContext2D|null {
 return canvas.getContext('2d',{willReadFrequently:true});
}
