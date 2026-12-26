import {execFileSync} from 'node:child_process';
import {deepStrictEqual, ok} from 'node:assert/strict';

function vectors(features) {
  const output = execFileSync('cargo', [
    'test', '--locked', '--offline', '--manifest-path', 'engine/Cargo.toml',
    '--lib', ...features, 'dsp::kernel_tests::graph_kernel_vectors',
    '--', '--exact', '--nocapture',
  ], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
  const rows = output.split(/\r?\n/).filter(line => line.startsWith('kernel '));
  ok(rows.length > 0, 'No graph processor vectors ran');
  return rows;
}

const reference = vectors([]);
const blood = vectors(['--features', 'blood']);
deepStrictEqual(blood, reference, 'Blood PCM or checkpoint differs from Rust');
console.log(`Matched ${blood.length} graph DSP cases against Rust.`);
