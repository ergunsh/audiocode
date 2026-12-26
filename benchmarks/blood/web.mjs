// Run the actual isolated studio score worker twice in the same browser.
// Warm-ups populate each module's runtime promise. Every scored render still
// creates a fresh opaque-origin iframe, Worker, TS compiler and Wasm instance.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { promisify } from 'node:util';
import { buildCompiler, buildWasm } from '../../web/runtime.mjs';
import { sha256 } from '../../scripts/engine-pair.mjs';

const run = promisify(execFile);

// This function runs in the test page. Source travels to the worker only via
// renderScore, using the same isolation and timeouts as a normal studio edit.
async function measure(name, order) {
  const text = await (await fetch('/score/' + name)).text();
  const output = {};
  const pair = {first: order[0]};
  for (const side of order) {
    const {renderScore} = await import('/' + side + '/sandbox.js');
    document.querySelector('base').href = '/' + side + '/';
    const signal = new AbortController().signal;
    const start = performance.now();
    const result = await renderScore(text, signal);
    const elapsedMs = performance.now() - start;
    pair[side] = {elapsedMs};
    output[side] = result;
  }

  // Hash both sides only after the two timers stop. Include every raw
  // f32 channel. A quiet stem error can disappear in the encoded master.
  async function digest(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return 'sha256:' + Array.from(hash, x => x.toString(16).padStart(2, '0')).join('');
  }
  const signature = {};
  for (const [side, result] of Object.entries(output)) {
    const {master, wav, tracks, signal, ...metadata} = result;
    const {frames, sampleRate} = metadata;
    if (wav.length !== 44 + 6 * frames || wav[34] !== 24 || sampleRate !== 48000 || frames <= 0 ||
        !wav.subarray(44).some(x => x !== 0)) throw Error('Expected non-silent 48 kHz stereo PCM24 output');
    const names = Object.keys(tracks).sort();
    const audio = [['master', master], ...names.map(id => ['track:' + id, tracks[id]])];
    if (signal) audio.push(['signal', signal]);
    const planes = [];
    for (const [name, channels] of audio) {
      if (channels.length !== 2 || channels.some(x =>
        !(x instanceof Float32Array) || x.length !== frames || !x.every(Number.isFinite))) {
        throw Error('Invalid planar audio for ' + name);
      }
      const raw = new Float32Array(2 * frames);
      raw.set(channels[0]);
      raw.set(channels[1], frames);
      planes.push({name, pcmHash:await digest(raw)});
    }
    if (metadata.pcmHash !== planes[0].pcmHash) throw Error('Master digest disagrees with returned audio');
    signature[side] = {...metadata, tracks:names, signal:Boolean(signal), wavHash:await digest(wav), planes};
  }
  return {pair, signature};
}

export async function browserBench(metadata, filter, rounds) {
  assert.equal(metadata.sampleRate, 48000, 'AudioCode Web uses 48000 Hz');
  const names = ['v0-tone', 'v0.2-beat', 'v0.2-tune', 'v0.3-routing'].filter(n => !filter || n === filter);
  assert(names.length, 'Unknown web case');
  const files = new Map([['/', ['text/html', '<!doctype html><base href="/"><body>AudioCode render benchmark']]]);
  const compiler = await buildCompiler();
  const sandbox = stripTypeScriptTypes(readFileSync('web/src/sandbox.ts', 'utf8'));
  metadata.compiler = sha256(compiler);
  for (const side of ['rust', 'blood']) {
    const wasm = readFileSync(await buildWasm(side));
    metadata[side] = sha256(wasm);
    metadata[side + 'WasmBytes'] = wasm.length;
    files.set('/' + side + '/sandbox.js', ['text/javascript', sandbox]);
    files.set('/' + side + '/compiler.js', ['text/javascript', compiler]);
    files.set('/' + side + '/engine.wasm', ['application/wasm', wasm]);
  }
  assert.notEqual(metadata.rust, metadata.blood);
  const rows = names.map(name => {
    const source = 'examples/' + name + '.ts';
    const score = readFileSync(source);
    files.set('/score/' + name, ['text/plain', score]);
    return {name, input:{source, sha256:sha256(score)}, samples:[]};
  });
  const session = 'audiocode-bench-' + process.pid;
  async function browser(...args) {
    const {stdout} = await run('agent-browser', ['--session', session, '--json', ...args],
      {maxBuffer: 8 << 20, timeout: 110000});
    const result = JSON.parse(stdout);
    assert(result.success, result.error);
    return result.data?.result;
  }
  const server = createServer((request, response) => {
    const file = files.get(request.url);
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, {'Content-Type': file[0]}).end(file[1]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await browser('open', 'http://127.0.0.1:' + server.address().port);
    metadata.browser = await browser('eval', 'navigator.userAgent');
    await rounds(rows, async (row, order, record) => {
      const result = await browser('eval', '(' + measure.toString() + ')(' + JSON.stringify(row.name) + ',' + JSON.stringify(order) + ')');
      const {pair, signature} = result;
      assert.deepEqual(signature.blood, signature.rust, 'Web output differs for ' + row.name);
      const {frames, projectHash, tracks, signal} = signature.rust;
      const hashes = ({pcmHash, wavHash, planes}) => ({pcmHash, wavHash, planes});
      const verified = {frames, projectHash, tracks, signal,
        rust:hashes(signature.rust), blood:hashes(signature.blood)};
      row.signature ??= verified;
      assert.deepEqual(verified, row.signature, 'Web output changed across pairs');
      if (record) row.samples.push(pair);
    });
  } finally {
    try { await browser('close'); } finally { server.close(); }
  }
  return rows;
}
