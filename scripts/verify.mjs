import {spawnSync} from 'node:child_process';
import {existsSync, globSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative, resolve} from 'node:path';
import {run} from 'node:test';
import {spec} from 'node:test/reporters';
import {parseArgs} from 'node:util';
import {scratchDirectory} from '../verification/support/workspace.mjs';
import {engineBackend, localEngineFile} from '../packages/sdk/src/engine-backend.ts';
import {discover, suites} from './test-suites.mjs';

function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, {stdio: 'inherit', ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stdout) process.stderr.write(result.stdout);
    throw new Error(`${executable} ${args.join(' ')} failed (${result.signal ?? result.status})`);
  }
  return result.stdout;
}
const npm = task => command('npm', ['run', task]);

// The TypeScript incremental cache alone won't notice manually removed output.
// Include transitive sources such as Companion's mix validator and SDK JSON.
function compile() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const files = command(process.execPath, ['node_modules/typescript/bin/tsc',
      '-p', 'tsconfig.tests.json', '--listFiles'], {stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8'});
    const missing = files.trim().split(/\r?\n/).map(file => relative('.', file))
      .filter(file => /^(tests|packages|scripts)\/.+\.(ts|json)$/.test(file) && !file.endsWith('.d.ts'))
      .map(file => join('dist-tests', file.replace(/\.ts$/, '.js')))
      .find(file => !existsSync(file));
    if (!missing) return;
    if (attempt) throw new Error(`Missing compiled output: ${missing}`);
    console.warn(`Rebuilding missing output: ${missing}`);
    rmSync('dist-tests/tests.tsbuildinfo', {force: true});
  }
}

async function nodeTests(files, pattern) {
  await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-tests-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = scratch.path;
  try {
    await runCases(files, pattern);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

async function runCases(files, pattern) {
  const stream = run({files, concurrency: 4, testNamePatterns: pattern});
  // Node counts an empty file as one pass in its aggregate summary.
  // Child summaries report the real case count, excluding skips and todos.
  let executed = 0;
  let success = false;
  stream.on('test:summary', summary => {
    if (summary.file) executed += summary.counts.passed + summary.counts.failed;
    else success = summary.success;
  });
  for await (const line of stream.compose(spec)) process.stdout.write(line);
  if (!success) throw new Error('Node test suite failed');
  if (!executed) throw new Error(`No test cases ran for ${pattern ?? files.join(', ')}`);
}

const [task, ...args] = process.argv.slice(2);
const {positionals, values} = parseArgs({args, allowPositionals: true, options: {
  'test-name-pattern': {type: 'string', short: 't'},
  blood: {type: 'boolean'},
}});
if (values.blood) process.env.AUDIOCODE_BACKEND = 'blood';
const backend = engineBackend();
const all = discover();
const full = task === 'full';
const regular = task === 'test' || full;
const pattern = values['test-name-pattern'];
if (pattern !== undefined && (regular || task === 'check' || task === 'compile' || !pattern)) {
  throw new Error('Use npm run test:focus -- <test-file> --test-name-pattern <regexp>');
}
if (positionals.length && task !== 'focus') throw new Error(`Unexpected arguments: ${positionals.join(' ')}`);

let selected;
if (task === 'focus') {
  selected = positionals.map(file => file.replace(/^(\.\/)?tests\//, '').replace(/\.test\.ts$/, ''));
  if (!selected.length) throw new Error('Specify at least one test source');
  for (const name of selected) if (!all.includes(name)) throw new Error(`Unknown test: ${name}`);
} else if (full) selected = all;
else if (task === 'test') selected = [...suites.sdk, ...suites.scheduler, ...suites.smoke];
else if (task === 'e2e') selected = [...suites.native, ...suites.bundled, ...suites.scheduler, ...suites.smoke];
else if (task === 'check' || task === 'compile') selected = [];
else if (Object.hasOwn(suites, task)) selected = suites[task];
else throw new Error(`Unknown suite: ${task}`);

compile();
if (regular || task === 'check') npm('check:docs');
if (task === 'check' || full) {
  command(process.execPath, ['scripts/generate-fixtures.mjs', '--check']);
  if (!full) npm('check:companion'); // build:sdk also type-checks Companion
  npm('check:engine');
}
if (selected.length) {
  if (selected.some(name => suites.bundled.includes(name))) npm('build:sdk');
  if (selected.some(name => !suites.sdk.includes(name) && !suites.scheduler.includes(name))) {
    npm('build:engine');
    // Local suites must exercise this build even beside staged release binaries.
    process.env.AUDIOCODE_ENGINE = resolve(process.env.CARGO_TARGET_DIR ?? 'engine/target', localEngineFile(backend));
  }
  const files = selected.map(name => `dist-tests/tests/${name}.test.js`);
  if (regular) files.push(...globSync('verification/**/*.test.mjs'));
  await nodeTests(files, pattern);
}
if (regular) npm('test:companion');
if (full) {
  npm('test:engine');
  if (backend === 'rust') npm('test:stretch');
}
