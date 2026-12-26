// Compare the actual studio modules and platform adapter without involving a
// native renderer or a device. A fresh Wasm instance models each worker load.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'vite';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { buildWasm } from '../web/runtime.mjs';
import { sha256 } from './engine-pair.mjs';
import { renderReference } from './render-reference.mjs';
import { extraProjects } from './verify-native-projects.mjs';

const { values } = parseArgs({options:{ record:{type:'string'}, replay:{type:'string'} }});
const reference = renderReference(values);
await using scratch = await scratchDirectory(resolve('.audio/verification/wasm-'));
await build({
  configFile:false, publicDir:false,
  build:{ emptyOutDir:false, outDir:scratch.path, target:'es2022',
    lib:{entry:resolve('web/src/platform.ts'), formats:['es'], fileName:() => 'platform.mjs'} },
});
const studio = await import(pathToFileURL(join(scratch.path, 'platform.mjs')));
const sides = values.replay ? ['blood'] : ['rust', 'blood'];
const modules = {};
const digests = {};
for (const side of sides) {
  const wasm = readFileSync(await buildWasm(side));
  const exports = WebAssembly.Module.exports(await WebAssembly.compile(wasm)).map(item => item.name);
  assert(exports.includes(side === 'blood' ? 'ac_web_render' : 'render_master'), 'Wrong Wasm backend for ' + side);
  modules[side] = wasm;
  digests[side] = sha256(wasm);
}

function stereo(channels, frames) {
  assert.equal(channels.length, 2);
  const digest = createHash('sha256');
  for (const plane of channels) {
    assert(plane instanceof Float32Array && plane.length === frames);
    assert(plane.every(Number.isFinite), 'Non-finite browser output');
    digest.update(plane);
  }
  return 'sha256:' + digest.digest('hex');
}

async function render(wasm, input) {
  await studio.initialize(wasm);
  const project = sha256(input);
  assert.equal('sha256:' + studio.hash('sha256', input), project);
  let page;
  try {
    page = studio.render(input, project);
  } catch (error) {
    // The browser has no sample filesystem. A trap or a parse failure
    // must never qualify as a matching unsupported project.
    if (error.code !== 'UNSUPPORTED_WEB_SOURCE') throw error;
    return {project, error:error.code};
  }
  const { master, signal, tracks, wav, ...fields } = page;
  const {frames, sampleRate, projectHash, pcmHash} = fields;
  assert.equal(projectHash, project);
  assert.equal(sampleRate, 48000);
  assert(Number.isSafeInteger(frames) && frames > 0);
  assert.equal(stereo(master, frames), pcmHash);
  assert.equal(wav.length, fields.diagnostics.length ? 0 : 44 + 6 * frames);
  return {...fields, wav:sha256(wav), signal:signal && stereo(signal, frames),
    tracks:Object.fromEntries(Object.entries(tracks).map(([id, pcm]) => [id, stereo(pcm, frames)]))};
}

const {imports, guests, instruments} = await extraProjects(scratch.path);
const projects = [...globSync('engine/tests/fixtures/*.ir.json').sort(), ...imports.keys(), ...guests, ...instruments];
const totals = {projects:projects.length, renders:0, stems:0, unsupported:0};
for (const path of projects) {
  const input = readFileSync(path, 'utf8').trim();
  const results = {};
  for (const side of sides) results[side] = await render(modules[side], input);
  const page = reference.verify('wasm/' + basename(path), side => results[side]);
  if (page.error) totals.unsupported++;
  else {
    totals.renders++;
    totals.stems += Object.keys(page.tracks).length + Number(Boolean(page.signal));
  }
}
assert(totals.renders && totals.unsupported && totals.stems, 'Incomplete browser corpus');
const saved = reference.finish(digests.rust, [{target:'wasm32-unknown-unknown', sampleRate:48000, tail:'auto'}]);
console.log(JSON.stringify({ok:true, ...totals, digests, ...saved}));
