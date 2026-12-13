import type { WebRender } from './worker';

// Only this fixed bootstrap runs in the frame. Without allow-same-origin,
// the worker inherits an opaque origin, with no access to the studio's drafts.
// The score is a message, never interpolated into markup or application code.
const frameSource = `<!doctype html>
<meta http-equiv="Content-Security-Policy"
 content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'">
<script>
addEventListener('message', event => {
  if (event.source !== parent || !event.ports.length) return;
  const { compiler, wasm, source } = event.data;
  const channel = event.ports[0];
  const worker = new Worker(URL.createObjectURL(compiler));
  worker.onerror = () => channel.postMessage({error: {code: 'WORKER_ERROR', message: 'Score worker failed'}});
  const reply = new MessageChannel();
  reply.port1.onmessage = ({ data }) => {
    worker.terminate();
    const r = data.result;
    const transfers = r ? [r.wav.buffer, ...[r.master, ...Object.values(r.tracks), r.signal || []].flat().map(x => x.buffer)] : [];
    channel.postMessage(data, transfers);
  };
  worker.postMessage({ source, wasm }, [wasm, reply.port2]);
}, { once: true });
</script>`;

async function asset(path: string) {
  const response = await fetch(new URL(path, document.baseURI));
  if (!response.ok) throw Error('Could not load ' + path);
  return response;
}
async function loadRuntime() {
  const [compiler, wasm] = await Promise.all([asset('compiler.js'), asset('engine.wasm')]);
  return { compiler: new Blob([await compiler.blob()], { type: 'text/javascript' }), wasm: await wasm.arrayBuffer() };
}
let runtime: ReturnType<typeof loadRuntime> | undefined;
export async function renderScore(source: string, signal: AbortSignal): Promise<WebRender> {
  const files = await (runtime ??= loadRuntime().catch(error => { runtime = undefined; throw error; }));
  signal.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.sandbox.add('allow-scripts');
  const channel = new MessageChannel();
  const timeout = AbortSignal.timeout(45_000);
  const cancel = AbortSignal.any([signal, timeout]);
  try {
    return await new Promise<WebRender>((resolve, reject) => {
      cancel.addEventListener('abort', () => reject(timeout.aborted
        ? Error('RESOURCE_LIMIT · Render timed out. Try a shorter score.') : signal.reason), { once: true });
      channel.port1.onmessage = ({ data }) => data.error
        ? reject(Error(data.error.code + ' · ' + data.error.message)) : resolve(data.result);
      frame.onload = () => frame.contentWindow?.postMessage({ ...files, source }, '*', [channel.port2]);
      frame.srcdoc = frameSource;
      document.body.append(frame);
    });
  } finally {
    frame.remove();
    channel.port1.close();
  }
}
