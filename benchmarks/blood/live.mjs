// One SDK user per process. stdin/stdout framing, native WAV production and
// the SDK's digest verification all stay on the timed path. The parent
// compares all packets and their sample boundaries after both sessions exit.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveProject } from '../../dist/project-loader.js';
import { prepareProject } from '../../dist/runtime.js';
import { NativeDevSession } from '../../dist/dev/native-session.js';

const [path, rate, before, after, started] = process.argv.slice(2);
const clock = () => process.hrtime.bigint();
const ms = start => Number(clock() - start) / 1e6;
const prepare = async () => (await prepareProject((await resolveProject(path)).project)).prepared;
const sampleRate = Number(rate);
const prepared = await prepare();
const openStart = clock();
const session = await NativeDevSession.open(prepared, sampleRate);
const openMs = ms(openStart);
const packets = [];
const packetTimesMs = [];
let peakRssBytes = null;
const {projectHash, capability, durationFrames, firstAdvanceFrames, maxAdvanceFrames, engineProfileHash} = session.opened;
const signature = {projectHash, capability, durationFrames, packets};

async function advance(count) {
  const start = session.opened.cursorFrame;
  const audio = await session.advanceFrames(start, start + count);
  packets.push([start, audio.endFrame, audio.contentHash]);
  const audit = audio.executionAudit;
  if (process.env.AUDIOCODE_EXECUTION_AUDIT === '1') assert.equal(audit.version, 'execution-audit-v1');
  else assert(audit == null, 'Unexpected live instrumentation');
  if (audit?.peakRssBytes != null) peakRssBytes = Math.max(peakRssBytes ?? 0, audit.peakRssBytes);
}

try {
  assert.equal(maxAdvanceFrames, sampleRate / 10);
  assert.equal(firstAdvanceFrames, Math.ceil(sampleRate * .075));
  assert(durationFrames >= firstAdvanceFrames + 21 * maxAdvanceFrames);
  await advance(firstAdvanceFrames);
  const firstAudioMs = ms(BigInt(started));
  for (let i = 0; i < 20; i++) {
    const start = clock();
    await advance(maxAdvanceFrames);
    packetTimesMs.push(ms(start));
  }

  const original = await readFile(path, 'utf8');
  const edited = original.replace(before, after);
  assert.notEqual(edited, original, 'Edit no longer matches the score');
  const save = clock();
  await writeFile(path, edited);
  const next = await prepare();
  assert.notEqual(next.projectHash, projectHash);
  await session.prepareRevision(next, 1);
  let status = await session.candidateStatus(1);
  while (status.state === 'preparing' && ms(save) < 30_000) {
    await delay(1);
    status = await session.candidateStatus(1);
  }
  assert.equal(status.state, 'ready', JSON.stringify(status.error));
  const applied = await session.applyRevision(1);
  assert.equal(applied.session.projectHash, next.projectHash);
  assert.equal(session.opened.engineProfileHash, engineProfileHash);
  assert.notEqual(applied.classification, 'no-op');
  await advance(maxAdvanceFrames);
  const editToAudioMs = ms(save);
  signature.revision = {projectHash: next.projectHash, frame: applied.applicationFrame,
    classification: applied.classification};

  const seek = clock();
  await session.seekFrames(Math.round(.55 * sampleRate));
  await advance(maxAdvanceFrames);
  const seekToAudioMs = ms(seek);
  const sorted = packetTimesMs.toSorted((a, b) => a - b);
  const metrics = {firstAudioMs, openMs, packetMedianMs: (sorted[9] + sorted[10]) / 2,
    packetP95Ms: sorted[18], packetTotalMs: packetTimesMs.reduce((a, b) => a + b, 0), editToAudioMs, seekToAudioMs, peakRssBytes};
  process.stdout.write(JSON.stringify({signature, packetTimesMs, metrics, engineProfileHash}));
} finally {
  await session.close();
}
