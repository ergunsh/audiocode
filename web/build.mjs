import { execFileSync } from 'node:child_process';
import { copyFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { buildCompiler, buildWasm } from './runtime.mjs';

const wasm = await buildWasm();

await build({
  root: 'web', base: './', configFile: false,
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': resolve('packages/companion/src') } },
});
// The compiler and engine are static assets. Only the isolated worker executes
// them. Keep them out of the application's main thread and native package.
await writeFile('web/dist/compiler.js', await buildCompiler());
await copyFile(wasm, 'web/dist/engine.wasm');
await copyFile('LICENSE', 'web/dist/LICENSE');
execFileSync(process.execPath, ['scripts/build-third-party-notices.mjs', '--web'], { stdio: 'inherit' });
