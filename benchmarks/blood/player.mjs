// One local Companion listener. Only observe the shipped fetch, decode and
// schedule calls. Neither server nor player receives a synthetic clock.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {startWorkspaceServer} from '../../dist/dev/workspace-server.js';

const run = promisify(execFile);
const session = 'audiocode-player-' + process.pid;
async function browser(...args) {
  const {stdout} = await run('agent-browser', ['--session', session, '--json', ...args],
    {timeout: 45000, maxBuffer: 8 << 20});
  const reply = JSON.parse(stdout);
  assert(reply.success, reply.error);
  return reply.data;
}
const evaluate = async code => (await browser('eval', code)).result;

// This runs on the page. Timestamp the trusted click there, so launching
// the browser command and polling for the result do not enter the timing.
async function install() {
  const deadline = performance.now() + 20000;
  while (!document.querySelector('#play:enabled')) {
    if (performance.now() > deadline) throw Error('Companion did not enable Play');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  document.addEventListener('click', event => {
    if (event.isTrusted && event.target.closest('#play')) {
      window.benchPlay = window.__productionBrowserObserver.mark('play');
    }
  }, {capture: true, once: true});
  return true;
}
async function capture() {
  const before = window.benchPlay;
  if (!before) throw Error('Missing Play click');
  const observer = window.__productionBrowserObserver;
  const frames = 96000;
  while (performance.now() < before.at + 30000) {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (observer.mark('check').decodes < before.decodes + 20) continue;
    const {rows, context, userAgent} = await observer.snapshot();
    let extent = 0;
    const decodes = [];
    for (const d of rows.decodes.slice(before.decodes)) {
      decodes.push(d);
      extent += d.length;
      if (extent >= frames) break;
    }
    if (extent < frames) continue;
    // Companion can split one packet into multiple Web Audio sources to
    // cap scheduled lead. Follow all its spans to the last decoded frame.
    const fragments = decodes.map(d => rows.schedules.slice(before.schedules).filter(s => s.decodedId === d.id));
    if (fragments.some((spans, i) => !spans.length || spans.some(s => !s.ended) ||
        Math.round((spans.at(-1).args[1] + spans.at(-1).args[2]) * context.rate) < decodes[i].length)) continue;
    const played = [];
    let frame = 0, responseMs, decodeMs;
    for (const [i, d] of decodes.entries()) {
      const request = rows.requests.find(r => r.id === d.requestId);
      const e = request?.excerpt;
      if (!e || e.backend !== 'native-session' || e.playbackMode !== 'interactive' ||
          request.wavHash !== d.wavHash || d.decodedPcmHash !== d.nativePcmHash || !d.decodedPcmHash ||
          d.maxNativeDifference !== 0 || d.channels !== 2 || d.length !== e.frames ||
          e.startFrame !== frame) throw Error('Invalid decoded packet');
      if (i === 0) {
        responseMs = request.respondedAt - before.at;
        decodeMs = d.readyAt - before.at;
      }
      let next = 0;
      for (const span of fragments[i]) {
        const [when, offset, duration] = span.args;
        if (span.state !== 'running' || span.stopped || Math.round(offset * context.rate) !== next ||
            context.audioTime + 1 / context.rate < when + duration) throw Error('Invalid playback span');
        const count = Math.round(duration * context.rate);
        const first = frame + next;
        const end = Math.min(frames, first + count);
        if (first < frames) played.push({first, last: end, start: Math.max(when, span.audioTime),
          end: when + (end - first) / context.rate, at: span.at, clock: span.audioTime, when});
        next += count;
      }
      if (next !== e.frames) throw Error('Expected to hear every frame');
      frame += e.frames;
    }
    let cursor = played[0].start, gapMs = 0, gaps = 0;
    for (const r of played) {
      if (r.start - cursor > 1 / context.rate) {
        gapMs += 1000 * (r.start - cursor);
        gaps++;
      }
      cursor = Math.max(cursor, r.end);
    }
    const pcm = observer.pcmPrefix;
    const onset = Math.floor(pcm.findIndex(sample => Math.abs(sample) >= 0.0001) / 2);
    const sound = played.find(p => onset >= p.first && onset < p.last);
    if (!sound || rows.failures.length || rows.requests.some(r => r.error || r.request?.playbackMode === 'offline')) {
      throw Error('Companion playback failed');
    }
    const elapsedMs = sound.at - before.at +
      1000 * Math.max(0, sound.when + (onset - sound.first) / context.rate - sound.clock);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pcm.buffer));
    const pcmHash = 'sha256:' + [...digest].map(n => n.toString(16).padStart(2, '0')).join('');
    return {metrics: {elapsedMs, responseMs, decodeMs, gaps, gapMs},
      signature: {userAgent, rate: context.rate, frames, onset, pcmHash}};
  }
  throw Error('Did not hear two seconds of playback');
}

const server = await startWorkspaceServer({path: process.argv[2], open: false});
try {
  await browser('open', server.browserUrl).catch(() => { throw Error('Could not open private player'); });
  await evaluate('window.__productionObservePrefix = true');
  await evaluate(await readFile('scripts/production-browser-observer.js', 'utf8'));
  await evaluate('(' + install.toString() + ')()');
  await browser('click', '#play');
  const result = await evaluate('(' + capture.toString() + ')()');
  assert.equal(result.signature.rate, 48000);
  assert.equal(result.signature.frames, 96000);
  assert.match(result.signature.pcmHash, /^sha256:[a-f0-9]{64}$/);
  process.stdout.write(JSON.stringify(result));
} finally {
  try { await browser('close'); } finally { await server.close(); }
}
