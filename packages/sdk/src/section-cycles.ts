import type { PatternNodeIr } from './pattern.js';
import { ratFromJson, type Rational } from './rational.js';
import { canonicalStringify } from './canonical.js';

/** Conservative proof of one-cycle invariance. Unknown or cycle-dependent
 * operations take the finite-query path. Proven stationary patterns retain
 * their compact IR, note identities and PCM. */
export function hasInvariantCycle(node: PatternNodeIr, beats: Rational): boolean {
  const invariant = (child: PatternNodeIr): boolean => hasInvariantCycle(child, beats);
  switch (node.kind) {
    case 'silence': case 'atom': return true;
    case 'seq': case 'stack': return node.children.every(invariant);
    case 'cat': return node.children.every(invariant)
      && node.children.every(child => canonicalStringify(child) === canonicalStringify(node.children[0]));
    case 'fast': {
      const { n, d } = ratFromJson(node.amount);
      return n>0n && d>0n && n%d===0n && invariant(node.child);
    }
    case 'slow': {
      const { n, d } = ratFromJson(node.amount);
      return n>0n && d>0n && d%n===0n && invariant(node.child);
    }
    case 'rev': case 'shift': case 'nudge': case 'seed': case 'euclid': return invariant(node.child);
    // Swing alternates grid steps, so an odd number of subdivisions per cycle
    // is itself a two-cycle operation even when its child is stationary.
    case 'swing': return (node.amount===0 || beats.n*BigInt(node.subdivision)%(2n*beats.d)===0n) && invariant(node.child);
    case 'set-parameter': return invariant(node.child) && invariant(node.value);
    case 'humanize': return node.timingMs===0 && node.velocity===0 && invariant(node.child);
    case 'degrade-by': return node.probability===0 && invariant(node.child);
    case 'undegrade-by': return node.probability===1 && invariant(node.child);
    case 'iter': return node.n===1 && invariant(node.child);
    case 'when-cycle': return invariant(node.base) && invariant(node.transformed)
      && canonicalStringify(node.base)===canonicalStringify(node.transformed);
  }
}
