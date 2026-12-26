import { AudioCodeError } from '../../packages/sdk/src/units';

// projectContext(import.meta.url) resolves inside a single virtual project.
// It never grants access to the host filesystem.
export const fileURLToPath = (url: URL) => url.pathname;
export const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
export const resolve = (root: string, dir: string) => root.replace(/\/$/, '') + '/' + dir;

interface RustExports {
  memory: WebAssembly.Memory;
  input: (length: number) => number;
  sha256: () => number;
  render_master: () => number;
  result_size: () => number;
}

interface BloodExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (length: number, alignment: number) => number;
  blood_free: (ptr: number, length: number) => void;
  ac_web_hash: (ptr: number, length: number) => number;
  ac_web_render: (ptr: number, length: number) => number;
}

export type Stereo = [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
type Diagnostic = { code: string; message: string };
interface RenderReply {
  error?: Diagnostic;
  diagnostics: Diagnostic[];
  projectHash: string;
  pcmHash: string;
  frames: number;
  sampleRate: number;
  peak: { truePeak: { value: { value: number } | null } };
  grid: unknown;
  timeline: unknown;
  notes: { sourceIds: string[] }[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let engine: RustExports | BloodExports;
let reply: Uint8Array<ArrayBuffer>;
let wav: Uint8Array<ArrayBuffer>;
const stems = new Map<string, Stereo>();

export async function initialize(bytes: ArrayBuffer) {
  // The Blood adapter passes borrowed slices. Copy them synchronously while
  // the call owns the storage, refreshing views after any memory growth.
  const env = {
    ...mathImports,
    ac_web_bytes(kind: number, ptr: number, length: number) {
      const data = new Uint8Array(engine.memory.buffer, ptr, length).slice();
      if (kind === 1) wav = data;
      else reply = data;
    },
    ac_web_audio(key: number, n: number, left: number, l: number, right: number, r: number) {
      const memory = engine.memory.buffer;
      stems.set(decoder.decode(new Uint8Array(memory, key, n)), [
        new Float32Array(memory, left, l).slice(), new Float32Array(memory, right, r).slice(),
      ]);
    },
  };
  const { instance } = await WebAssembly.instantiate(bytes, { env });
  engine = instance.exports as unknown as RustExports | BloodExports;
  if ('ac_web_render' in engine) engine.__wasm_call_ctors?.();
}

// Only pure numerical functions are imported into the isolated worker.
const mathImports = {
  atan: Math.atan, atanf: Math.atan, atan2: Math.atan2, acos: Math.acos,
  sin: Math.sin, sinf: Math.sin, cos: Math.cos, cosf: Math.cos,
  tan: Math.tan, tanf: Math.tan, tanh: Math.tanh, tanhf: Math.tanh,
  exp: Math.exp, expf: Math.exp, exp2: (n: number) => 2 ** n, exp2f: (n: number) => 2 ** n,
  log: Math.log, logf: Math.log, log10: Math.log10, log10f: Math.log10, log2: Math.log2,
  pow: Math.pow, powf: Math.pow, sqrt: Math.sqrt, sqrtf: Math.sqrt,
  ceil: Math.ceil, floor: Math.floor,
};

function exchange(input: string | Uint8Array, digest: boolean) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const length = bytes.length;
  if (length > 8 * 1024 * 1024) throw new AudioCodeError('RESOURCE_LIMIT', 'Browser input exceeds 8 MiB');
  const wasm = engine;
  if ('ac_web_render' in wasm) {
    const size = Math.max(1, length);
    const ptr = wasm.blood_alloc(size, 16) >>> 0;
    if (!ptr) throw new AudioCodeError('RESOURCE_LIMIT', 'Cannot allocate browser input');
    try {
      new Uint8Array(wasm.memory.buffer, ptr, length).set(bytes);
      const ok = digest ? wasm.ac_web_hash(ptr, length) : wasm.ac_web_render(ptr, length);
      if (!ok) throw new AudioCodeError('RESOURCE_LIMIT', 'Browser engine failed');
      return reply;
    } finally { wasm.blood_free(ptr, size); }
  }
  const ptr = wasm.input(length);
  if (!ptr) throw new AudioCodeError('RESOURCE_LIMIT', 'Cannot allocate browser input');
  new Uint8Array(wasm.memory.buffer, ptr, length).set(bytes);
  const out = digest ? wasm.sha256() : wasm.render_master();
  return new Uint8Array(wasm.memory.buffer, out, digest ? 32 : wasm.result_size());
}

// Canonicalization and validation use the very same synchronous digest.
const hexBytes = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, '0'));
export function hash(name: string, input: string | Uint8Array, encoding: 'hex' | 'buffer' = 'hex') {
  if (name !== 'sha256') throw new AudioCodeError('INVALID_HASH', 'Expected SHA-256');
  const bytes = exchange(input, true);
  if (encoding === 'buffer') return bytes.slice();
  let text = '';
  for (const byte of bytes) text += hexBytes[byte];
  return text;
}

type Pointers = [number, number];
interface RustReply extends RenderReply {
  master: Pointers;
  signal: Pointers | null;
  tracks: Record<string, Pointers>;
  wav: Pointers;
}

export function render(json: string, hash: string) {
  stems.clear();
  wav = new Uint8Array();
  try {
    const result: RenderReply = JSON.parse(decoder.decode(exchange(json, false)));
    if (result.error) throw new AudioCodeError(result.error.code, result.error.message);
    if (result.projectHash !== hash) throw new AudioCodeError('CANONICALIZATION_MISMATCH', 'The SDK and engine project hashes differ');
    if ('ac_web_render' in engine) {
      const master = stems.get('master');
      if (!master) throw new AudioCodeError('INVALID_AUDIO', 'Missing browser master');
      const tracks = Object.fromEntries([...stems].filter(([key]) => key.startsWith('track:')).map(([key, pcm]) => [key.slice(6), pcm]));
      return { ...result, master, signal: stems.get('signal') ?? null, tracks, wav };
    }
    const rust = result as RustReply;
    const memory = engine.memory.buffer;
    const pcm = (pair: Pointers) => pair.map(p => new Float32Array(memory, p, result.frames).slice()) as Stereo;
    return {
      ...result, master: pcm(rust.master), signal: rust.signal && pcm(rust.signal),
      tracks: Object.fromEntries(Object.entries(rust.tracks).map(([id, pair]) => [id, pcm(pair)])),
      wav: new Uint8Array(memory, ...rust.wav).slice(),
    };
  } finally { stems.clear(); wav = new Uint8Array(); }
}
