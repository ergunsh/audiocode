import assert from 'node:assert/strict';
import {globSync, readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {sha256, verifyArtifacts} from '../../scripts/engine-pair.mjs';

// The CLI entry alone can stay unchanged while a loaded SDK module or a
// Companion asset changes. Use relative names so an install and a checkout
// of the same bundle have the same digest, including when a run is resumed.
export function runtimeDigest(dist) {
  const paths = globSync('**/*.{js,mjs,json,html,css,woff,woff2}', {cwd: dist}).sort();
  assert(paths.includes('cli.js'), 'Missing built AudioCode CLI');
  return sha256(JSON.stringify(paths.map(path => [path, sha256(readFileSync(join(dist, path)))])));
}

// Check bytes after the timer stops, including the unquantized samples of
// PCM24 exports. The cache for each project starts empty and has a 512 MiB cap.
export function checkArtifacts(result, side, build) {
  const manifest = verifyArtifacts(result, side);
  assert.equal(manifest.engineProfile.engineBuildHash, build, 'Different executable handled this render');
  assert.match(result.renderHash, /^sha256:[a-f0-9]{64}$/);
  const frames = manifest.range.endFrame - manifest.range.startFrame;
  const cache = resolve(dirname(result.path), '../cache');
  const files = globSync('*/*/renders/' + result.renderHash.slice(7) + '/native.pcm', {cwd: cache});
  assert.equal(files.length, 1, 'Expected one native render object for ' + result.renderHash);
  const pcm = readFileSync(join(cache, files[0]));
  assert.equal(pcm.byteLength, frames * 8);
  assert.equal(sha256(pcm), result.nativePcmHash, 'Native PCM digest mismatch');
  return manifest;
}
