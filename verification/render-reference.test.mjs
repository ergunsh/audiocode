import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderReference } from '../scripts/render-reference.mjs';
import { scratchDirectory } from './support/workspace.mjs';

const rust = 'sha256:' + 'a'.repeat(64);
const profiles = [{ sampleRate:48000 }];

test('reference replay checks the complete fixture set and never invokes Rust', async () => {
  await using root = await scratchDirectory(join(tmpdir(), 'audiocode-replay-'));
  const file = join(root.path, 'reference.json');
  const writer = renderReference({ record:file });
  const calls = [];
  const output = { frames:11, nested:{ signal:[4,3] } };
  writer.verify('one', side => { calls.push(side); return output; });
  writer.verify('two', side => { calls.push(side); return 42; });
  assert.deepEqual(calls, ['rust','blood','rust','blood']);
  assert(!existsSync(file));
  assert.equal(writer.finish(rust, profiles).fingerprints, 2);
  assert.throws(() => renderReference({ record:file }), /new reference/);
  const bytes = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(bytes).rust, rust);
  assert(!bytes.includes('signal'));

  const reader = renderReference({ replay:file });
  reader.verify('one', side => {
    assert.equal(side, 'blood');
    return { nested:{ signal:[4,3] }, frames:11 };
  });
  assert.throws(() => reader.finish(undefined, profiles), /coverage/);
  reader.verify('two', () => 42);
  assert.throws(() => reader.finish(undefined, []), /profiles/);
  assert.equal(reader.finish(undefined, profiles).fingerprints, 2);
  const changed = renderReference({ replay:file });
  assert.throws(() => changed.verify('one', () => ({ frames:11, nested:{ signal:[3,4] } })), /one/);
});

test('a failed live comparison creates no reference file', async () => {
  await using root = await scratchDirectory(join(tmpdir(), 'audiocode-live-reference-'));
  const file = join(root.path, 'reference.json');
  const writer = renderReference({ record:file });
  assert.throws(() => writer.verify('one', side => side), /Engine mismatch/);
  assert(!existsSync(file));
  assert.throws(() => renderReference({ record:file, replay:file }), /either/);
});
