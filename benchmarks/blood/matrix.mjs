// Run sequentially. A partial run can resume from the last complete report.
// Verification reads only the measurements and works without either engine.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {dashboard} from './dashboard.mjs';
import {overviewMarkdown} from './overview.mjs';
import {readMatrix} from './matrix-io.mjs';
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
function save(file, value) {
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
}
if (!existing) {
  matrixJobs(plan);
  save('plan.json', plan);
}
if (!values.verify) assert(!existsSync(join(dir, 'matrix.json')), 'Matrix already complete');
console.log('Matrix directory', dir);
// Share one immutable pair for the duration of this invocation. In particular
// a full LTO link can take longer than a short benchmark. Never execute a
// binary from a previous report, even when resuming an interrupted matrix.
const build = values.verify ? null : await import('../../scripts/engine-pair.mjs');
await using scratch = values.verify ? null :
  await (await import('../../verification/support/workspace.mjs')).scratchDirectory(join(base, 'engines-'));
let engines;
function run(id, job, output) {
  console.log(new Date().toISOString(), 'Starting', id);
  const native = job.suite !== 'web';
  if (native) engines ??= build.enginePair(scratch.path);
  execFileSync(process.execPath, ['benchmarks/blood/run.mjs', '--output', output, '--suite', job.suite,
    '--rate', String(job.sampleRate), '--pairs', String(job.pairs), job.audit ? '--audit' : '--no-audit',
    ...(native ? ['--matrix-engines'] : [])],
  native ? {input: JSON.stringify(engines), stdio: ['pipe', 'inherit', 'inherit']} : {stdio: 'inherit'});
}
const {reports, index, summary} = readMatrix(dir, {run: values.verify ? undefined : run, log: console.log});
if (!values.verify) {
  save('overview.json', summary);
  writeFileSync(join(dir, 'report.md'), overviewMarkdown(summary), {flag: 'wx'});
  writeFileSync(join(dir, 'report.html'), dashboard(reports), {flag: 'wx'});
  save('matrix.json', index);
}
const pairs = reports.reduce((n, r) => n + r.cases.length * r.metadata.pairs, 0);
console.log(JSON.stringify({ok: true, dir, runs: reports.length, measuredPairs: pairs}));
