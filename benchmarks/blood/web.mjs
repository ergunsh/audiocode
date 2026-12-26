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

  // Verify outputs after timing both sides. The native CLI gate is bitwise.
  // Wasm uses the studio's PCM24 tolerance for different math libraries.
  const signature = {};
  for (const [side, result] of Object.entries(output)) {
    const {wav, frames, sampleRate, projectHash, pcmHash, diagnostics, notes, grid, timeline, tracks} = result;
    if (wav.length !== 44 + 6 * frames || wav[34] !== 24 || sampleRate !== 48000 || frames <= 0) {
      throw Error('Expected non-empty 48 kHz stereo PCM24 output');
    }
    const audio = [result.master, ...Object.values(tracks)];
    if (result.signal) audio.push(result.signal);
    for (const channels of audio) {
      if (channels.length !== 2 || channels.some(x => x.length !== frames || !x.every(Number.isFinite))) {
        throw Error('Invalid planar audio');
      }
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', wav));
    const wavHash = 'sha256:' + Array.from(digest, x => x.toString(16).padStart(2, '0')).join('');
    signature[side] = {wavHash, pcmHash, projectHash, frames, sampleRate, diagnostics, notes, grid, timeline,
      tracks: Object.keys(tracks).sort(), signal: Boolean(result.signal), header: [...wav.slice(0, 44)]};
  }
  const int24 = (bytes, i) => (bytes[i] << 8 | bytes[i + 1] << 16 | bytes[i + 2] << 24) >> 8;
  const {rust, blood} = output;
  let max = 0, sum = 0, peak = 0;
  for (let i = 44; i < rust.wav.length; i += 3) {
    const sample = int24(rust.wav, i);
    const error = sample - int24(blood.wav, i);
    max = Math.max(max, Math.abs(error));
    peak = Math.max(peak, Math.abs(sample));
    sum += error * error;
  }
  // Check the planar master and every independently auditionable stem as
  // well. An error in one source could otherwise cancel in the stereo mix.
  const pcm24 = x => Math.max(-8388608, Math.min(8388607,
    Math.sign(x) * Math.floor(Math.abs(x) * 8388608 + 0.5)));
  const planes = [];
  function comparePlane(name, a, b) {
    if (!a || !b || a.length !== b.length) throw Error('Missing planar output ' + name);
    let largest = 0, squares = 0;
    for (let c = 0; c < a.length; c++) {
      if (a[c].length !== b[c].length) throw Error('Different plane lengths ' + name);
      for (let i = 0; i < a[c].length; i++) {
        const d = pcm24(a[c][i]) - pcm24(b[c][i]);
        largest = Math.max(largest, Math.abs(d));
        squares += d * d;
      }
    }
    planes.push({name, max:largest, rms:Math.sqrt(squares / (2 * rust.frames))});
  }
  comparePlane('master', rust.master, blood.master);
  if (rust.signal || blood.signal) comparePlane('signal', rust.signal, blood.signal);
  for (const name of Object.keys(rust.tracks).sort()) comparePlane(name, rust.tracks[name], blood.tracks[name]);
  return {pair, signature, peak, max, rms: Math.sqrt(sum / (2 * rust.frames)), planes};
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
      const {pair, signature, peak, max, rms, planes} = result;
      for (const plane of planes) {
        assert(plane.max <= 1 && plane.rms <= 0.125, row.name + ' planar mismatch ' + JSON.stringify(plane));
      }
      assert(peak > 0 && max <= 1 && rms <= 0.125, row.name + ' PCM24 exceeds web tolerance ' + [peak, max, rms]);
      const shared = ({pcmHash, wavHash, ...common}) => common;
      assert.deepEqual(shared(signature.rust), shared(signature.blood), 'Web metadata differs for ' + row.name);
      const {frames, projectHash, tracks} = signature.rust;
      const hashes = ({pcmHash, wavHash}) => ({pcmHash, wavHash});
      const verified = {frames, projectHash, tracks, rust:hashes(signature.rust), blood:hashes(signature.blood), max, rms, planes};
      row.signature ??= verified;
      assert.deepEqual(verified, row.signature, 'Web output changed across pairs');
      if (record) row.samples.push(pair);
    });
  } finally {
    try { await browser('close'); } finally { server.close(); }
  }
  return rows;
}
