// Exercise the real workflow outputs at each cutover step. No compilers
// or network access are needed to check the release host selection.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bloodNativeOptions } from '../scripts/blood-native.mjs';
import { scratchDirectory } from './support/workspace.mjs';

test('Linux release requests full LTO with a portable CPU and accepts compiler overrides', () => {
  assert.deepEqual(bloodNativeOptions({}, 'linux'), {
    BLOOD_CPU: 'generic', BLOOD_NO_RELR: '1', BLOOD_LTO: 'full',
  });
  assert.deepEqual(bloodNativeOptions({BLOOD_CPU: 'native', BLOOD_LTO: 'off'}, 'linux'), {
    BLOOD_CPU: 'native', BLOOD_NO_RELR: '1', BLOOD_LTO: 'off',
  });
});

test('the Intel Mac slice requests full LTO even on an Apple silicon builder', () => {
  assert.deepEqual(bloodNativeOptions({}, 'darwin', 'arm64'), {BLOOD_CPU: 'generic'});
  assert.deepEqual(bloodNativeOptions({}, 'darwin', 'x64'), {
    BLOOD_CPU: 'generic', BLOOD_LTO: 'full',
  });
});

test('release follows opt-in, rollback and removal of the Rust engine', async () => {
  await using copy = await scratchDirectory(join(tmpdir(), 'audiocode-release-'));
  const at = file => join(copy.path, file);
  const source = 'packages/sdk/src/engine-backend.ts';
  const selector = await readFile(source, 'utf8');
  for (const dir of ['packages/sdk/src', 'engine', 'scripts']) await mkdir(at(dir), {recursive: true});
  await writeFile(at('package.json'), '{"type":"module"}');
  await copyFile('scripts/engine-ci.mjs', at('scripts/engine-ci.mjs'));
  const configure = backend => writeFile(at(source), selector.replace(
    /defaultBackend: EngineBackend = "(rust|blood)"/, 'defaultBackend: EngineBackend = "' + backend + '"'));
  function plan(...args) {
    const text = execFileSync(process.execPath, ['scripts/engine-ci.mjs', ...args], {cwd: copy.path, encoding: 'utf8'});
    const {hosts, ...options} = Object.fromEntries(text.trim().split('\n').map(line => line.split('=')));
    const targets = JSON.parse(hosts).map(host => host.target);
    return {options, targets};
  }

  await configure('rust');
  await writeFile(at('engine/Cargo.toml'), '');
  const rust = plan();
  assert.deepEqual(rust.options, {rust:'true', blood:'false', paired:'false', primary:'rust', alternate:'blood'});
  assert.deepEqual(rust.targets, ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']);
  const both = plan('--blood');
  assert.deepEqual(both.options, {...rust.options, blood:'true', paired:'true'});
  assert.deepEqual(both.targets, rust.targets);

  await configure('blood');
  const rollback = plan();
  assert.deepEqual(rollback.options, {...both.options, primary:'blood', alternate:'rust'});
  assert.deepEqual(rollback.targets, rust.targets);

  await unlink(at('engine/Cargo.toml'));
  const single = plan();
  assert.deepEqual(single.options, {...rollback.options, rust:'false', paired:'false'});
  assert.deepEqual(single.targets, ['darwin-arm64', 'linux-x64', 'linux-arm64']);
});
