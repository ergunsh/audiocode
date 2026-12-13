#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { registry, render } from '../dist/index.js';

// Recreate the three earlier sounds through the ordinary SDK/native renderer,
// then import the resulting WAVs for musical slicing and arrangement.
const root = resolve(import.meta.dirname, '../examples');
const assets = registry(root);
const sources = [
  ['gong', 'tibetan-gong.ts'],
  ['billiards', 'billiard-ball-stairs.ts'],
  ['glass', 'glass-bowl-shatter.ts'],
];
const records = [];
for (const [name, filename] of sources) {
  const { default: project } = await import(pathToFileURL(resolve(root, filename)).href);
  const result = await render(project, 'master', { intent: 'export', encoding: 'wav-pcm24' });
  const entry = await assets.import(result.path, { as: `stillwater/${name}` });
  records.push({ name, source: filename, renderHash: result.renderHash,
    nativePcmHash: result.nativePcmHash, encodedFileHash: result.encodedFileHash, entry });
  console.log(`Prepared stillwater/${name}`);
}
const directory = resolve(root, '.audio/exports');
await mkdir(directory, { recursive: true });
await writeFile(resolve(directory, 'stillwater-sources.json'), JSON.stringify(records, null, 2));
console.log(JSON.stringify({ ok: true, assets: records.map(record => record.name) }));
