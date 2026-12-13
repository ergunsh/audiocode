#!/usr/bin/env node
import {resolve} from 'node:path';
import * as sdk from '../dist/index.js';
import {importSampleMusicAssets} from './production-sample-music-assets.mjs';
const projectRoot = resolve(import.meta.dirname, '../examples');
const context = {projectRoot, artifactRoot: resolve(projectRoot, '.audio')};
const assets = await importSampleMusicAssets(context, 'sample-slicing');
const kit = sdk.player(sdk.bank({kick:sdk.sample('sample-slicing/kick'),
  snare:sdk.sample('sample-slicing/snare'),hat:sdk.sample('sample-slicing/hat')}));
const drums = sdk.s(kit).pattern('{x:kick ~ x:kick ~, ~ x:snare ~ x:snare, x:hat*8}').gain(sdk.dB(-15));
const compiled = await sdk.compile(sdk.standalone(drums,{executionContext:context}));
const loop = await sdk.render(compiled, 'master',
  {sampleRate:48000,tail:'truncate',intent:'analysis'});
const imported = await sdk.registry(projectRoot).import(loop.path,{as:'sample-slicing/loop'});
console.log(JSON.stringify({ok:true,projectRoot,provenance:'ordinary SDK/native render of deterministic authored percussion recipes',
  sourceProjectHash:compiled.projectHash,sourcePcmHash:loop.nativePcmHash,assets,imported},null,2));
