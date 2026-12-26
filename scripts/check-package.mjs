import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineBackend, hostEngineFile } from '../dist/engine-backend.js';
import { packagedEnginePath } from '../dist/native-engine.js';

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
assert.equal(pkg.name, 'audiocode');
assert.deepEqual(pkg.bin, { audiocode: './dist/cli.js' });
assert.equal(pkg.license, 'MIT');
assert.equal(pkg.repository.url, 'git+https://github.com/ergunsh/audiocode.git');
assert.deepEqual(pkg.os, ['darwin', 'linux']);
assert.deepEqual(pkg.cpu, ['arm64', 'x64']);
assert(Number(process.versions.node.split('.')[0]) >= 24);
const targets = process.argv.includes('--all')
  ? ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']
  : [`${process.platform}-${process.arch}`];
const engines = [];
const backends = process.argv.includes('--with-blood') ? ['rust', 'blood'] : [engineBackend()];
const checks = targets.flatMap(target => backends.map(backend => [target, backend]));
for (const [target, backend] of checks) {
  const [platform, arch] = target.split('-');
  const engine = process.argv.includes('--all') ? `native/${target}/${hostEngineFile(backend)}` : packagedEnginePath('.', backend);
  await access(engine, constants.X_OK);
  const header = await readFile(engine);
  if (platform === 'darwin') {
    assert.equal(header.readUInt32LE(0), 0xfeedfacf, 'expected a Mach-O engine');
    assert.equal(header.readUInt32LE(4), arch === 'arm64' ? 0x0100000c : 0x01000007, `wrong architecture: ${target}`);
  } else {
    assert.equal(header.subarray(0, 4).toString('hex'), '7f454c46', 'expected an ELF engine');
    assert.equal(header[4], 2, 'expected ELF64');
    assert.equal(header[5], 1, 'expected little-endian ELF');
    assert.equal(header.readUInt16LE(18), arch === 'arm64' ? 183 : 62, `wrong architecture: ${target}`);
    // Read NUL-terminated ELF version names without executing foreign binaries.
    // The packed relocation requirement is non-numeric and also needs 2.36.
    assert(!header.includes('GLIBC_ABI_DT_RELR\0'), engine + ' uses packed ELF relocations unsupported on glibc 2.35');
    for (const [, version, major, minor] of header.toString('latin1').matchAll(/\0(GLIBC_(\d+)\.(\d+)(?:\.\d+)?)(?=\0)/g)) {
      assert(Number(major) === 2 && Number(minor) <= 35,
        engine + ' requires ' + version + ', unsupported on glibc 2.35');
    }
  }
  engines.push(engine);
}
for (const name of ['LICENSE', 'dist/index.js', 'dist/index.d.ts', 'dist/dev/companion/index.html', 'dist/THIRD_PARTY_NOTICES.txt']) {
  assert((await readFile(name)).length > 0, `missing package artifact: ${name}`);
}
const notices = await readFile('dist/THIRD_PARTY_NOTICES.txt', 'utf8');
for (const required of ['Copyright (c) 2023 shadcn', 'ThirdPartyNoticeText.txt', '## vite@', '## rolldown@', 'THIRD-PARTY-LICENSE']) {
  assert(notices.includes(required), `missing bundled notice: ${required}`);
}
assert((await readFile('dist/cli.js', 'utf8')).startsWith('#!/usr/bin/env node'));
for (const name of pkg.bundleDependencies) {
  const installed = JSON.parse(await readFile(`node_modules/${name}/package.json`, 'utf8'));
  assert.equal(installed.version, pkg.dependencies[name], `bundled ${name} version drift`);
}
const docs = JSON.parse(execFileSync(process.execPath, ['dist/cli.js', 'docs', '--json'], { encoding: 'utf8' }));
assert.equal(docs.ok, true);
assert.equal(docs.index.packageVersion, pkg.version);
const help = JSON.parse(execFileSync(process.execPath, ['dist/cli.js', '--help', '--json'], { encoding: 'utf8' }));
assert.equal(help.usage, 'audiocode <command> [options]');
// Inspect npm's actual allowlist without recursively invoking this prepack hook.
const cache = await mkdtemp(join(tmpdir(), 'audiocode-pack-check-'));
let packed;
try {
  [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json', '--cache', cache], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
} finally { await rm(cache, { recursive: true, force: true }); }
const files = new Set(packed.files.map(file => file.path));
for (const name of ['LICENSE', ...engines.map(path => path.replace(process.cwd() + '/', '')), 'dist/cli.js', 'dist/dev/companion/index.html', 'dist/THIRD_PARTY_NOTICES.txt', 'consumer/README.md']) assert(files.has(name), `tarball omits ${name}`);
if ([...files].some(file => file.endsWith('/audio-engine-blood') || file === 'engine/target/blood/release/audio-engine')) {
  assert(notices.includes('## Blood 0.0.23'), 'Bundling Blood requires current notices. Run npm run build:sdk.');
}
// The CLI overview omits multi-file examples. Check the full installed inventory.
const { families } = JSON.parse(await readFile('dist/agent-docs/index.json', 'utf8'));
for (const id of ['dsp', 'panels']) {
  const guide = families.find(family => family.id === id);
  assert.equal(guide?.experimental, true, `expected experimental ${id} guidance`);
  for (const name of [guide.topic, ...guide.examples]) {
    assert(files.has('dist/agent-docs/' + name), `tarball omits ${name}`);
  }
  assert(files.has('consumer/' + guide.topic), `tarball omits the public ${id} guide`);
}
const catalog = JSON.parse(await readFile('dist/stock.json','utf8'));
for (const name of ['dist/stock.html','dist/stock.json','stock/README.md','stock/CC0.txt', ...catalog.map(s => 'stock/'+s.name+'.wav')]) {
  assert(files.has(name), `tarball omits ${name}`);
}
assert(pkg.bundleDependencies.every(name => packed.bundled.includes(name)), 'tarball omits bundled toolchain');
for (const name of files) {
  assert(!/^(?:\.audio|compositions|tests|docs|scripts|web)\//.test(name), `private development artifact in tarball: ${name}`);
  assert(!name.endsWith('.wasm'), `browser engine in native package: ${name}`);
  assert(!/(?:^|\/)\.env(?:\.|$)/.test(name), `environment file in tarball: ${name}`);
}
// Lifecycle diagnostics must not corrupt npm pack --json on stdout.
console.error(JSON.stringify({ ok: true, package: packed.id, files: packed.entryCount, bytes: packed.size, targets, releaseComplete: targets.length === 4 }));
