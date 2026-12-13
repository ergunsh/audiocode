import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {corpusCopy, scratchDirectory, verificationWorkspace} from './workspace.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'audiocode-workspace-test-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}
async function mark(root, file) {
  const path = join(root, file);
  await mkdir(dirname(path), {recursive: true});
  await writeFile(path, 'keep');
  return path;
}

for (const fail of [false, true]) {
  test(`temporary projects are discarded on ${fail ? 'failure' : 'success'} without following links`, async t => {
    const root = await fixture(t);
    const source = await mark(root, 'outside/track.ts');
    let path;
    async function run() {
      await using scratch = await scratchDirectory(join(root, 'install-'));
      path = scratch.path;
      await mark(path, 'node_modules/tool/bin');
      await symlink(dirname(source), join(path, 'borrowed'), 'dir');
      if (fail) throw new Error('test failure');
    }
    if (fail) await assert.rejects(run, /test failure/);
    else await run();
    await assert.rejects(access(path), {code: 'ENOENT'});
    assert.equal(await readFile(source, 'utf8'), 'keep');
  });
  test(`verification clears only new caches on ${fail ? 'failure' : 'success'}`, async t => {
    const root = await fixture(t);
    const preserved = [await mark(root, 'older/.audio/cache/native.pcm')];
    const caches = ['.audio/cache', '48000/.audio/cache', 'npm-cache/_cacache', 'node_modules', '48000/node_modules'];
    let path;
    async function run() {
      await using workspace = await verificationWorkspace(join(root, 'capture-'));
      path = workspace.path;
      for (const cache of caches) await mark(path, join(cache, 'data'));
      await mark(path, 'audiocode-0.1.1.tgz');
      for (const file of ['report.json', 'commands.jsonl', 'npm-cache/_logs/output.log',
        '.audio/assets/kick.wav', '.audio/manifest.lock', '48000/.audio/renders/music.wav',
        '48000/.audio/build/music.json', 'notes/cache/user.txt', 'other.tgz']) {
        preserved.push(await mark(path, file));
      }
      if (fail) throw new Error('test failure');
    }
    if (fail) await assert.rejects(run, /test failure/);
    else await run();
    for (const cache of caches) await assert.rejects(access(join(path, cache)), {code: 'ENOENT'});
    await assert.rejects(access(join(path, 'audiocode-0.1.1.tgz')), {code: 'ENOENT'});
    for (const file of preserved) assert.equal(await readFile(file, 'utf8'), 'keep');
  });
}

test('borrowed projects, linked caches and original corpus files survive disposal', async t => {
  const root = await fixture(t);
  const original = join(root, 'original');
  const pcm = await mark(original, '.audio/cache/native.pcm');
  const npm = await mark(original, 'npm-cache/_cacache/data');
  {
    await using workspace = await verificationWorkspace(join(root, 'capture-'));
    await symlink(original, join(workspace.path, 'reference'), 'dir');
    await symlink(join(original, '.audio'), join(workspace.path, '.audio'), 'dir');
    await symlink(join(original, 'npm-cache'), join(workspace.path, 'npm-cache'), 'dir');
  }
  const report = await mark(root, 'report.json');
  const copy = await corpusCopy(root);
  await symlink(original, join(copy.path, 'dist'), 'dir');
  await mark(copy.path, 'songs/song.ts');
  await copy.remove();
  await assert.rejects(access(copy.path), {code: 'ENOENT'});
  for (const file of [pcm, npm, report]) assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('a replaced corpus directory is never deleted', async t => {
  const root = await fixture(t);
  const copy = await corpusCopy(root);
  await rename(copy.path, join(root, 'moved'));
  const replacement = await mark(copy.path, 'song.ts');
  await assert.rejects(copy.remove(), /workspace was replaced/);
  assert.equal(await readFile(replacement, 'utf8'), 'keep');
});
