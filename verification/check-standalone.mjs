// Rehearse the eventual default switch in a scratch tree. The working tree,
// installed toolchain, package settings and existing artifacts stay intact.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scratchDirectory } from './support/workspace.mjs';

await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-blood-'));
const cwd = scratch.path;
const at = name => join(cwd, name);
const {values:{web:buildWeb = false, full = false, replay, 'web-replay':webReplay}} = parseArgs({options:{
  web:{type:'boolean'}, full:{type:'boolean'}, replay:{type:'string'}, 'web-replay':{type:'string'},
}});
const web = buildWeb || Boolean(webReplay);
const sources = [
  'LICENSE', 'README.md', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json',
  'packages', 'consumer', 'stock', 'scripts', 'examples', 'third-party',
  'engine/blood', 'engine/native', ...(web || full ? ['web'] : []),
  ...(full ? ['AGENTS.md', 'SECURITY.md', 'verification', 'benchmarks', 'skills', 'fixtures',
    'tests', 'tsconfig.tests.json'] : ['verification/support']),
  ...(full || replay || webReplay ? ['engine/tests/fixtures'] : []),
];
for (const name of sources) {
  await cp(name, at(name), {recursive:true, filter: path =>
    !['.audio', '.blood', 'dist', 'target', 'node_modules'].includes(basename(path)) &&
    !/\.(a|o|stamp)$/.test(path)});
}
await cp('node_modules', at('node_modules'), {
  recursive:true, verbatimSymlinks:true, mode:constants.COPYFILE_FICLONE,
});
for (const name of ['engine/target', 'engine/Cargo.toml', 'engine/src', 'engine/crates', 'engine/blood/host/libaudiocode_host.a']) {
  assert(!existsSync(at(name)), 'Found preexisting engine input ' + name);
}
await mkdir(at('blocked'));
for (const tool of ['cargo', 'rustc', 'rustup']) {
  await writeFile(at('blocked/' + tool), '#!/bin/sh\necho "$0" >> "$AUDIT_FILE"\nexit 1\n', {mode:0o755});
}
const env = {...process.env, PATH:at('blocked') + ':' + process.env.PATH,
  AUDIT_FILE:at('rust-invocations'), AUDIOCODE_BACKEND:'blood', npm_config_cache:at('npm-cache'),
  npm_config_offline:'true'};
delete env.AUDIOCODE_ENGINE;
delete env.CARGO_TARGET_DIR;
const run = (bin, args, capture = false) => execFileSync(bin, args, {cwd, env,
  stdio:['ignore', capture ? 'pipe' : 'inherit', 'inherit'], encoding:'utf8', maxBuffer:16 << 20});
function checkInstall() {
  const [pkg] = JSON.parse(run('npm', ['pack','--json','--ignore-scripts'], true));
  const engines = pkg.files.map(file => file.path).filter(path => /\/audio-engine(-blood)?$/.test(path));
  assert.deepEqual(engines, ['engine/target/blood/release/audio-engine']);
  run(process.execPath, ['scripts/verify-host-archive.mjs', pkg.filename]);
  assert(!existsSync(env.AUDIT_FILE), 'An engine task tried to use a Rust tool');
}
run('npm', ['run', 'build']);
run('npm', ['run', 'check:engine']);
run('npm', ['run', 'test:engine']);
run('npm', ['run', 'test:stretch']);
if (web) run('npm', ['run', 'build:web']);
run('npm', ['run', 'check:package']);
checkInstall();

// Alter only the disposable source copy. Selection must propagate through
// the build, SDK, package checker and offline CLI with NO environment override.
const config = at('packages/sdk/src/engine-backend.ts');
const original = await readFile(config, 'utf8');
const switched = original.replace('defaultBackend: EngineBackend = "rust"', 'defaultBackend: EngineBackend = "blood"');
assert(switched.includes('defaultBackend: EngineBackend = "blood"'));
await writeFile(config, switched);
delete env.AUDIOCODE_BACKEND;
const plan = run(process.execPath, ['scripts/engine-ci.mjs'], true);
assert.match(plan, /^rust=false$/m);
assert.match(plan, /^blood=true$/m);
assert.match(plan, /^primary=blood$/m);
run('npm', ['run', 'build']);
if (web) run('npm', ['run', 'build:web']);
if (full) {
  run('npm', ['run', 'test:full']);
  if (web) {
    run(process.execPath, ['web/test.mjs']);
    run(process.execPath, ['scripts/verify-project-panel.mjs']);
  }
}
if (webReplay) run('npm', ['run', 'test:parity:web', '--', '--replay', resolve(webReplay)]);
if (replay) run('npm', ['run', 'test:parity', '--', '--replay', resolve(replay)]);
run('npm', ['run', 'check:package']);
checkInstall();
console.log(JSON.stringify({ok:true, web, full, replay:Boolean(replay), webReplay:Boolean(webReplay), native:'blood', checked:['opt-in', 'default'], rustInvocations:0}));
