// Run sequentially. A partial run can resume from the last complete report.
// Verification reads only the measurements and works without either engine.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {dashboard} from './dashboard.mjs';
import {overview, overviewMarkdown} from './overview.mjs';
import {checkPairing, checkSamples, matrixJobs} from './matrix-checks.mjs';

const {values} = parseArgs({allowNegative: true, options: {
  rate: {type: 'string'}, web: {type: 'boolean'}, pairs: {type: 'string'},
  resume: {type: 'string'}, verify: {type: 'string'},
}});
const existing = values.resume ?? values.verify;
assert(!existing || Object.keys(values).length === 1, 'Use --resume or --verify with a matrix directory only');
const base = resolve('.audio/benchmarks/blood');
if (!existing) mkdirSync(base, {recursive: true});
const dir = existing ? resolve(existing) : mkdtempSync(join(base, 'matrix-'));
const plan = existing ? JSON.parse(readFileSync(join(dir, 'plan.json'))) : {
  rates: values.rate ? [Number(values.rate)] : [48000, 44100, 96000],
  pairs: Number(values.pairs ?? 20), web: values.web ?? true,
};
const jobs = matrixJobs(plan);
function save(file, value) {
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
}
if (!existing) save('plan.json', plan);
if (!values.verify) assert(!existsSync(join(dir, 'matrix.json')), 'Matrix already complete');
console.log('Matrix directory', dir);
const reports = [];
const index = [];
for (const {id, ...job} of jobs) {
  const output = join(dir, id);
  const result = join(output, 'results.json');
  if (!values.verify && !existsSync(result)) {
    console.log(new Date().toISOString(), 'Starting', id);
    execFileSync(process.execPath, ['benchmarks/blood/run.mjs', '--output', output, '--suite', job.suite,
      '--rate', String(job.sampleRate), '--pairs', String(job.pairs), job.audit ? '--audit' : '--no-audit'],
    {stdio: 'inherit'});
  }
  const bytes = readFileSync(result);
  const report = JSON.parse(bytes);
  for (const [option, value] of Object.entries(job)) assert.equal(report.metadata[option], value, id);
  checkSamples(report);
  if (reports.length) checkPairing(reports[0], report);
  const production = reports.find(({metadata: m}) => !m.audit && m.suite === job.suite && m.sampleRate === job.sampleRate);
  if (production) checkPairing(production, report);
  reports.push(report);
  index.push({id, sha256: createHash('sha256').update(bytes).digest('hex')});
  console.log(new Date().toISOString(), 'Checked', id);
}
const summary = overview(reports);
if (values.verify) {
  assert.deepEqual(summary, JSON.parse(readFileSync(join(dir, 'overview.json'))), 'Aggregate results changed');
  assert.deepEqual(index, JSON.parse(readFileSync(join(dir, 'matrix.json'))), 'Results differ from the recorded digests');
} else {
  save('overview.json', summary);
  writeFileSync(join(dir, 'report.md'), overviewMarkdown(summary), {flag: 'wx'});
  writeFileSync(join(dir, 'report.html'), dashboard(reports), {flag: 'wx'});
  save('matrix.json', index);
}
const pairs = reports.reduce((n, r) => n + r.cases.length * r.metadata.pairs, 0);
console.log(JSON.stringify({ok: true, dir, runs: reports.length, measuredPairs: pairs}));
