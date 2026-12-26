import assert from 'node:assert/strict';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync } from 'node:fs';
import { engineBackend } from '../packages/sdk/src/engine-backend.ts';

// Include the complete production dependency closure, including dependencies
// whose code is bundled into the companion and whose package is not shipped.
const root = resolve('.'), sections = [], seen = new Set();
async function notices(directory, label) {
  const names = (await readdir(directory)).filter(name => /^(licen[cs]e|copying|notice|thirdpartynoticetext|third-party-license|copyright|ofl)([._-]|$)/i.test(name)).sort();
  assert(names.length, `missing license text for ${label}`);
  for (const name of names) {
    sections.push(`## ${label} — ${name}\n\n${await readFile(join(directory, name), 'utf8')}`);
  }
}
async function visit(directory) {
  directory = await realpath(directory);
  if (seen.has(directory)) return;
  seen.add(directory);
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (pkg.name === 'react-remove-scroll-bar') {
    assert.equal(pkg.version, '2.3.8', 'review the vendored license after upgrading');
    const license = await readFile('third-party/react-remove-scroll-bar-LICENSE', 'utf8');
    assert(license.includes('Permission is hereby granted'), 'missing vendored MIT notice');
    sections.push(`## ${pkg.name}@${pkg.version}\n\n${license}`);
  } else await notices(directory, `${pkg.name}@${pkg.version}`);
  await dependencies(directory, pkg);
}
async function dependencies(directory, pkg) {
  const require = createRequire(join(directory, 'package.json'));
  for (const name of Object.keys(pkg.dependencies ?? {}).sort()) {
    // Resolve package.json via Node's search paths even when exports hide it.
    let found;
    for (const parent of require.resolve.paths(name) ?? []) {
      const candidate = join(parent, name);
      try { await readFile(join(candidate, 'package.json')); found = candidate; break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    assert(found, `missing installed dependency ${name} of ${pkg.name}`);
    await visit(found);
  }
}
for (const directory of [root, join(root, 'packages/companion')]) {
  await dependencies(directory, JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')));
}
// Tailwind is a build dependency, but its generated stylesheet ships as well.
await visit(join(root, 'node_modules/tailwindcss'));
// Vite injects browser preload code and Rolldown emits runtime helpers.
// Include their own notice files without traversing unrelated build tools.
const companionRequire = createRequire(join(root, 'packages/companion/package.json'));
const viteManifest = companionRequire.resolve('vite/package.json');
const rolldownManifest = createRequire(viteManifest).resolve('rolldown/package.json');
for (const manifest of [viteManifest, rolldownManifest]) {
  const { name, version } = JSON.parse(await readFile(manifest, 'utf8'));
  await notices(dirname(manifest), `${name}@${version} (browser helpers)`);
}
// A native tarball may contain both engines. Blood-only builds have no
// dependency on Cargo or its local cache.
const web = process.argv.includes('--web');
const hasNative = name => !web && globSync('native/*/' + name).length > 0;
const rust = engineBackend() === 'rust' || hasNative('audio-engine') ||
  (!web && existsSync('engine/target/release/audio-engine'));
const blood = engineBackend() === 'blood' || hasNative('audio-engine-blood') ||
  (!web && existsSync('engine/target/blood/release/audio-engine'));
if (blood) {
  for (const file of ['LICENSE', 'UNICODE-LICENSE.txt', 'THIRD-PARTY-NOTICES.md']) {
    sections.push('## Blood 0.0.23 — ' + file + '\n\n' + await readFile('third-party/blood/' + file, 'utf8'));
  }
  sections.push('## Browser math kernels\n\n' + await readFile('third-party/blood/WEB-MATH-NOTICES.txt', 'utf8'));
}
if (rust) {
  // Cargo's locked offline graph also includes build/proc-macro dependencies.
  // Including their notices is conservative and avoids guessing linker reachability.
  const cargo = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1', '--manifest-path', 'engine/Cargo.toml'], { encoding: 'utf8' }));
  for (const pkg of cargo.packages.filter(pkg => pkg.source).sort((a, b) => a.id.localeCompare(b.id))) {
    // These crates omit their workspace notices from the published archive.
    // Pinned upstream revisions from .cargo_vcs_info.json:
    // wasmi 852223aee0503646a45a89866de6f348e02d15a4
    // wasm-tools e66235859a6ec0502bf6f9dcc358953eda4cafcc
    if (/^wasmi(_core|_collections|_ir)?$/.test(pkg.name) || pkg.name === 'wasmparser') {
      const parser = pkg.name === 'wasmparser';
      assert.equal(pkg.version, parser ? '0.228.0' : '0.47.2', 'review the pinned workspace notice');
      const file = parser ? 'wasmparser-LICENSE-MIT' : 'wasmi-LICENSE-MIT';
      const license = await readFile('third-party/' + file, 'utf8');
      assert(license.includes('Permission is hereby granted'));
      sections.push("## " + pkg.name + "@" + pkg.version + " (Rust) — " + file + "\n\n" + license);
      continue;
    }
    await notices(dirname(pkg.manifest_path), `${pkg.name}@${pkg.version} (Rust)`);
  }
}
for (const [label, file] of [
  ['shadcn/ui (adapted companion components)', 'third-party/shadcn-ui-LICENSE'],
  ['Versilian Community Sample Library (see stock/README.md)', 'stock/CC0.txt'],
  ['Signalsmith Stretch', 'engine/native/stretch/vendor/LICENSE-stretch.txt'],
  ['Signalsmith Linear', 'engine/native/stretch/vendor/signalsmith-linear/LICENSE.txt'],
]) sections.push(`## ${label}\n\n${await readFile(file, 'utf8')}`);
await writeFile(web ? 'web/dist/THIRD_PARTY_NOTICES.txt' : 'dist/THIRD_PARTY_NOTICES.txt', 'AudioCode bundled third-party notices\n\nDependency licenses apply to their respective components.\n\n' + sections.join('\n\n---\n\n') + '\n');
console.log(JSON.stringify({ ok: true, notices: sections.length }));
