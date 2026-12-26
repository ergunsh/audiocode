import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostEngineFile, localEngineFile } from '../packages/sdk/src/engine-backend.ts';

export const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

// Copy the independently built executables before comparing them. This also
// prevents a concurrent developer rebuild from changing a running benchmark.
export function engineSnapshot(backend, directory, installed) {
  const target = resolve(process.env.CARGO_TARGET_DIR ?? 'engine/target');
  const flags = backend === 'rust' ? ['--locked', '--bin', 'audio-engine'] : [];
  if (!installed) {
    execFileSync(process.execPath, ['scripts/engine.mjs', 'build', '--backend=' + backend, ...flags], { stdio: 'inherit' });
  }
  const source = installed ? join(installed, 'native', process.platform + '-' + process.arch, hostEngineFile(backend)) :
    join(target, localEngineFile(backend));
  const bin = join(directory, backend);
  copyFileSync(source, bin);
  return { bin, sha256: sha256(readFileSync(bin)) };
}

export function enginePair(directory, installed) {
  const rust = engineSnapshot('rust', directory, installed);
  const blood = engineSnapshot('blood', directory, installed);
  assert.notEqual(rust.sha256, blood.sha256, 'Expected independent executables');
  return { rust, blood };
}

// A matrix subprocess receives the parent's fresh snapshots on stdin.
// Check both files again before running any probes or timed requests.
export function checkEnginePair({rust, blood}) {
  for (const {bin, sha256: expected} of [rust, blood]) {
    assert.equal(sha256(readFileSync(bin)), expected, 'Native executable changed during the matrix');
  }
  assert.notEqual(rust.sha256, blood.sha256, 'Expected independent executables');
  return {rust, blood};
}

export function verifyArtifacts(result, backend) {
  const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
  assert.equal(Boolean(manifest.engineProfile.bloodToolchain), backend === 'blood', 'Unexpected renderer');
  assert.equal(result.renderHash, manifest.renderHash);
  assert.equal(result.encodedFileHash, sha256(readFileSync(result.path)), 'WAV digest mismatch');
  assert.equal(result.encodedFileHash, manifest.output.encodedFileHash);
  assert.equal(result.nativePcmHash, manifest.output.nativePcmHash);
  assert.deepEqual(result.measurements, manifest.measurements);
  assert.equal('executionAudit' in manifest, false, 'Audit leaked into cache');
  return manifest;
}
