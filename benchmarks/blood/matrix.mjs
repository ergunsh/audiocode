// Run sequentially. A partial run can resume from the last complete report.
// Verification reads only the measurements and works without either engine.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {dashboard} from './dashboard.mjs';
import {overviewMarkdown} from './overview.mjs';
import {publishRun, publishSummary, readMatrix} from './matrix-io.mjs';
import {matrixJobs} from './matrix-checks.mjs';

const {values} = parseArgs({allowNegative: true, options: {
  rate: {type: 'string'}, web: {type: 'boolean'}, pairs: {type: 'string'},
  resume: {type: 'string'}, verify: {type: 'string'},
}});
const existing = values.resume ?? values.verify;
assert(!existing || Object.keys(values).length === 1, 'Use --resume or --verify with a matrix directory only');
const base = resolve('.audio/benchmarks/blood');
if (!existing) mkdirSync(base, {recursive: true});
const dir = existing ? resolve(existing) : mkdtempSync(join(base, 'matrix-'));
const plan = {
  rates: values.rate ? [Number(values.rate)] : [48000, 44100, 96000],
  pairs: Number(values.pairs ?? 20), web: values.web ?? true,
};
if (!existing) {
  matrixJobs(plan);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n', {flag: 'wx'});
}
if (!values.verify) assert(!existsSync(join(dir, 'matrix.json')), 'Matrix already complete');
console.log('Matrix directory', dir);
// Share one immutable pair for the duration of this invocation. In particular
// a full LTO link can take longer than a short benchmark. Never execute a
// binary from a previous report, even when resuming an interrupted matrix.
const build = values.verify ? null : await import('../../scripts/engine-pair.mjs');
await using scratch = values.verify ? null :
  await (await import('../../verification/support/workspace.mjs')).scratchDirectory(join(dir, '.working-'));
let engines;
function run(id, job, output) {
  console.log(new Date().toISOString(), 'Starting', id);
  const native = job.suite !== 'web';
  if (native) engines ??= build.enginePair(scratch.path);
  publishRun(scratch.path, output, id, draft => {
    execFileSync(process.execPath, ['benchmarks/blood/run.mjs', '--output', draft, '--suite', job.suite,
      '--rate', String(job.sampleRate), '--pairs', String(job.pairs), job.audit ? '--audit' : '--no-audit',
      ...(native ? ['--matrix-engines'] : [])],
    native ? {input: JSON.stringify(engines), stdio: ['pipe', 'inherit', 'inherit']} : {stdio: 'inherit'});
  });
  console.log('Report and raw paired samples:', output);
}
const {reports, index, summary} = readMatrix(dir, {run: values.verify ? undefined : run, log: console.log});
if (!values.verify) {
  const publish = (name, data) => publishSummary(scratch.path, dir, name, data);
  publish('overview.json', JSON.stringify(summary, null, 2) + '\n');
  publish('report.md', overviewMarkdown(summary));
  publish('report.html', dashboard(reports));
  publish('matrix.json', JSON.stringify(index, null, 2) + '\n');
}
const pairs = reports.reduce((n, r) => n + r.cases.length * r.metadata.pairs, 0);
console.log(JSON.stringify({ok: true, dir, runs: reports.length, measuredPairs: pairs}));
