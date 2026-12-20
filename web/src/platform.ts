import { AudioCodeError } from '../../packages/sdk/src/units';

// projectContext(import.meta.url) resolves inside a single virtual project.
// It never grants access to the host filesystem.
export const fileURLToPath = (url: URL) => url.pathname;
export const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
export const resolve = (root: string, dir: string) => root.replace(/\/$/, '') + '/' + dir;

interface Engine extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  input: (length: number) => number;
  sha256: () => number;
  render_master: () => number;
  result_size: () => number;
}

let engine: Engine;
export async function initialize(bytes: ArrayBuffer) {
  engine = (await WebAssembly.instantiate(bytes)).instance.exports as Engine;
}

const encoder = new TextEncoder();
function write(input: string | Uint8Array) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const ptr = engine.input(bytes.length);
  if (!ptr) throw new AudioCodeError('RESOURCE_LIMIT', 'Browser input exceeds 8 MiB');
  new Uint8Array(engine.memory.buffer, ptr, bytes.length).set(bytes);
}

// Only the synchronous SHA-256 calls used by canonical.ts and pattern.ts.
// The digest comes from the same Rust sha2 library used to verify the IR.
const hexBytes = Array.from({length: 256}, (_, i) => i.toString(16).padStart(2, '0'));
export function hash(name: string, input: string | Uint8Array, encoding: 'hex' | 'buffer' = 'hex') {
  if (name !== 'sha256') throw new AudioCodeError('INVALID_HASH', 'Expected SHA-256');
  write(input);
  const ptr = engine.sha256();
  const bytes = new Uint8Array(engine.memory.buffer, ptr, 32);
  if (encoding === 'buffer') return bytes.slice();
  let text = '';
  for (const byte of bytes) text += hexBytes[byte];
  return text;
}

type Pointers = [number, number];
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
  master: Pointers;
  signal: Pointers | null;
  tracks: Record<string, Pointers>;
  wav: Pointers;
  grid: unknown;
  timeline: unknown;
  notes: { sourceIds: string[] }[];
}

export function render(json: string, hash: string) {
  write(json);
  const ptr = engine.render_master();
  const memory = engine.memory.buffer;
  const result: RenderReply = JSON.parse(new TextDecoder().decode(new Uint8Array(memory, ptr, engine.result_size())));
  if (result.error) throw new AudioCodeError(result.error.code, result.error.message);
  if (result.projectHash !== hash) throw new AudioCodeError('CANONICALIZATION_MISMATCH', 'The SDK and Rust project hashes differ');
  const pcm = (pair: Pointers) => pair.map(p => new Float32Array(memory, p, result.frames).slice()) as Stereo;
  return {
    ...result,
    master: pcm(result.master),
    signal: result.signal && pcm(result.signal),
    tracks: Object.fromEntries(Object.entries(result.tracks).map(([id, pair]) => [id, pcm(pair)])),
    wav: new Uint8Array(memory, ...result.wav).slice(),
  };
}
