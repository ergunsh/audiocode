// Exercise a real two-engine npm archive. Never set AUDIOCODE_ENGINE in
// this suite. Score imports, the SDK and the CLI must all use the install.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha256} from '../../scripts/engine-pair.mjs';
import {scratchDirectory} from '../../verification/support/workspace.mjs';
import {checkArtifacts, runtimeDigest} from './artifacts.mjs';
import {checkRender} from './stats.mjs';

const prepare = 'scripts/prepare-stillwater-example.mjs';
const main = 'examples/stillwater.ts';
const files = [prepare, main, 'examples/tibetan-gong.ts', 'examples/billiard-ball-stairs.ts',
  'examples/glass-bowl-shatter.ts'];
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = file => sha256(readFileSync(file));

// The repository's preparation script writes a record for each SDK export
// and import. Re-open all three WAVs, manifests and raw samples independently.
function sources(root, side, build) {
  const dir = join(root, 'examples/.audio');
  const records = json(join(dir, 'exports/stillwater-sources.json'));
  assert.deepEqual(records.map(x => x.name), ['gong', 'billiards', 'glass']);
  return records.map(({source, entry, name, renderHash, nativePcmHash, encodedFileHash}) => {
    assert.equal(entry.logicalName, 'stillwater/' + name);
    assert.equal(entry.sourceHash, encodedFileHash);
    assert.match(renderHash, /^sha256:[a-f0-9]{64}$/);
    const base = join(dir, 'renders', renderHash.slice(7));
    const manifestPath = base + '.manifest.json';
    const {measurements} = json(manifestPath);
    const m = checkArtifacts({renderHash, nativePcmHash, encodedFileHash, path:base + '-master.wav',
      measurements, manifestPath}, side, build);
    assert.equal(m.output.encoding, 'wav-pcm24');
    assert.equal(entry.frames, m.range.endFrame - m.range.startFrame);
    return {source, entry, nativePcmHash, encodedFileHash, measurements, projectHash:m.projectHash};
  });
}

function runProject(root, dist, side, build) {
  const env = {...process.env, AUDIOCODE_BACKEND:side, AUDIOCODE_EXECUTION_AUDIT:'0',
    AUDIOCODE_RENDER_CACHE_MIB:'512'};
  delete env.AUDIOCODE_ENGINE;
  mkdirSync(join(root, 'examples'), {recursive:true});
  mkdirSync(join(root, 'scripts'));
  for (const file of files) copyFileSync(file, join(root, file));
  // The unmodified preparation script imports ../dist/index.js.
  symlinkSync(dist, join(root, 'dist'), 'dir');
  const options = {cwd:root, env, encoding:'utf8', maxBuffer:8 << 20};
  const args = [join(dist, 'cli.js'), 'render', 'master', main, '--range', 'seconds:0..30',
    '--tail', 'truncate', '--intent', 'export', '--json'];
  const start = performance.now();
  execFileSync(process.execPath, [prepare], options);
  const prepared = performance.now();
  const stdout = execFileSync(process.execPath, args, options);
  const done = performance.now();

  const result = JSON.parse(stdout);
  const m = checkArtifacts(result, side, build);
  const output = checkRender(result, false, m.range);
  assert.equal(m.sampleRate, 48000);
  assert.equal(output.frames, 30 * m.sampleRate);
  assert.equal(m.output.encoding, 'wav-f32');
  const signature = {...output, projectHash:m.projectHash, range:m.range, latency:m.latency, tail:m.tail,
    diagnostics:result.diagnostics, sources:sources(root, side, build)};
  return {signature, metrics:{elapsedMs:done-start, prepareMs:prepared-start, exportMs:done-prepared}};
}

export async function packageBench(metadata, archive, scratch, rounds) {
  assert(archive.endsWith('.tgz'), 'Expected a local npm archive');
  const path = resolve(archive);
  metadata.archive = digest(path);
  // Keep the copied TypeScript scores outside the parent package scope.
  writeFileSync(join(scratch, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit',
    '--cache', join(scratch, 'cache'), '--no-save', path], {cwd:scratch});
  const pkg = join(scratch, 'node_modules/audiocode');
  const dist = join(pkg, 'dist');
  metadata.version = json(join(pkg, 'package.json')).version;
  metadata.sdk = digest(join(dist, 'cli.js'));
  metadata.sdkRuntime = runtimeDigest(dist);
  const {packagedEnginePath} = await import(pathToFileURL(join(dist, 'native-engine.js')));
  for (const side of ['rust','blood']) {
    const binary = packagedEnginePath(pkg, side);
    metadata[side] = digest(binary);
    metadata[side + 'Bytes'] = statSync(binary).size;
  }
  assert.notEqual(metadata.blood, metadata.rust);
  const row = {name:'stillwater', hit:false, settings:{sampleRate:48000, range:'seconds:0..30',
    tail:'truncate', intent:'export', encoding:'wav-f32'}, samples:[],
    input:{source:main, files:Object.fromEntries(files.map(file => [file, digest(file)]))}};
  await rounds([row], async (_, order, record) => {
    await using workspace = await scratchDirectory(join(scratch, 'pair-'));
    const pair = {first:order[0]};
    for (const side of order) {
      const {signature, metrics} = runProject(join(workspace.path, side), dist, side, metadata[side]);
      row.signature ??= signature;
      assert.deepEqual(signature, row.signature, 'Installed workflow changed on ' + side);
      pair[side] = metrics;
    }
    if (record) row.samples.push(pair);
  });
  return [row];
}
