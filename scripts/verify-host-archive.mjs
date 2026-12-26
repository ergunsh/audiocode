import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { parseArgs } from 'node:util';
import { engineBackend } from '../packages/sdk/src/engine-backend.ts';

const {values:{parity,record}} = parseArgs({args:process.argv.slice(3),options:{
  parity:{type:'boolean'}, record:{type:'string'},
}});
const archive = resolve(process.argv[2]);
await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-host-'));
const root = scratch.path;
const env = { ...process.env, AUDIOCODE_ENGINE: '', npm_config_cache: join(root, 'npm-cache'), npm_config_offline: 'true' };
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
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
console.log(JSON.stringify({ ok: true, backend: engineBackend(), host: `${process.platform}-${process.arch}`, nativePcmHash: first.nativePcmHash, bytes: wav.length }));

// Cross-compiled hosts can run the exact same fixture gate on the unpacked
// package without a compiler or cargo cache on the consuming machine.
if (parity || record) {
  execFileSync(process.execPath, ['scripts/verify-blood.mjs', '--full', '--installed',
    join(root, 'node_modules/audiocode'), ...(record ? ['--record',record] : [])], {stdio:'inherit', env});
}
