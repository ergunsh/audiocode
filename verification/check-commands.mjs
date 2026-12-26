// Exercise incremental compilation and failures against a disposable copy.
// Never mutate SDK code, fixtures or build output in the developer's checkout.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {appendFile, cp, mkdir, readFile, readdir, symlink, unlink, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {scratchDirectory} from './support/workspace.mjs';

await using copy = await scratchDirectory(join(tmpdir(), 'audiocode-command-check-'));
const at = path => join(copy.path, path);
for (const path of ['package.json', 'tsconfig.json', 'tsconfig.tests.json', 'packages/sdk/src',
  'packages/companion/src', 'tests', 'engine/tests/fixtures', 'verification/support',
  'scripts/verify.mjs', 'scripts/test-suites.mjs', 'scripts/generate-fixtures.mjs', 'scripts/sample-projects.mjs']) {
  await cp(path, at(path), {recursive: true});
}
await symlink(resolve('node_modules'), at('node_modules'), 'dir');
await mkdir(at('tmp'));

async function check(args, expectedFailure) {
  const started = Date.now();
  const result = spawnSync('npm', ['run', ...args], {cwd: copy.path, encoding: 'utf8',
    env: {...process.env, TMPDIR: at('tmp'), NODE_DISABLE_COMPILE_CACHE: '1', npm_config_cache: at('npm-cache')}});
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expectedFailure ? 1 : 0, output);
  if (expectedFailure) assert.match(output, expectedFailure);
  assert.deepEqual(await readdir(at('tmp')), []);
  console.log(`Verified ${args.join(' ')} in ${Date.now()-started} ms`, expectedFailure ?? '');
}

await check(['check:fixtures']);
await check(['check:fixtures']);
await unlink(at('dist-tests/packages/sdk/src/ir.js'));
await check(['check:fixtures']);
const ir = at('packages/sdk/src/ir.ts');
const original = await readFile(ir, 'utf8');
await writeFile(ir, original.replace('canonicalStringify(ir);', 'canonicalStringify(ir) + " ";'));
await check(['check:fixtures'], /stale IR fixtures/);
await writeFile(ir, original);
await check(['test:focus', '--', 'sdk', '-t', 'typed units']);
await check(['test:sdk', '--', '--test-name-pattern=never-match-this-typo'], /No test cases ran/);
await appendFile(at('tests/sdk.test.ts'), '\ntest("fresh failure", () => assert.fail("changed SDK test"));\n');
await check(['test:sdk'], /changed SDK test/);
await writeFile(at('tests/unassigned.test.ts'), '');
await check(['test:compile'], /Assign tests in scripts\/test-suites.mjs: unassigned/);
