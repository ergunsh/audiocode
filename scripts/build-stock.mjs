import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { binaryHash } from '../dist/canonical.js';
import { stockRecipes } from '../dist/stock.js';

// The offline browser reads the WAVs beside the package.
const catalog = JSON.parse(await readFile('dist/stock.json', 'utf8'));
const files = (await readdir('stock', { recursive: true })).filter(file => file.endsWith('.wav'));
assert.deepEqual(files.sort(), catalog.map(s => s.name + '.wav').sort());
const previews = [];
for (const { name, description, rootNote, tags, sha256 } of catalog) {
  assert.match(name, /^[a-z]+\/[a-z-]+$/);
  const bytes = await readFile('stock/' + name + '.wav');
  assert.equal(binaryHash(bytes), 'sha256:' + sha256, name);
  // The curated files use the fixed 44-byte PCM16 header. Project imports
  // still use the native WAV decoder, which supports other encodings.
  const channels = bytes.readUInt16LE(22);
  assert([1,2].includes(channels) && bytes.readUInt16LE(20) === 1 && bytes.readUInt16LE(34) === 16);
  assert.equal(bytes.readUInt32LE(24), 48000);
  assert.equal(bytes.toString('ascii', 36, 40), 'data');
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  const peaks = Array(80).fill(0);
  for (let i = 44; i < bytes.length; i += 2) {
    const bin = Math.floor((i - 44) * peaks.length / (bytes.length - 44));
    peaks[bin] = Math.max(peaks[bin], Math.abs(bytes.readInt16LE(i)));
  }
  const max = Math.max(...peaks);
  assert(max > 500 && max < 32767, name);
  previews.push({ name, description, rootNote, tags, seconds: (bytes.length - 44) / (channels * 2 * 48000),
    wave: peaks.map(peak => Math.max(2, Math.round(42 * Math.sqrt(peak / max)))) });
}
// Some browsers ignore the download attribute between two file:// origins.
// Inline the small scores so a .ts download always contains the editable text.
const recipes = await Promise.all(stockRecipes.map(async recipe => {
  const source = await readFile('consumer/recipes/' + recipe.file, 'utf8');
  return { ...recipe, href: 'data:text/plain;charset=utf-8,' + encodeURIComponent(source) };
}));
const template = await readFile('scripts/stock-browser.html', 'utf8');
const data = { catalog: previews, recipes };
await writeFile('dist/stock.html', template.replace('/* CATALOG */', () => JSON.stringify(data).replaceAll('<', '\\u003c')));
