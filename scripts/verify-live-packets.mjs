// Compare the native player directly, including the first packet of a fresh
// take after a seek. Keep the protocol framing independent from the SDK to
// catch malformed lengths, stale IDs and truncated binary responses.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { sha256 } from './engine-pair.mjs';

const protocol = 'native-dev-session-v21';
function frame(fields) {
  const header = Buffer.from(JSON.stringify(fields));
  const packet = Buffer.alloc(8 + header.length);
  packet.writeUInt32BE(header.length);
  header.copy(packet, 4);
  return packet;
}

function read(bytes, requests) {
  let offset = 0;
  function chunk() {
    const n = bytes.readUInt32BE(offset);
    const start = offset + 4;
    offset = start + n;
    assert(offset <= bytes.length, 'Truncated response');
    return bytes.subarray(start, offset);
  }
  const header = () => {
    const response = JSON.parse(chunk());
    assert.equal(response.protocol, protocol);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response;
  };
  const opened = header();
  assert.equal(opened.type, 'opened');
  assert.equal(chunk().length, 0);
  const { projectHash, durationFrames, sourceDurationFrames, sampleRate, capability, maxAdvanceFrames,
    firstAdvanceFrames, routeLatencyFrames, routeTailFrames } = opened;
  const packets = [];
  let takeId = opened.takeId;
  for (const request of requests) {
    const h = header();
    const data = chunk();
    assert.equal(h.requestId, request.requestId);
    if (request.type === 'advance') {
      assert.equal(h.type, 'audio-ready');
      assert.equal(h.startFrame, request.startFrame);
      assert.equal(h.endFrame, request.endFrame);
      assert.equal(h.takeId, takeId);
      assert.equal(data.length, 44 + (h.endFrame - h.startFrame) * 8);
      assert.equal(data.toString('ascii', 0, 4), 'RIFF');
      assert.equal(data.readUInt32LE(4) + 8, data.length);
      assert.equal(data.readUInt32LE(24), sampleRate);
      assert.equal(data.readUInt16LE(22), 2);
      assert.equal(data.readUInt16LE(34), 32);
      assert.equal(h.contentHash, sha256(data));
      packets.push([h.startFrame, h.endFrame, h.contentHash]);
    } else {
      assert.equal(data.length, 0);
      if (request.type === 'seek') {
        assert.equal(h.type, 'seeked');
        assert.equal(h.cursorFrame, request.targetFrame);
        takeId = h.takeId;
      } else assert.equal(h.type, 'closed');
    }
  }
  assert.equal(offset, bytes.length);
  return { projectHash, durationFrames, sourceDurationFrames, sampleRate, capability, maxAdvanceFrames,
    firstAdvanceFrames, routeLatencyFrames, routeTailFrames, packets };
}

export function livePackets(engine, root, path, master, opts, options, frames, continuous = false) {
  const { sampleRate: hz } = options;
  writeFileSync(opts, JSON.stringify({ ...options, tail: 'auto' }));
  const requests = [];
  const add = fields => requests.push({ ...fields, protocol, requestId: String(requests.length).padStart(32, '0') });
  if (continuous) {
    // Use the opened session length including lookahead compensation and
    // effect tails. Vary packet sizes across internal 512-frame boundaries.
    const sizes = [hz / 10, 513, hz / 10 - 9, 237, Math.floor(hz / 11), 1024,
      hz / 10 - 1, Math.floor(hz / 17) + 3, hz / 10, 7, Math.floor(hz / 13)];
    assert(Number.isSafeInteger(frames) && frames > 0);
    let startFrame = 0;
    while (startFrame < frames) {
      const n = requests.length;
      const count = n === 0 ? Math.ceil(hz * .075) : sizes[(n - 1) % sizes.length];
      const endFrame = Math.min(frames, startFrame + count);
      add({ type: 'advance', startFrame, endFrame });
      startFrame = endFrame;
    }
  } else {
    const a = Math.min(Math.floor(frames / 2), Math.round(.55 * hz));
    const b = Math.min(Math.floor(frames * .75), Math.round(2.075 * hz));
    for (const startFrame of new Set([0, a, b])) {
      if (startFrame !== 0) add({ type: 'seek', targetFrame: startFrame });
      const limit = startFrame === 0 ? Math.ceil(hz * .075) : hz / 10;
      const endFrame = Math.min(frames, startFrame + limit);
      add({ type: 'advance', startFrame, endFrame });
      if (startFrame === 0 && endFrame < frames) {
        // Continue across the partial block left at the 75 ms boundary.
        add({ type: 'advance', startFrame: endFrame, endFrame: Math.min(frames, endFrame + hz / 10) });
      }
    }
  }
  add({ type: 'close' });
  const input = Buffer.concat(requests.map(frame));
  const result = spawnSync(engine.bin, ['dev-session', '--ir', path, '--target', master,
    '--project-root', process.cwd(), '--artifact-root', root, '--options', opts,
    '--playback-mode', 'interactive', '--playback-profile', 'interactive-audition-v3',
    '--resource-budget-bytes', String(256 << 20)], {
      input, timeout: 90000, maxBuffer: continuous ? Math.max(8 << 20, frames * 16) : 8 << 20,
    });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Live session failed ' + result.stderr);
  const opened = read(result.stdout, requests);
  assert.equal(opened.sampleRate, hz);
  if (continuous) assert.equal(opened.durationFrames, frames);
  return opened;
}
