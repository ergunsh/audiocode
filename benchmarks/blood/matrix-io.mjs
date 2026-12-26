// Recheck the plan, raw observations, aggregate statistics and byte
// digests before showing or combining a saved matrix. Only the benchmark
// launcher supplies a callback to execute missing jobs.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, linkSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {overview} from './overview.mjs';
import {checkMatrixWorkloads, checkPairing, checkSamples, matrixJobs} from './matrix-checks.mjs';

// Generate each job under our own scratch directory on the same filesystem.
// A crash can leave a private draft, but never a half-written completed job.
export function publishRun(scratch, output, id, generate) {
  assert(!existsSync(output), 'Refusing to overwrite an existing job ' + id);
  const draft = join(scratch, id);
  generate(draft);
  for (const name of ['results.json', 'report.html', 'report.md']) {
    assert(existsSync(join(draft, name)), 'Missing job file ' + name);
  }
  renameSync(draft, output);
}

// Link individual files only after the write completes. The index is last.
// When resuming during publication, accept an identical file and never
// overwrite a partial, changed or unrelated one.
export function publishSummary(scratch, dir, file, text) {
  const target = join(dir, file);
  if (existsSync(target)) {
    assert(readFileSync(target, 'utf8') === text, 'Refusing to overwrite ' + file);
    return;
  }
  const draft = join(scratch, file);
  writeFileSync(draft, text, {flag: 'wx'});
  linkSync(draft, target);
}

export function readMatrix(dir, {run, log = () => {}} = {}) {
  const plan = JSON.parse(readFileSync(join(dir, 'plan.json')));
  const jobs = matrixJobs(plan);
  const reports = [];
  const index = [];
  for (const {id, ...job} of jobs) {
    const output = join(dir, id);
    const result = join(output, 'results.json');
    if (run && !existsSync(result)) run(id, job, output);
    const bytes = readFileSync(result);
    const report = JSON.parse(bytes);
    for (const [option, value] of Object.entries(job)) assert.equal(report.metadata[option], value, id);
    checkMatrixWorkloads(report);
    checkSamples(report);
    if (reports.length) checkPairing(reports[0], report);
    const production = reports.find(({metadata: m}) => !m.audit && m.suite === job.suite && m.sampleRate === job.sampleRate);
    if (production) checkPairing(production, report);
    reports.push(report);
    index.push({id, sha256: createHash('sha256').update(bytes).digest('hex')});
    log(new Date().toISOString(), 'Checked', id);
  }
  const summary = overview(reports);
  if (!run) {
    assert.deepEqual(summary, JSON.parse(readFileSync(join(dir, 'overview.json'))), 'Aggregate results changed');
    assert.deepEqual(index, JSON.parse(readFileSync(join(dir, 'matrix.json'))), 'Results differ from the recorded digests');
  }
  return {reports, index, summary};
}
