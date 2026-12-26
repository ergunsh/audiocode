// Use the same engine and score worker for the static studio and the paired browser test.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { build } from 'vite';
import { engineBackend } from '../packages/sdk/src/engine-backend.ts';

export async function buildWasm(backend) {
  const target = 'wasm32-unknown-unknown';
  const out = resolve(process.env.CARGO_TARGET_DIR ?? 'engine/target');
  const blood = engineBackend(backend) === 'blood';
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
  return wasm;
}

export async function buildCompiler() {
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
  return compiler + '\n;\n' + bundle;
}
