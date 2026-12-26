import {globSync} from 'node:fs';

// Classify by build inputs. A new suite must either enter the default run or
// have an explicit home in test:full. A compiled orphan must never select it.
export const suites = {
  sdk: ['arrangement', 'canonical', 'effect-control', 'engine-backend', 'harmony', 'milestone3',
    'mininotation', 'pattern', 'pattern-control', 'pattern-property',
    'sample-player', 'sdk', 'stochastic-control'],
  scheduler: ['dev-player', 'dev-watch', 'dev-attachment', 'companion-parts'],
  smoke: ['audio-smoke', 'cli-render', 'companion-revisions'],
  native: ['companion-metadata', 'companion-mix', 'companion-provenance',
    'dev-native-preparation', 'harmony-render', 'native-protocol', 'section-transition-combinations',
    'section-transition-routing', 'section-transitions', 'voice-expression'],
  clips: ['clip-adaptation'],
  'musical-time': ['musical-time'],
  bundled: ['dev', 'dev-workspace', 'e2e', 'packed-player'],
};

export function discover(sources = globSync('tests/**/*.test.ts')) {
  const available = new Set(sources.map(path => path.slice('tests/'.length, -'.test.ts'.length)));
  const assigned = new Set();
  for (const [suite, names] of Object.entries(suites)) {
    for (const name of names) {
      if (!available.has(name)) throw new Error(`Missing test source for ${suite}: ${name}.test.ts`);
      if (assigned.has(name)) throw new Error(`Duplicate test assignment: ${name}.test.ts`);
      assigned.add(name);
    }
  }
  const unassigned = [...available.difference(assigned)];
  if (unassigned.length) throw new Error(`Assign tests in scripts/test-suites.mjs: ${unassigned.join(', ')}`);
  return [...available].sort();
}
