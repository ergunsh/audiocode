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
    m.suite === 'e2e' ?
      'Each timer spans Node startup, score evaluation, compilation, native rendering, publication, CLI output and exit. Paired inputs are copies of the same example project. Clip fixtures are imported before timing. Hits repeat the entire CLI invocation using the first render’s artifacts.' :
      'Each timer spans a native process from canonical IR on disk to exit. The range case includes preroll. Hits include cache validation and publication.';
  const sections = [
    '# AudioCode rendering performance',
    `${m.cpu}, ${m.platform} ${m.arch}, ${m.parallelism} logical CPUs available. ${m.sampleRate} Hz stereo.
${m.rustc}, ${m.bloodc}, Node ${m.node}. Blood CPU ${m.bloodCpu ?? "default"}. Revision ${m.revision}${m.dirty ? ' with local changes' : ''}.`,
    `Each case used ${m.warmups} warm-up pairs and ${m.pairs} measured pairs with alternating start order.
Both engines produced matching PCM and WAV hashes, measurements, diagnostics, project hashes and frame extents.
The two schedulers may execute different amounts of work. Counters are recorded and checked for repeatability within each backend.
Times are medians in milliseconds. Changes are medians of paired Blood / Rust ratios minus one.
Negative means less time. Brackets give a pointwise interval of at least 95% for the median.
Lower or higher requires the whole interval to clear ±5%. Unclear includes small and noisy results.`,
  ];
  for (const [title, metric] of [[m.suite === 'e2e' ? 'End-to-end CLI time' : 'Native CLI time', 'elapsedMs'], ['DSP stage', 'dspMs']]) {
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
    'Each cell shows Rust / Blood. Native stages exclude CLI startup and post-render cache maintenance. Cache verification is part of planning. CPU times sum user and system time across threads. Peak RSS is the native process high-water mark in MiB.',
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
