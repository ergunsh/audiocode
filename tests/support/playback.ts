import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { NativeDevSession } from "../../packages/sdk/src/dev/native-session.js";
import { prepareProject, render } from "../../packages/sdk/src/runtime.js";
import { sec } from "../../packages/sdk/src/units.js";

// From the origin, the live stream should match the ordinary render for these
// scores. Live seeks reset with bounded warmup. Compare those with a fresh
// live process, and use the offline range renderer for exact history.
export async function checkPlayback(
  song: Parameters<typeof prepareProject>[0], sampleRate: 44100 | 48000 | 96000,
  pcm: Buffer, seekSeconds: number[],
) {
  const {prepared} = await prepareProject(song);
  const session = await NativeDevSession.open(prepared, sampleRate);
  try {
    assert.equal(session.opened.durationFrames, pcm.length / 8);
    const sizes = [1, 127, 511, 512, 513, 3079, session.opened.maxAdvanceFrames];
    let index = 0;
    for (let cursor = 0; cursor < session.opened.durationFrames;) {
      const end = Math.min(cursor + sizes[index++ % sizes.length]!, session.opened.durationFrames);
      const packet = await session.advanceFrames(cursor, end);
      assert.deepEqual(packet.bytes.subarray(44), pcm.subarray(cursor * 8, end * 8));
      cursor = end;
    }
    for (const seconds of seekSeconds) {
      const target = Math.round(seconds * sampleRate);
      const end = target + 997;
      const seek = await session.seekFrames(target);
      assert.equal(seek.cursorFrame, target);
      assert.equal(seek.initialization?.anchorFrame, Math.max(0, target - sampleRate / 4));
      const block = await session.advanceFrames(target, end);
      const fresh = await NativeDevSession.open(prepared, sampleRate);
      try {
        await fresh.seekFrames(target);
        assert.deepEqual((await fresh.advanceFrames(target, end)).bytes, block.bytes);
      } finally { await fresh.close(); }
      const range = await render(song, "master", {
        sampleRate, quality: "preview", intent: "preview", tail: "truncate",
        range: sec(target / sampleRate, end / sampleRate),
      });
      assert.deepEqual((await readFile(range.path)).subarray(44), pcm.subarray(target * 8, end * 8));
    }
  } finally { await session.close(); }
}
