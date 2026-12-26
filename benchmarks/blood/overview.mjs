// Compare production wall times across the complete set of workloads.
// Profiled runs and individual stage timers stay exploratory.
import {compare} from './stats.mjs';

const names = {e2e: 'CLI', live: 'SDK', web: 'Studio', companion: 'Companion'};
const khz = hz => (hz / 1000) + ' kHz';
const endpoint = (suite, hit) => hit ? 'cache hits' : {
  e2e: 'cold renders', live: 'sessions', web: 'renders', companion: 'Play clicks',
}[suite];

export function overview(reports) {
  const runs = reports.filter(({metadata: m}) => m.audit === false && names[m.suite] && m.comparison === 'standalone');
  const passes = [];
  const adjusted = [];
  const counts = {lower: 0, higher: 0, unclear: 0, unavailable: 0};
  const familySize = runs.reduce((n, r) => n + r.cases.length, 0);
  let primary = null;
  for (const {metadata: m, cases, totals = []} of runs) {
    const {suite, sampleRate} = m;
    const label = names[suite] + ' · ' + khz(sampleRate);
    for (const {hit, cases: jobs, summary} of totals) {
      const row = {name: label + ' · ' + jobs.length + ' ' + endpoint(suite, hit),
        suite, sampleRate, hit, summary};
      passes.push(row);
      if (suite === 'e2e' && sampleRate === 48000 && !hit && jobs.length === 10) primary = row;
    }
    for (const row of cases) {
      const elapsedMs = compare(row.samples, 'elapsedMs', familySize);
      counts[elapsedMs?.interval ? elapsedMs.verdict : 'unavailable']++;
      adjusted.push({name: label + ' · ' + row.name, suite, sampleRate, summary: {elapsedMs}});
    }
  }
  return {primary, passes, familySize, counts, adjusted};
}

// Report queue pressure and browser gaps as counts. Ratios relative to
// zero or to very few events would hide or exaggerate them.
export function playbackCounts({metadata: m, cases}) {
  if (m.suite !== 'live' && m.suite !== 'companion') return null;
  const live = m.suite === 'live';
  const measure = (c, side) => {
    const sessions = c.samples.map(pair => pair[side]);
    if (live) {
      const slow = sessions.map(s => s.packetTimesMs.filter(ms => ms > 100).length);
      return [slow.filter(Boolean).length, slow.reduce((a, b) => a + b, 0)];
    }
    return [sessions.filter(s => s.gaps > 0).length,
      sessions.reduce((sum, s) => sum + s.gapMs, 0).toFixed(2)];
  };
  return {
    title: live ? 'Steady packets over 100 ms' : 'Scheduling gaps in the first two seconds',
    info: live ? 'Each session requests 20 packets of 100 ms. A late response can still be buffered before playback.' :
      'A gap is a stretch of more than one sample without a scheduled source on the Web Audio clock. Physical playback was not measured.',
    labels: live ? ['Workload', 'Sessions', 'Rust affected', 'Blood affected', 'Rust late packets', 'Blood late packets'] :
      ['Workload', 'Plays', 'Rust affected', 'Blood affected', 'Rust gap ms, total', 'Blood gap ms, total'],
    rows: cases.map(c => {
      const [a, x] = measure(c, 'rust');
      const [b, y] = measure(c, 'blood');
      return [c.name, c.samples.length, a, b, x, y];
    }),
  };
}

export function overviewMarkdown(summary) {
  const {passes, familySize, counts, adjusted} = summary;
  const pct = n => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  function table(rows) {
    return [
      '| Workload | Rust ms | Blood ms | Paired change | Interval | Result |',
      '| --- | ---: | ---: | ---: | ---: | --- |',
      ...rows.map(({name, summary: {elapsedMs: x}}) => {
        const range = x.interval ? pct(x.interval.low) + ' to ' + pct(x.interval.high) : '—';
        return '| ' + [name, x.rust.toFixed(2), x.blood.toFixed(2), pct(x.changePct), range, x.verdict].join(' | ') + ' |';
      }),
    ].join('\n');
  }
  return [
    '# AudioCode production timings',
    'Elapsed times are medians. Negative changes favor Blood. Each paired change is the median of 100 × (Blood / Rust − 1).',
    '## One pass through each workload group',
    'Times are summed within each round before comparison. ' +
      (summary.primary ? 'The primary comparison is one cold pass through the ten production CLI requests at 48 kHz. ' : '') +
      'Intervals in this table are pointwise with at least 95% coverage.',
    table(passes),
    '## Individual production workloads',
    'The ' + familySize + ' intervals below use a Bonferroni correction for at least 95% simultaneous coverage under independent repeated pairs. ' +
      'A lower or higher time requires the full interval to clear ±5%. N/A means there were too few pairs to form an interval.',
    [counts.lower + ' lower', counts.higher + ' higher', counts.unclear + ' unclear', counts.unavailable + ' unavailable'].join(' · '),
    table(adjusted),
    'CLI timings cover launch to exit. SDK sessions cover launch, playback, edit and seek. Studio timings cover a score render in the browser. Companion timings cover Play to signal onset on the Web Audio clock. See the individual reports for packet overruns, scheduling gaps, per-stage timings and host details.',
  ].join('\n\n') + '\n';
}
