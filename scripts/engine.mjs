import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { engineBackend, localEngineFile } from '../packages/sdk/src/engine-backend.ts';

const [task, ...args] = process.argv.slice(2);
const stretch = task === 'test-stretch';
const action = stretch ? 'test' : task;
if (args[0] === '--blood') args[0] = '--backend=blood';
const explicit = args[0]?.startsWith('--backend=') ? args.shift().slice('--backend='.length) : undefined;
const backend = engineBackend(explicit);
const target = resolve(process.env.CARGO_TARGET_DIR ?? 'engine/target');
// The upstream compiler is only distributed for arm64 on macOS, but it
// can emit Intel executables. Keep this release slice beside the host build.
const intelMac = backend === 'blood' && args[0] === '--target=macos-x64';
if (intelMac && (action !== 'build' || process.platform !== 'darwin')) {
  throw new Error('Building the Intel Mac slice requires a Mac with the macOS 15 SDK');
}
const output = join(target, intelMac ? 'blood/macos-x64/release/audio-engine' : localEngineFile(backend));
const cwd = resolve('engine/blood');

function run(tool, argv, options = {}) {
  const result = spawnSync(tool, argv, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${tool} ${argv.join(' ')} failed (${result.signal ?? result.status})`);
}

// Both backends use the same vendored Signalsmith sources. Build the small
// slice adapter without Cargo and publish a complete archive atomically.
function buildHost() {
  const cxx = process.env.CXX || 'c++';
  const native = resolve('engine/native/stretch');
  const vendor = join(native, 'vendor');
  const lock = JSON.parse(readFileSync(join(native, 'vendor-lock.json'), 'utf8'));
  for (const [file, digest] of Object.entries(lock.sha256)) {
    if (createHash('sha256').update(readFileSync(join(vendor, file))).digest('hex') !== digest) {
      throw new Error('Signalsmith source differs from vendor-lock.json: ' + file);
    }
  }
  const host = join(cwd, 'host');
  const sources = [join(native, 'stretch.cpp'), join(host, 'stretch.cpp'), join(host, 'usage.cpp')];
  const archive = join(host, 'libaudiocode_host.a');
  const flags = ['-std=c++14', '-O3', '-ffp-contract=off', '-fPIC', '-I' + join(native, 'vendor')];
  if (intelMac) flags.push('--target=x86_64-apple-macosx15.0');
  const key = createHash('sha256').update(execFileSync(cxx, ['--version'])).update(JSON.stringify(flags));
  for (const file of [...sources, ...globSync('vendor/**/*', { cwd: native, withFileTypes: true })
      .filter(file => file.isFile()).map(file => resolve(file.parentPath, file.name)).sort()]) {
    key.update(file).update(readFileSync(file));
  }
  const stamp = archive + '.stamp';
  const digest = key.digest('hex');
  if (existsSync(archive) && existsSync(stamp) && readFileSync(stamp, 'utf8') === digest) return;
  const temp = mkdtempSync(join(host, '.build-'));
  try {
    const objects = sources.map((source, i) => {
      const file = join(temp, i + '.o');
      run(cxx, [...flags, '-c', source, '-o', file]);
      return file;
    });
    const lib = join(temp, 'libaudiocode_host.a');
    run(process.env.AR || 'ar', ['rcs', lib, ...objects]);
    renameSync(lib, archive);
    writeFileSync(stamp, digest);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (!['build', 'check', 'test'].includes(action)) throw new Error('Expected build, check or test');
if (backend === 'rust') {
  const manifest = stretch ? 'engine/crates/stretch/Cargo.toml' : 'engine/Cargo.toml';
  run('cargo', [action, ...(action === 'build' ? ['--release'] : action === 'check' ? ['--all-targets'] : []),
    '--manifest-path', manifest, '--offline', ...args]);
} else {
  const env = { ...process.env, BLOOD_CPU: process.env.BLOOD_CPU || 'generic' };
  // On glibc >= 2.36 the compiler otherwise packs ELF relocations. Those
  // binaries cannot load on our 2.35 baseline, even with no newer imports.
  if (process.platform === 'linux') env.BLOOD_NO_RELR = '1';
  const options = { cwd, env };
  if (action !== 'check') buildHost();
  if (action === 'build') {
    mkdirSync(dirname(output), { recursive: true });
    run('blood', ['build', 'audiocode.main', '--release', '-o', output, ...args], options);
  } else {
    run('blood', [action, ...(stretch ? ['-k', 'stretch'] : []), ...args], options);
  }
}
