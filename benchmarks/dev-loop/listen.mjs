// Run after a release build. Drive the installed CLI and the same loopback
// endpoints as Companion. No browser, sound device or model inference required.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs, promisify} from 'node:util';
import {decodeWav} from '../../scripts/production-quality-oracles.mjs';
import {startDev, stopDev} from '../../tests/support/dev-process.ts';
import {scratchDirectory} from '../../verification/support/workspace.mjs';

const {positionals, values: {separate}} = parseArgs({
  allowPositionals: true, options: {separate: {type: 'boolean'}},
});
const runs = Number(positionals[0] ?? 5);
assert(positionals.length <= 1 && Number.isSafeInteger(runs) && runs > 0, 'Expected a positive run count');
await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-listen-'));
const cwd = join(scratch.path, 'song');
const entry = join(cwd, 'audiocode.project.ts');
const env = {...process.env, AUDIOCODE_ENGINE: '', npm_config_cache: join(scratch.path, 'npm-cache')};
const exec = promisify(execFile);
async function run(command, args, directory = cwd) {
  const {stdout} = await exec(command, args, {cwd: directory, env, timeout: 180_000});
  const result = JSON.parse(stdout);
  assert.notEqual(result.ok, false);
  return result;
}
const now = () => performance.now();
const start = now();
const init = await run(process.execPath, [resolve('dist/cli.js'), 'init', cwd, '--offline', '--json'], scratch.path);
assert.equal(init.state, 'ready');
console.log('Offline init including local pack (ms)', Math.round(now() - start));
const sketch = await readFile(join(cwd, init.firstPreview.recipe), 'utf8');
const cli = join(cwd, 'node_modules/.bin/audiocode');

function verify(bytes) {
  const {pcm, frames, rate} = decodeWav(bytes);
  assert.equal(rate, 48000);
  assert(pcm.every(channel => channel.some(sample => Math.abs(sample) > 0.001)), 'Silent audio');
  return frames;
}

async function firstAudio(url) {
  const {origin, hash} = new URL(url);
  const headers = {Origin: origin, 'Content-Type': 'application/json'};
  async function request(path, body) {
    const response = await fetch(origin + path, {headers, signal: AbortSignal.timeout(10000),
      ...(body && {method: 'POST', body: JSON.stringify(body)})});
    assert(response.ok, path + ' failed with ' + response.status);
    return response;
  }
  const auth = await request('/api/bootstrap', {capability: hash.slice('#bootstrap='.length)});
  headers.Cookie = auth.headers.get('set-cookie').split(';')[0];
  const {selected} = await auth.json();
  const listener = 'benchmark_listener';
  await (await request('/api/workspace/select', {listener, project: selected, intent: 1})).json();
  const deadline = now() + 10000;
  let workspace;
  do {
    if (now() > deadline) throw Error('Timed out preparing the sketch');
    await delay(5);
    ({workspace} = await (await request('/api/workspace?listener=' + listener)).json());
    assert.notEqual(workspace.status, 'error', workspace.error?.message);
  } while (workspace.status !== 'ready');
  const base = workspace.basePath;
  const {state} = await (await request(base + '/api/state')).json();
  const {excerpt, error} = await (await request(base + '/api/excerpts', {
    revision: state.revision, transportEpoch: 1, startSeconds: 0,
    playbackMode: 'interactive', playbackProfile: 'interactive-audition-v3',
  })).json();
  assert.equal(excerpt?.revision, state.revision, error?.message);
  return Buffer.from(await (await request(base + excerpt.url)).arrayBuffer());
}

const rows = [];
const hashes = new Set();
for (let i = 0; i < runs; i++) {
  // Change the kick on every save to avoid timing a repeated render cache hit.
  const source = sketch.replace('hz(52)', 'hz(' + (52 + i / 10) + ')');
  const saved = now();
  await writeFile(entry, source);
  if (separate) {
    await run('npm', ['run', '--silent', 'check']);
    await run('npm', ['run', '--silent', 'build']);
  }
  const dev = await startDev(entry, undefined, cli, env, separate ? [] : ['--check', '--reuse']);
  try {
    const started = now();
    const audio = await firstAudio(dev.startup.url);
    const received = now();
    verify(audio);
    const audition = now();
    const result = separate
      ? await run('npm', ['run', '--silent', 'audition', '--', '1', '2'])
      : await run(process.execPath, ['node_modules/audiocode/dist/agent-docs/recipes/passage.mjs', entry, '1', '2']);
    const wav = await readFile(result.wav);
    const ended = now();
    assert.equal(verify(wav), 4 * 48000);
    hashes.add(result.renderHash);
    assert.equal(hashes.size, i + 1, 'Expected a fresh take');
    rows.push({saveToServer: started - saved,
      firstBuffer: received - started, saveToAudio: received - saved, audition: ended - audition});
  } finally {
    await stopDev(dev);
  }
}
const median = {};
for (const key of Object.keys(rows[0])) {
  const sorted = rows.map(row => row[key]).sort((a, b) => a - b);
  median[key] = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
  for (const row of [...rows, median]) row[key] = Math.round(row[key]);
}
console.log(separate ? 'Separate commands (ms)' : 'Checked preview and direct audition (ms)');
console.table({...rows, median});
