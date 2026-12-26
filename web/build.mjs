import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { engineBackend } from '../packages/sdk/src/engine-backend.ts';

const target = 'wasm32-unknown-unknown';
const out = resolve(process.env.CARGO_TARGET_DIR ?? 'engine/target');
const blood = engineBackend() === 'blood';
const wasm = resolve(out, blood ? 'blood' : '.', target, 'release/audio_engine.wasm');
if (blood) {
  await mkdir(dirname(wasm), { recursive: true });
  const env = { ...process.env, BLOOD_WASM_LD: resolve('scripts/blood-wasm-link.sh') };
  delete env.BLOOD_CPU; // Native target features do not apply to wasm32.
  execFileSync('blood', ['build', 'audiocode', '--emit', 'cdylib', '--target', target, '--release', '-o', wasm],
    { cwd: 'engine/blood', env, stdio: 'inherit' });
} else {
  execFileSync('cargo', [
    'rustc', '--offline', '--locked', '--target', target, '--lib', '--crate-type', 'cdylib',
    '--release', '--manifest-path', 'engine/Cargo.toml', '--',
    '-C', 'link-arg=--max-memory=536870912', '-C', 'link-arg=-zstack-size=4194304',
  ], { stdio: 'inherit' });
}

await build({
  root: 'web', base: './', configFile: false,
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': resolve('packages/companion/src') } },
});
// The compiler and engine are static assets. Only the isolated worker executes
// them. Keep them out of the application's main thread and native package.
const platform = resolve('web/src/platform.ts');
const worker = await build({
  root: 'web', configFile: false,
  resolve: { alias: { 'node:path': platform, 'node:url': platform, 'node:crypto': platform } },
  build: {
    write: false, target: 'es2022',
    lib: { entry: resolve('web/src/worker.ts'), name: 'AudioCodeWorker', formats: ['iife'] },
  },
});
const bundle = (Array.isArray(worker) ? worker[0] : worker).output[0].code;
const compiler = await readFile('node_modules/typescript/lib/typescript.js', 'utf8');
await writeFile('web/dist/compiler.js', compiler + '\n;\n' + bundle);
await copyFile(wasm, 'web/dist/engine.wasm');
await copyFile('LICENSE', 'web/dist/LICENSE');
execFileSync(process.execPath, ['scripts/build-third-party-notices.mjs', '--web'], { stdio: 'inherit' });
