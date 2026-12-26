const number = n => n.toFixed(2);
const pct = n => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const delta = x => x.changePct === null ? '—' :
  `${pct(x.changePct)} [${pct(x.interval.low)}, ${pct(x.interval.high)}] · ${x.verdict}`;

function table(headers, rows) {
  return [headers, headers.map(() => '---'), ...rows].map(row => '| ' + row.join(' | ') + ' |').join('\n');
}

export function markdown({metadata: m, cases}) {
  const context = m.suite === 'routing' ?
    'The routing graph is followed by two-second chains of 24 nodes of a single type. Each chain includes the source and graph dispatch.' :
    'Cache hits skip DSP and encoding. The range case includes preroll. The voices case exercises the Rust instrument path.';
  const sections = [
    '# AudioCode rendering performance',
    `${m.cpu}, ${m.platform} ${m.arch}, ${m.parallelism} logical CPUs available. ${m.sampleRate} Hz stereo.
${m.rustc}, ${m.bloodc}, Node ${m.node}. Blood CPU ${m.bloodCpu ?? "default"}. Revision ${m.revision}${m.dirty ? ' with local changes' : ''}.`,
    `Each case used ${m.warmups} warm-up pairs and ${m.pairs} measured pairs with alternating start order.
All timed runs produced matching PCM and WAV hashes, measurements and work counters across backends.
Times are medians in milliseconds. Changes are medians of paired Blood / Rust ratios minus one.
Negative means less time. Brackets give a pointwise interval of at least 95% for the median.
Lower or higher requires the whole interval to clear ±5%. Unclear includes small and noisy results.`,
  ];
  for (const [title, metric] of [['CLI elapsed time', 'elapsedMs'], ['DSP stage', 'dspMs']]) {
    sections.push('## ' + title);
    sections.push(table(['Workload', 'Rust ms', 'Blood ms', 'Paired change [interval]', 'Rust × realtime', 'Blood × realtime'],
      cases.filter(c => !c.hit || metric === 'elapsedMs').map(c => {
        const x = c.summary[metric];
        const duration = c.signature.frames * 1000 / m.sampleRate;
        return [c.name, number(x.rust), number(x.blood), delta(x),
          c.hit ? '—' : number(duration / x.rust), c.hit ? '—' : number(duration / x.blood)];
      })));
  }
  sections.push('## Stage medians, CPU time and memory',
    'Each cell shows Rust / Blood. The engine reports stage times separately from CLI startup and cache maintenance. CPU times sum user and system time across threads. Peak RSS is process high-water memory in MiB.',
    table(['Workload', 'Setup', 'Plan + cache', 'DSP', 'Measure + encode', 'Publish', 'DSP CPU', 'Process CPU', 'RSS MiB'],
      cases.map(c => [c.name, ...['commandSetupMs', 'planningAndCacheMs', 'dspMs', 'measurementAndEncodingMs',
        'publicationMs', 'dspCpuMs', 'processCpuMs', 'peakRssBytes'].map(key => {
        const x = c.summary[key];
        const unit = key === 'peakRssBytes' ? 1024 ** 2 : 1;
        return x ? number(x.rust / unit) + ' / ' + number(x.blood / unit) : '—';
      })])),
    context + ' These comparisons describe this machine and these workloads. The intervals assume independent pairs and are exploratory across multiple cases.');
  return sections.join('\n\n') + '\n';
}
