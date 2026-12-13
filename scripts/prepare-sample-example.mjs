#!/usr/bin/env node
import {resolve} from 'node:path';
import {importSampleMusicAssets} from './production-sample-music-assets.mjs';
const projectRoot = resolve(import.meta.dirname, '../examples');
const assets = await importSampleMusicAssets({projectRoot, artifactRoot: resolve(projectRoot, '.audio')}, 'sample-example');
console.log(JSON.stringify({ok: true, projectRoot, assets}, null, 2));
