import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {arch, availableParallelism, cpus, platform, release} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {hash} from '../../scripts/production-capture.mjs';
import {scratchDirectory} from '../../verification/support/workspace.mjs';
import {enginePair, checkEnginePair, sha256} from '../../scripts/engine-pair.mjs';
import {bloodNativeOptions} from '../../scripts/blood-native.mjs';
import {projectFiles, copyProject, projects, liveProjects, cliRequest} from './projects.mjs';
import {checkRender, compare, workloadTotals} from './stats.mjs';
import {checkArtifacts, runtimeDigest} from './artifacts.mjs';
import {checkSamples} from './matrix-checks.mjs';
import {markdown} from './report.mjs';
import {dashboard} from './dashboard.mjs';

const {values} = parseArgs({allowNegative: true, options: {
  'matrix-engines': {type: 'boolean'},
  suite: {type: 'string', default: 'e2e'}, case: {type: 'string'}, audit: {type: 'boolean'},
  archive: {type: 'string'}, output: {type: 'string'}, pairs: {type: 'string', default: '20'}, rate: {type: 'string', default: '48000'},
}});
const {suite} = values;
if (values.output) assert(!existsSync(values.output), 'Choose a new report directory');
const entries = {
  e2e: 'node dist/cli.js render', live: 'Node NativeDevSession', companion: 'Companion Play in Chromium',
  web: 'AudioCode Web renderScore', package: 'Installed SDK and CLI',
  pipeline: 'audio-engine render', routing: 'audio-engine render',
};
assert(Object.hasOwn(entries, suite), 'Use --suite with one of ' + Object.keys(entries).join(', '));
// Primary end-to-end runs use normal production builds and requests.
// Stage timers and work counters are opt-in for the SDK and CLI.
const audit = values.audit ?? (suite === 'pipeline' || suite === 'routing');
assert(!audit || !['web', 'companion'].includes(suite), 'Use production timings for the browser suites');
const packaged = suite === 'package';
if (values['matrix-engines']) assert(values.output && !packaged && suite !== 'web');
assert.equal(packaged, Boolean(values.archive), 'Use --suite package with --archive path/to/audiocode.tgz');
if (packaged) assert(!audit && !values.case && values.rate === '48000', 'Package tests run the full production workflow at 48 kHz');
const pairs = Number(values.pairs);
const sampleRate = Number(values.rate);
assert(Number.isInteger(pairs) && pairs >= 6 && pairs <= 200 && pairs % 2 === 0,
  'Use an even --pairs count from 6 to 200');
assert([44100, 48000, 96000].includes(sampleRate), 'Unsupported --rate');
if (suite === 'companion') assert.equal(sampleRate, 48000, 'Companion test playback uses 48000 Hz');
const warmups = 2;
const options = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 * 1024 * 1024};
const command = (bin, ...args) => execFileSync(bin, args, options).trim();
const renderOptions = {...options, env: {...process.env,
  AUDIOCODE_EXECUTION_AUDIT: audit ? '1' : '0', AUDIOCODE_RENDER_CACHE_MIB: '512'}};
const base = resolve('.audio/benchmarks/blood');
mkdirSync(base, {recursive: true});
await using scratch = await scratchDirectory(join(base, 'build-'));

function readLimit(file) {
  try { return readFileSync('/sys/fs/cgroup/' + file, 'utf8').trim(); }
  catch { return null; } // Linux cgroup v2 is optional.
}
const cpuList = (() => {
  try { return /^Cpus_allowed_list:\s*(.+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1] ?? null; }
  catch { return null; }
})();
const nativeOptions = packaged || suite === 'web' ? null : {...process.env, ...bloodNativeOptions()};
const metadata = {
  comparison: 'standalone', entry: entries[suite],
  date: new Date().toISOString(), revision: command('git', 'rev-parse', 'HEAD'),
  dirty: Boolean(command('git', 'status', '--porcelain')),
  cpuList, glibc: process.report.getReport().header.glibcVersionRuntime ?? null,
  sdk: packaged ? null : sha256(readFileSync('dist/cli.js')),
  sdkRuntime: packaged ? null : runtimeDigest('dist'),
  cpuMax: readLimit('cpu.max'), memoryMax: readLimit('memory.max'),
  rustc: packaged ? 'prebuilt Rust' : command('rustc', '--version'),
  bloodc: packaged ? 'prebuilt Blood' : execFileSync('blood', ['--version'], {...options, cwd: 'engine/blood'}).trim(),
  platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model,
  parallelism: availableParallelism(), node: process.version, suite, sampleRate, pairs, warmups, audit,
  bloodThreads: suite === 'web' ? 1 : process.env.BLOOD_THREADS ?? null,
  cxx: packaged ? null : command(process.env.CXX || 'c++', '--version').split('\n')[0],
  bloodCc: packaged ? null : process.env.BLOOD_CC || null,
  rustFlags: packaged ? null : process.env.RUSTFLAGS ?? null,
  bloodCpu: packaged ? 'packaged' : suite === 'web' ? 'wasm32' : nativeOptions.BLOOD_CPU,
  bloodLtoRequested: nativeOptions?.BLOOD_LTO ?? null,
  bloodNoLto: nativeOptions?.BLOOD_NO_LTO ?? null,
};
// Rotate workload order and balance AB/BA within every case. Warm-ups use
// independent roots too. Only the explicit hit requests reuse artifacts.
async function rounds(scenarios, run) {
  for (let round = -warmups; round < pairs; round++) {
    for (let i = 0; i < scenarios.length; i++) {
      const index = (i + round + warmups) % scenarios.length;
      const item = scenarios[index];
      const order = (round + index) % 2 ? ['blood', 'rust'] : ['rust', 'blood'];
      await run(item, order, round >= 0);
    }
    console.log(round < 0 ? 'Warm-up complete' : `Pair ${round + 1}/${pairs} complete`);
  }
}

async function nativeBench() {
  // Loading the native case builders pulls in the checkout's dist/. Keep
  // the archive workflow independent of any previous local SDK build.
  const {cases, routingCases} = await import('./cases.mjs');
  const engines = values['matrix-engines'] ? checkEnginePair(JSON.parse(readFileSync(0, 'utf8'))) : enginePair(scratch.path);
  const {rust, blood} = engines;
  metadata.rust = rust.sha256;
  metadata.blood = blood.sha256;
  metadata.rustBytes = statSync(rust.bin).size;
  metadata.bloodBytes = statSync(blood.bin).size;
  // Establish both profile hashes from renders with verified executable
  // digests. Native session packets identify their renderer by profile.
  // Never reuse the probe's output tree for a timed request.
  metadata.engineProfiles = {};
  for (const [side, engine] of Object.entries(engines)) {
    const root = join(scratch.path, 'probe-' + side);
    mkdirSync(root);
    const settings = join(root, 'options.json');
    writeFileSync(settings, JSON.stringify({range: 'all', quality: 'preview', intent: 'preview',
      seed: 0, sampleRate, encoding: 'wav-f32', tail: 'auto'}));
    const result = JSON.parse(execFileSync(engine.bin, ['render', '--ir', 'engine/tests/fixtures/tone-project.ir.json',
      '--target', 'master', '--project-root', root, '--artifact-root', root, '--options', settings], renderOptions));
    const {engineProfile} = checkArtifacts(result, side, engine.sha256);
    metadata.engineProfiles[side] = sha256(JSON.stringify(engineProfile));
  }
  assert.notEqual(metadata.engineProfiles.rust, metadata.engineProfiles.blood);
  const importImpulse = (bin, file, root) => JSON.parse(command(bin, 'import', '--source', file,
    '--as', 'bench/ir', '--project-root', root, '--artifact-root', root));

  const all = suite === 'companion' ? liveProjects().map(({name, source, options}) =>
    ({name: name.replace('live-', 'player-'), source, options})) : suite === 'live' ? liveProjects() : suite === 'e2e' ? projects() : suite === 'routing' ? routingCases() : cases(scratch.path, (file, root) => importImpulse(rust.bin, file, root));
  const scenarios = all.filter(item => !values.case || item.name === values.case);
  assert(scenarios.length, 'Unknown benchmark case for this suite');
  const rows = new Map();
  for (const item of scenarios) {
    item.settings = {range: 'all', quality: 'preview', intent: 'preview', seed: 0,
      sampleRate, encoding: 'wav-f32', tail: 'truncate', ...item.options};
    if (item.source) item.files = projectFiles(item.source);
    else {
      item.irPath = join(scratch.path, item.name + '.json');
      item.optionsPath = join(scratch.path, item.name + '-options.json');
      writeFileSync(item.irPath, item.ir);
      writeFileSync(item.optionsPath, JSON.stringify(item.settings));
    }
    for (const hit of item.hit ? [false, true] : [false]) {
      const name = item.name + (hit ? '-hit' : '');
      rows.set(name, {name, hit, settings: item.settings, input: item.source ?
        {source: item.source, files: item.files, edit: item.edit} : {irHash: hash(item.ir)}, work: {}, samples: []});
    }
  }

  function companion(item, side, {path, env}) {
    const stdout = execFileSync(process.execPath, ['benchmarks/blood/player.mjs', path], {...renderOptions, env});
    const {signature, metrics, engineProfileHash} = JSON.parse(stdout);
    assert.equal(engineProfileHash, metadata.engineProfiles[side], 'Wrong Companion renderer');
    const row = rows.get(item.name);
    metadata.browser ??= signature.userAgent;
    assert.equal(signature.userAgent, metadata.browser);
    row.signature ??= signature;
    assert.deepEqual(signature, row.signature, 'Playback changed for ' + row.name + ' (' + side + ')');
    return metrics;
  }

  function live(item, side, {path, env}) {
    const args = ['benchmarks/blood/live.mjs', path, String(sampleRate), ...item.edit];
    const start = process.hrtime.bigint();
    const stdout = execFileSync(process.execPath, [...args, String(start)], {...renderOptions, env});
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    const {signature, metrics, packetTimesMs, engineProfileHash} = JSON.parse(stdout);
    assert.equal(engineProfileHash, metadata.engineProfiles[side], 'Wrong live renderer');
    assert.equal(signature.packets.length, 23);
    assert.equal(packetTimesMs.length, 20);
    assert(packetTimesMs.every(ms => Number.isFinite(ms) && ms > 0));
    const row = rows.get(item.name);
    row.signature ??= signature;
    assert.deepEqual(signature, row.signature, 'Playback changed for ' + row.name + ' (' + side + ')');
    return {...metrics, elapsedMs, packetTimesMs};
  }

  function render(item, side, job, hit) {
    const {root, path, env} = job;
    const args = path ? cliRequest(item, path) : ['render', '--ir', item.irPath, '--options', item.optionsPath,
      '--project-root', root, '--artifact-root', root, '--target', 'master'];
    const bin = path ? process.execPath : engines[side].bin;
    const start = performance.now();
    const stdout = execFileSync(bin, args, {...renderOptions, env});
    const elapsedMs = performance.now() - start;
    const result = JSON.parse(stdout);
    const manifest = checkArtifacts(result, side, engines[side].sha256);
    assert.equal(sha256(JSON.stringify(manifest.engineProfile)), metadata.engineProfiles[side]);
    const {work, ...audio} = checkRender(result, hit, audit ? undefined : manifest.range);
    const signature = {...audio, projectHash: manifest.projectHash, latency: manifest.latency,
      range: manifest.range, tail: manifest.tail, diagnostics: result.diagnostics,
      analysis: result.analysisTaps.map(tap => [tap.address, tap.measurements ?? JSON.parse(tap.measurementsJson)])};
    const row = rows.get(item.name + (hit ? '-hit' : ''));
    row.signature ??= signature;
    assert.deepEqual(signature, row.signature, 'Output changed for ' + row.name + ' (' + side + ')');
    // The standalone scheduler can skip idle voices and dispatch different
    // numbers of blocks. Actual work must be stable within each engine.
    if (audit) {
      row.work[side] ??= work;
      assert.deepEqual(work, row.work[side], 'Inconsistent work for ' + row.name + ' (' + side + ')');
    }
    if (hit) {
      const cold = rows.get(item.name).signature;
      assert.equal(signature.nativePcmHash, cold.nativePcmHash);
      assert.equal(signature.encodedFileHash, cold.encodedFileHash);
    }
    if (!audit) return {elapsedMs};
    const {stages, peakRssBytes, processCpuMs} = result.executionAudit;
    return {elapsedMs, ...stages, dspCpuMs: stages.dspCpuMs ?? null,
      processCpuMs: processCpuMs ?? null, peakRssBytes: peakRssBytes ?? null};
  }

  await rounds(scenarios, async (item, order, record) => {
    await using workspace = await scratchDirectory(join(scratch.path, 'pair-'));
    const jobs = {};
    for (const side of order) {
      const root = join(workspace.path, side);
      mkdirSync(root);
      const env = {...renderOptions.env, AUDIOCODE_ENGINE: engines[side].bin, AUDIOCODE_BACKEND: side};
      if (item.impulse) importImpulse(engines[side].bin, item.impulse, root);
      jobs[side] = {root, env, path: item.source && copyProject(item, root, env)};
    }
    for (const hit of item.hit ? [false, true] : [false]) {
      const pair = {first: order[0]};
      const measure = suite === 'live' ? live : suite === 'companion' ? companion : render;
      for (const side of order) pair[side] = measure(item, side, jobs[side], hit);
      if (record) rows.get(item.name + (hit ? '-hit' : '')).samples.push(pair);
    }
  });
  return [...rows.values()];
}

async function runSuite() {
  if (packaged) {
    const {packageBench} = await import('./package.mjs');
    return packageBench(metadata, values.archive, scratch.path, rounds);
  }
  if (suite === 'web') {
    const {browserBench} = await import('./web.mjs');
    return browserBench(metadata, values.case, rounds);
  }
  return nativeBench();
}

const results = await runSuite();
for (const row of results) {
  row.summary = Object.fromEntries(Object.keys(row.samples[0].rust)
    .filter(key => key !== 'packetTimesMs').map(key => [key, compare(row.samples, key)]));
}
const report = {metadata, cases: results, totals: workloadTotals(results)};
checkSamples(report);
const output = values.output ? resolve(values.output) : mkdtempSync(join(base, 'run-'));
if (values.output) mkdirSync(output);
writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
const text = markdown(report);
writeFileSync(join(output, 'report.md'), text);
writeFileSync(join(output, 'report.html'), dashboard([report]));
console.log(text);
if (!values.output) console.log('Report and raw paired samples:', output);
