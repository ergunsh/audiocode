import assert from 'node:assert/strict';
import test from 'node:test';
import {checkRender, compare, medianInterval} from '../benchmarks/blood/stats.mjs';

const pair = (a, b) => ({rust: {ms: a}, blood: {ms: b}});

test('Blood benchmark uses paired changes, independent of order and outliers', () => {
  const values = [pair(1, 2), pair(2, 1), pair(4, 2), pair(8, 4), pair(16, 8), pair(32, 16)];
  const result = compare(values, 'ms');
  assert.equal(result.rust, 6);
  assert.equal(result.blood, 3);
  assert.equal(result.changePct, -50);
  assert.equal(result.verdict, 'unclear'); // the six-pair interval still includes +100%
  assert.deepEqual(compare(values.reverse(), 'ms'), result);
  assert.equal(compare(Array(20).fill(pair(10, 8)), 'ms').verdict, 'lower');
  assert.equal(compare(Array(20).fill(pair(8, 10)), 'ms').verdict, 'higher');
  assert.equal(compare(Array(20).fill(pair(100, 103)), 'ms').verdict, 'unclear');
});

test('Blood benchmark interval uses conservative binomial order statistics', () => {
  const interval = medianInterval(Array.from({length: 20}, (_, i) => i + 1));
  assert.equal(interval.low, 6);
  assert.equal(interval.high, 15);
  assert.equal(interval.coverage, 1 - 2 * (1 + 20 + 190 + 1140 + 4845 + 15504) / 2 ** 20);
  assert.throws(() => medianInterval([1, 2, 3]));
});

test('Blood benchmark refuses invalid samples and skips ratios for cache-only stages', () => {
  assert.throws(() => compare([pair(1, NaN)], 'ms'));
  assert.equal(compare(Array(20).fill(pair(0, 0)), 'ms').changePct, null);
  assert.equal(compare(Array(20).fill(pair(null, null)), 'ms'), null);
  const digest = 'sha256:' + '0'.repeat(64);
  const hit = {cached: true, measurements: {}, nativePcmHash: digest, encodedFileHash: digest,
    executionAudit: {version: 'execution-audit-v1', stages: {
      commandSetupMs: 1, planningAndCacheMs: 2, dspMs: 0, measurementAndEncodingMs: 0, publicationMs: 1,
    }, work: {graphFrames: 0},
      emittedEndFrame: 200, requestedStartFrame: 50}};
  assert.equal(checkRender(hit, true).frames, 150);
  assert.throws(() => checkRender(hit, false), /cache state/);
  assert.throws(() => checkRender({...hit, cached: false}, false), /DSP execution/);
  hit.executionAudit.stages.dspMs = NaN;
  assert.throws(() => checkRender(hit, true), /Invalid dspMs/);
});

test('Blood benchmark keeps paired samples out of the standalone chart and escapes metadata', async () => {
  const {dashboard} = await import('../benchmarks/blood/dashboard.mjs');
  const metadata = {date: '2026-01-01T12:00:00Z', pairs: 20, sampleRate: 44100, revision: '01234567',
    cpu: '</script><img src=x>', bloodCpu: 'generic'};
  const report = {metadata, cases: [{name: 'noise', summary: {}, samples: ['raw-sample']}]};
  const page = dashboard([report, {...report, metadata: {...metadata, sampleRate: 48000, bloodCpu: null}}]);
  assert.match(page, /44\.1 kHz · Blood CPU generic/);
  assert.match(page, /48 kHz · Blood CPU default/);
  assert.doesNotMatch(page, /raw-sample|<img/);
  assert.equal(page.match(/<\/script>/g).length, 1);
});

test('Production benchmarks demand ordinary outputs and reject unexpected counters', () => {
  const digest = 'sha256:' + 'd'.repeat(64);
  const render = {cached: false, measurements: {}, nativePcmHash: digest, encodedFileHash: digest};
  const range = {startFrame: 1123, endFrame: 9732};
  assert.equal(checkRender(render, false, range).frames, 8609);
  assert.throws(() => checkRender({...render, executionAudit: {}}, false, range));
  assert.throws(() => checkRender({...render, measurements: null}, false, range));
  assert.throws(() => checkRender(render, true, range));
  assert.throws(() => checkRender(render, false, {startFrame: 0, endFrame: 0}));
});

test('Elapsed totals add matching rounds before taking medians and keep hits separate', async () => {
  const {workloadTotals} = await import('../benchmarks/blood/stats.mjs');
  const row = (name, times, hit = false) => ({name, hit, samples: times.map(ms =>
    ({rust: {elapsedMs: ms}, blood: {elapsedMs: 0.6 * ms}}))});
  const rows = [row('a', [1,1,1,1,50,50]), row('b', [50,50,1,1,1,1]),
    row('a-hit', Array(6).fill(3), true), row('b-hit', Array(6).fill(4), true)];
  for (const row of rows) {
    for (const {rust,blood} of row.samples) {
      rust.planningAndCacheMs = 1;
      blood.planningAndCacheMs = 2;
      for (const sample of [rust, blood]) {
        sample.packetP95Ms = sample.peakRssBytes = 20;
      }
    }
  }
  const [cold, hits] = workloadTotals(rows);
  assert.equal(cold.summary.planningAndCacheMs.rust, 2);
  assert.equal(cold.summary.planningAndCacheMs.blood, 4);
  assert.equal(cold.summary.planningAndCacheMs.verdict, 'higher');
  assert.equal('packetP95Ms' in cold.summary, false);
  assert.equal('peakRssBytes' in cold.summary, false);
  assert.deepEqual(cold.cases, ['a', 'b']);
  assert.equal(cold.summary.elapsedMs.rust, 51);
  assert.equal(cold.summary.elapsedMs.verdict, 'lower');
  assert.equal(hits.summary.elapsedMs.rust, 7);
  assert.equal(hits.hit, true);
  assert.deepEqual(workloadTotals([rows[0]]), []);
  rows[0].samples.pop();
  assert.throws(() => workloadTotals(rows), /Missing benchmark rounds/);
});

test('Matrix keeps production timings separate, checks balanced pairs and recomputes summaries', async () => {
  const {checkPairing, checkSamples, matrixJobs} = await import('../benchmarks/blood/matrix-checks.mjs');
  const jobs = matrixJobs({pairs: 30, rates: [48000, 44100, 96000], web: true});
  assert.equal(jobs.length, 20);
  assert.equal(jobs.filter(job => job.suite === 'web').length, 1);
  assert.equal(jobs.filter(job => job.audit && job.suite === 'live').length, 3);
  assert.throws(() => matrixJobs({pairs: 11, rates: [48000], web: false}));
  assert.throws(() => matrixJobs({pairs: 12, rates: [48000, 48000], web: false}));
  const samples = Array.from({length: 6}, (_, i) => ({
    first: i % 2 ? 'rust' : 'blood', rust: {elapsedMs: 1}, blood: {elapsedMs: 1.5},
  }));
  const report = {metadata: {suite: 'e2e', pairs: 6, rust:'reference', blood:'candidate'}, totals: [],
    cases: [{name: 'sample', signature: {frames: 1024}, samples, summary: {elapsedMs: compare(samples, 'elapsedMs')}}]};
  checkSamples(report);
  assert.throws(() => checkPairing(report, {
    ...report, metadata: {...report.metadata, engineProfiles: {blood: 'unexpected'}},
  }), /Renderer profiles changed/);
  const audit = structuredClone(report);
  audit.metadata.audit = true;
  audit.cases[0].signature.processingStart = 0;
  checkPairing(report, audit);
  audit.cases[0].signature.frames++;
  assert.throws(() => checkPairing(report, audit), /Profiling changed/);
  audit.metadata.blood = 'other';
  assert.throws(() => checkPairing(report, audit), /environment changed/);
  samples[0].first = 'rust';
  assert.throws(() => checkSamples(report), /Unbalanced/);
  samples[0].first = 'blood';
  samples[1].blood.elapsedMs = 0.1;
  assert.throws(() => checkSamples(report), /Statistics differ/);
});

test('production overview separates profiled results and adjusts the full comparison family', async () => {
  const {overview, overviewMarkdown} = await import('../benchmarks/blood/overview.mjs');
  const {workloadTotals} = await import('../benchmarks/blood/stats.mjs');
  const order = Array.from({length: 30}, (_, i) => i + 1);
  const adjusted = medianInterval(order, 62);
  assert.equal(adjusted.low, 6);
  assert.equal(adjusted.high, 25);
  assert(62 * (1 - adjusted.coverage) <= .05);
  assert.equal(medianInterval(order.slice(0, 6), 62), null);
  assert.throws(() => medianInterval(order, 0));
  const jobs = Array.from({length: 10}, (_, i) => ({
    name: 'job-' + i, samples: order.map(j => ({rust:{elapsedMs: 100}, blood:{elapsedMs: j <= 8 ? 99 : 80}})),
  }));
  const main = {metadata: {suite:'e2e', comparison:'standalone', sampleRate:48000, audit:false},
    cases: jobs, totals: workloadTotals(jobs)};
  const profiled = {...main, metadata:{...main.metadata, audit:true}};
  const summary = overview([main, profiled]);
  assert.equal(summary.familySize, 10);
  assert.equal(summary.primary.summary.elapsedMs.rust, 1000);
  assert.equal(summary.primary.summary.elapsedMs.verdict, 'lower');
  assert.equal(summary.counts.unclear, 10);
  assert.match(overviewMarkdown(summary), /Bonferroni/);
});

test('queue pressure counts keep silent intervals and zero-gap sessions visible', async () => {
  const {playbackCounts} = await import('../benchmarks/blood/overview.mjs');
  const live = playbackCounts({metadata:{suite:'live'}, cases:[{name:'score', samples:[
    {rust:{packetTimesMs:[99,100]},blood:{packetTimesMs:[101,120]}},
    {rust:{packetTimesMs:[120,90]},blood:{packetTimesMs:[90,80]}},
  ]}]});
  assert.deepEqual(live.rows, [['score', 2, 1, 1, 1, 2]]);
  const player = playbackCounts({metadata:{suite:'companion'}, cases:[{name:'score', samples:[
    {rust:{gaps:0,gapMs:0},blood:{gaps:3,gapMs:64.203}},
    {rust:{gaps:0,gapMs:0},blood:{gaps:0,gapMs:0}},
  ]}]});
  assert.deepEqual(player.rows, [['score', 2, 0, 1, '0.00', '64.20']]);
});

test('A measured render must come from the selected build and match both stored audio files', async () => {
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {mkdirSync, writeFileSync} = await import('node:fs');
  const {scratchDirectory} = await import('./support/workspace.mjs');
  const {checkArtifacts} = await import('../benchmarks/blood/artifacts.mjs');
  const {sha256} = await import('../scripts/engine-pair.mjs');
  await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-bench-'));
  const out = join(scratch.path, 'renders');
  const renderHash = sha256('render');
  const engineBuildHash = sha256('engine');
  const samples = join(scratch.path, 'cache/schema/profile/renders', renderHash.slice(7));
  mkdirSync(out);
  mkdirSync(samples, {recursive:true});
  const pcm = Buffer.alloc(16);
  const wav = Buffer.alloc(60);
  const hashes = {nativePcmHash:sha256(pcm), encodedFileHash:sha256(wav)};
  const result = {...hashes, renderHash, measurements:{}, path:join(out, 'audio.wav'), manifestPath:join(out, 'manifest.json')};
  const manifest = {engineProfile:{engineBuildHash}, renderHash, output:hashes, range:{startFrame:0, endFrame:2}, measurements:{}};
  writeFileSync(result.path, wav);
  writeFileSync(result.manifestPath, JSON.stringify(manifest));
  writeFileSync(join(samples, 'native.pcm'), pcm);
  const verify = () => checkArtifacts(result, 'rust', engineBuildHash);
  assert.deepEqual(verify(), manifest);
  assert.throws(() => checkArtifacts(result, 'blood', engineBuildHash), /Unexpected renderer/);
  assert.throws(() => checkArtifacts(result, 'rust', sha256('other build')), /executable/);
  writeFileSync(result.path, wav.fill(1));
  assert.throws(verify, /WAV digest/);
  writeFileSync(result.path, wav.fill(0));
  writeFileSync(join(samples, 'native.pcm'), pcm.fill(1));
  assert.throws(verify, /Native PCM digest/);
});

test('Loading saved matrices verifies every digest and keeps the single-CPU control independent', async () => {
  const {readMatrix} = await import('../benchmarks/blood/matrix-io.mjs');
  const {matrixWorkloads, checkMatrixWorkloads} = await import('../benchmarks/blood/matrix-checks.mjs');
  const {comparisonDashboard} = await import('../benchmarks/blood/dashboard.mjs');
  const {workloadTotals} = await import('../benchmarks/blood/stats.mjs');
  const {scratchDirectory} = await import('./support/workspace.mjs');
  const {appendFileSync, mkdirSync, writeFileSync} = await import('node:fs');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-matrix-'));
  const save = (dir, stem, v) => writeFileSync(join(dir, stem + '.json'), JSON.stringify(v));
  function capture(cpus, speed) {
    const dir = join(scratch.path, String(cpus));
    mkdirSync(dir);
    save(dir, 'plan', {pairs: 20, rates: [48000], web: false});
    const {index, summary} = readMatrix(dir, {run(id, job, output) {
      mkdirSync(output);
      const metadata = {...job, comparison: 'standalone', revision: '01234567', parallelism: cpus, date: '2026-01-01T10:00:00Z'};
      const timing = ms => job.suite !== 'live' ? {elapsedMs: ms} : {
        elapsedMs: ms, packetTimesMs: Array(20).fill(1), packetMedianMs: 1, packetP95Ms: 1, packetTotalMs: 20,
      };
      const cases = matrixWorkloads[job.suite].map(name => {
        const samples = Array.from({length: job.pairs}, (_, n) => ({
          first: n % 2 ? 'rust' : 'blood', rust: timing(100), blood: timing(speed),
        }));
        const summary = Object.fromEntries(Object.keys(timing(1)).filter(k => k !== 'packetTimesMs')
          .map(k => [k, compare(samples, k)]));
        return {name, hit: name.endsWith('-hit'), signature: {frames: 1024}, samples, summary};
      });
      save(output, 'results', {metadata, cases, totals: workloadTotals(cases)});
    }});
    save(dir, 'matrix', index);
    save(dir, 'overview', summary);
    return readMatrix(dir);
  }
  const main = capture(4, 80);
  const control = capture(1, 110);
  assert.equal(main.summary.counts.lower, 18);
  assert.equal(control.summary.counts.higher, 18);
  const {metadata, cases} = main.reports[0];
  assert.throws(() => checkMatrixWorkloads({metadata, cases: cases.slice(1)}), /Incomplete/);
  assert.throws(() => checkMatrixWorkloads({metadata, cases: cases.map(c => ({...c, hit:false}))}), /cache state/);
  const page = comparisonDashboard([{label: 'Main', reports: main.reports}, {label: 'Control', reports: control.reports}]);
  assert.equal((page.match(/All production workloads/g) ?? []).length, 2);
  assert.equal((page.match(/each of the 18 production workloads/g) ?? []).length, 2);
  appendFileSync(join(scratch.path, '1', control.index[0].id, 'results.json'), '\n');
  assert.throws(() => readMatrix(join(scratch.path, '1')), /recorded digests/);
});

test('Companion onset follows the running audio clock, including late starts, splits and gaps', async () => {
  const {playbackTiming} = await import('../benchmarks/blood/player-timing.mjs');
  const rate = 48000;
  const first = {at: 195, when: 1, clock: 1.01, first: 0, last: 4800};
  const split = {at: 199, when: 1.11 + 1 / rate, clock: 1.014, first: 4800, last: 9600};
  const next = {at: 240, when: 1.23 + 1 / rate, clock: 1.055, first: 9600, last: 14400};
  const late = playbackTiming([first,split], 480, 100, rate);
  assert.equal(late.elapsedMs, 105);
  assert.equal(late.gaps, 0);
  assert.equal(late.gapMs, 0);
  const resumed = playbackTiming([first,split,next], 10560, 100, rate);
  assert(Math.abs(resumed.elapsedMs - (140 + 175 + 1000 / rate + 20)) < 1e-8);
  assert.equal(resumed.gaps, 1);
  assert(Math.abs(resumed.gapMs - 20) < 1e-8);
  assert.throws(() => playbackTiming([first], -1, 100, rate), /signal onset/);
});

test('The web matrix requires both engines to match raw master, signal and track evidence', async () => {
  const {checkSamples} = await import('../benchmarks/blood/matrix-checks.mjs');
  const digest = c => 'sha256:' + c.repeat(64);
  const rust = {pcmHash:digest('a'), wavHash:digest('f'), planes:[
    {name:'master', pcmHash:digest('a')}, {name:'track:kick', pcmHash:digest('b')}, {name:'signal', pcmHash:digest('c')},
  ]};
  const signature = {frames:480, tracks:['kick'], signal:true, rust, blood:structuredClone(rust)};
  const samples = Array.from({length:6}, (_, i) => ({
    first: i % 2 ? 'rust' : 'blood', rust:{elapsedMs:1}, blood:{elapsedMs:2},
  }));
  const cases = [{name:'score', signature, samples, summary:{elapsedMs:compare(samples, 'elapsedMs')}}];
  const check = () => checkSamples({metadata:{suite:'web',pairs:6}, cases, totals:[]});
  check();
  signature.blood.planes[1].pcmHash = digest('0');
  assert.throws(check, /Mismatched Wasm output/);
  signature.blood = structuredClone(rust);
  signature.blood.planes.pop();
  rust.planes.pop();
  assert.throws(check);
});

test('The five native stages have separate simultaneous intervals for one cold 48 kHz pass', async () => {
  const {overview, overviewMarkdown} = await import('../benchmarks/blood/overview.mjs');
  const metrics = ['commandSetupMs', 'planningAndCacheMs', 'dspMs', 'measurementAndEncodingMs', 'publicationMs'];
  const times = base => ({elapsedMs:500, ...Object.fromEntries(metrics.map((key, i) => [key, base * (i+1)]))});
  const jobs = Array.from({length:11}, (_, i) => ({
    name:'job-' + i, hit:i === 10,
    samples:Array.from({length:30}, (_, j) => ({rust:times(10), blood:times(i === 10 ? 100 : 6 + j/10)})),
  }));
  const profiled = {metadata:{suite:'e2e', comparison:'standalone', audit:true, sampleRate:48000}, cases:jobs};
  const summary = overview([profiled]);
  assert.equal(summary.familySize, 0);
  assert.equal(summary.primary, null);
  assert.deepEqual(summary.stages.map(row => row.metric), metrics);
  const x = summary.stages[2].summary.elapsedMs;
  assert.equal(x.rust, 300);
  assert(Math.abs(x.blood - 223.5) < 1e-8);
  assert.equal(x.verdict, 'lower');
  assert.equal(x.interval.coverage, medianInterval(Array.from({length:30}, (_, j) => j), 5).coverage);
  assert(5 * (1 - x.interval.coverage) <= .05);
  assert.match(overviewMarkdown(summary), /Profiled native stages/);
  assert.deepEqual(overview([{...profiled, cases:jobs.slice(1)}]).stages, []);
  profiled.metadata.sampleRate = 96000;
  assert.deepEqual(overview([profiled]).stages, []);
});

test('Every matrix subprocess verifies the original executable digests', async () => {
  const {checkEnginePair, sha256} = await import('../scripts/engine-pair.mjs');
  const {readFileSync} = await import('node:fs');
  const stub = bin => ({bin, sha256: sha256(readFileSync(bin))});
  const rust = stub('scripts/engine.mjs');
  const blood = stub('scripts/engine-pair.mjs');
  assert.deepEqual(checkEnginePair({rust, blood}), {rust, blood});
  assert.throws(() => checkEnginePair({rust, blood: {...blood, bin:rust.bin}}), /changed/);
  assert.throws(() => checkEnginePair({rust, blood:rust}), /independent/);
});

test('A partial job stays private and interrupted summary publication resumes without clobbering files', async () => {
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {existsSync, mkdirSync, readFileSync, writeFileSync} = await import('node:fs');
  const {scratchDirectory} = await import('./support/workspace.mjs');
  const {publishRun, publishSummary} = await import('../benchmarks/blood/matrix-io.mjs');
  await using dir = await scratchDirectory(join(tmpdir(), 'audiocode-publish-'));
  const id = 'e2e-48000';
  const output = join(dir.path, id);
  const generate = draft => {
    mkdirSync(draft);
    writeFileSync(join(draft, 'results.json'), '{}');
  };
  {
    await using work = await scratchDirectory(join(dir.path, '.working-'));
    assert.throws(() => publishRun(work.path, output, id, generate), /Missing job file/);
    assert(!existsSync(output));
    publishSummary(work.path, dir.path, 'overview.json', 'original');
  }
  await using retry = await scratchDirectory(join(dir.path, '.working-'));
  publishRun(retry.path, output, id, draft => {
    generate(draft);
    for (const ext of ['html','md']) writeFileSync(join(draft, 'report.' + ext), 'report');
  });
  assert.equal(readFileSync(join(output, 'report.md'), 'utf8'), 'report');
  assert.throws(() => publishRun(retry.path, output, id, generate), /Refusing/);
  publishSummary(retry.path, dir.path, 'overview.json', 'original');
  assert.throws(() => publishSummary(retry.path, dir.path, 'overview.json', 'changed'), /Refusing/);
  assert.equal(readFileSync(join(dir.path, 'overview.json'), 'utf8'), 'original');
});

test('A resumed matrix detects changes in the SDK or Companion even with identical CLI entry files', async () => {
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {mkdirSync, readFileSync, writeFileSync} = await import('node:fs');
  const {scratchDirectory} = await import('./support/workspace.mjs');
  const {runtimeDigest} = await import('../benchmarks/blood/artifacts.mjs');
  const {checkPairing} = await import('../benchmarks/blood/matrix-checks.mjs');
  await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-runtime-'));
  const dirs = ['installed','checkout'].map(folder => join(scratch.path, folder));
  for (const dist of dirs) {
    mkdirSync(join(dist, 'dev/companion'), {recursive:true});
    writeFileSync(join(dist, 'cli.js'), 'entry');
    writeFileSync(join(dist, 'index.js'), 'sdk');
    writeFileSync(join(dist, 'dev/companion/index.html'), 'ui');
  }
  const sdkRuntime = runtimeDigest(dirs[0]);
  assert.equal(sdkRuntime, runtimeDigest(dirs[1]));
  const report = {metadata:{suite:'e2e', sdkRuntime}};
  for (const name of ['dev/companion/index.html','index.js']) {
    const file = join(dirs[1], name);
    const original = readFileSync(file);
    writeFileSync(file, 'changed');
    const changed = {metadata:{suite:'e2e', sdkRuntime:runtimeDigest(dirs[1])}};
    assert.throws(() => checkPairing(report, changed), /sdkRuntime/);
    writeFileSync(file, original);
  }
  assert.equal(sdkRuntime, runtimeDigest(dirs[1]));
});
