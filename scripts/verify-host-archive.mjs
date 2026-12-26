import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { parseArgs } from 'node:util';
import { sha256 } from './engine-pair.mjs';
import { engineBackend, hostEngineFile, localEngineFile } from '../packages/sdk/src/engine-backend.ts';

const {values:{parity,record}} = parseArgs({args:process.argv.slice(3),options:{
  parity:{type:'boolean'}, record:{type:'string'},
}});
const archive = resolve(process.argv[2]);
await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-host-'));
const root = scratch.path;
const env = { ...process.env, AUDIOCODE_ENGINE: '', npm_config_cache: join(root, 'npm-cache'), npm_config_offline: 'true' };
const run = (cmd, args, cwd = root, variables = env) => execFileSync(cmd, args, {
  cwd, env: variables, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
});
await writeFile(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', archive]);
const cli = join(root, 'node_modules/.bin/audiocode');
assert.equal(JSON.parse(run(cli, ['--help', '--json'])).usage, 'audiocode <command> [options]');
const init = JSON.parse(run(cli, ['init', 'music', '--package', archive, '--offline', '--json']));
assert.equal(init.state, 'ready');
const project = join(root, 'music');
const projectCli = join(project, 'node_modules/.bin/audiocode');
const args = ['render', 'master', 'audiocode.project.ts', '--encoding', 'wav-pcm24', '--json'];
const first = JSON.parse(run(projectCli, args, project)), warm = JSON.parse(run(projectCli, args, project));
const manifest = JSON.parse(await readFile(first.manifestPath, 'utf8'));
assert.equal(Boolean(manifest.engineProfile.bloodToolchain), engineBackend() === 'blood', 'Installed renderer mismatch');
assert.equal(warm.cached, true);
assert.equal(first.nativePcmHash, warm.nativePcmHash);
assert.equal(first.encodedFileHash, warm.encodedFileHash);
const wav = await readFile(first.path);
assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
assert.equal(wav.readUInt32LE(4) + 8, wav.length);
assert(wav.length > 100000);
assert.equal(first.measurements.clipping.samples, 0);
assert(first.measurements.peak.sample.value.value > -60);

// A paired package must support switching a real project in place. The
// second engine starts cold, then both cache entries must remain usable.
const initial = engineBackend();
const alternate = initial === 'rust' ? 'blood' : 'rust';
const host = process.platform + '-' + process.arch;
const installed = join(project, 'node_modules/audiocode');
const enginePath = existsSync(join(installed, 'native'))
  ? backend => join(installed, 'native', host, hostEngineFile(backend))
  : backend => join(installed, 'engine/target', localEngineFile(backend));
const paired = existsSync(enginePath(alternate));
if (paired) {
  const alternateEnv = { ...env, AUDIOCODE_BACKEND: alternate };
  const switched = JSON.parse(run(projectCli, args, project, alternateEnv));
  assert.equal(switched.cached, false, 'A backend used the other engine’s cache');
  assert.notEqual(switched.renderHash, first.renderHash);
  assert.notEqual(switched.manifestPath, first.manifestPath);
  assert.notEqual(switched.path, first.path);
  assert.equal(switched.nativePcmHash, first.nativePcmHash);
  assert.equal(switched.encodedFileHash, first.encodedFileHash);
  assert.deepEqual(switched.measurements, first.measurements);
  assert.deepEqual(await readFile(switched.path), wav);

  for (const [backend, original, variables] of [[initial, first, env], [alternate, switched, alternateEnv]]) {
    const hit = JSON.parse(run(projectCli, args, project, variables));
    assert.equal(hit.cached, true);
    assert.equal(hit.renderHash, original.renderHash);
    assert.equal(hit.nativePcmHash, first.nativePcmHash);
    assert.deepEqual(await readFile(hit.path), wav);
    const { engineProfile } = JSON.parse(await readFile(hit.manifestPath, 'utf8'));
    assert.equal(engineProfile.engineBuildHash, sha256(await readFile(enginePath(backend))));
  }
}
console.log(JSON.stringify({ ok: true, backend: initial, host, nativePcmHash: first.nativePcmHash, bytes: wav.length, paired }));

// Cross-compiled hosts can run the exact same fixture gate on the unpacked
// package without a compiler or cargo cache on the consuming machine.
if (parity || record) {
  execFileSync(process.execPath, ['scripts/verify-blood.mjs', '--full', '--installed',
    join(root, 'node_modules/audiocode'), ...(record ? ['--record',record] : [])], {stdio:'inherit', env});
}
