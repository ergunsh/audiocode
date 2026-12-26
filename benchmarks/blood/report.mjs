const number = n => n.toFixed(2);
const pct = n => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const delta = x => x.changePct === null ? '—' :
  `${pct(x.changePct)} [${pct(x.interval.low)}, ${pct(x.interval.high)}] · ${x.verdict}`;

function table(headers, rows) {
  return [headers, headers.map(() => '---'), ...rows].map(row => '| ' + row.join(' | ') + ' |').join('\n');
}

function roundTotals(totals, suite) {
  if (!totals.length) return [];
  const label = ['companion','live'].includes(suite) ? 'sessions' : suite === 'web' ? 'scores' : 'cold requests';
  const sections = ['## Elapsed time for one pass',
    'Each round runs each workload once per backend. Times are summed within the round before computing medians. These totals describe this specific workload mix.',
    table(['Workloads', 'Rust ms', 'Blood ms', 'Paired change [interval]'], totals.map(group => {
      const x = group.summary.elapsedMs;
      return [group.cases.length + ' ' + (group.hit ? 'cache hits' : label), number(x.rust), number(x.blood), delta(x)];
    }))];
  const metrics = {
    commandSetupMs:'Setup', planningAndCacheMs:'Planning and cache', dspMs:'DSP',
    measurementAndEncodingMs:'Measurement and encoding', publicationMs:'Publication',
    dspCpuMs:'DSP CPU', processCpuMs:'Process CPU', firstAudioMs:'Startup to first packet',
    openMs:'Session open', responseMs:'Play to first response', decodeMs:'Play to first decode',
    packetTotalMs:'20 steady packets', editToAudioMs:'Save to audio', seekToAudioMs:'Seek to audio',
  };
  for (const group of totals) {
    const rows = Object.entries(metrics).flatMap(([metric, name]) => {
      const x = group.summary[metric];
      return x?.interval ? [[name, number(x.rust), number(x.blood), delta(x)]] : [];
    });
    if (rows.length) sections.push('### One pass across ' + group.cases.length + ' ' + (group.hit ? 'cache hits' : label),
      'Each metric is summed independently. Some time spans overlap.',
      table(['Metric', 'Rust ms', 'Blood ms', 'Paired change [interval]'], rows));
  }
  return sections;
}

export function markdown({metadata: m, cases, totals = []}) {
  const sums = roundTotals(totals, m.suite);
  if (m.suite === 'package') {
    const row = cases[0];
    const tracks = row.signature.sources.map(({source, entry}) => [source, entry.frames, entry.logicalName]);
    return [
      '# Installed package performance',
      'The timer starts before running the Stillwater preparation script and stops on CLI exit after the final export. ' +
      'Each pair starts in two empty projects. The offline npm install, file copies and output verification are outside the timer.',
      'AudioCode ' + m.version + ' · ' + m.platform + ' ' + m.arch + ' · ' + m.cpu + ' · Node ' + m.node +
      ' · ' + m.pairs + ' pairs · ' + m.date,
      'Archive ' + m.archive,
      'Times are medians. Paired changes use Blood / Rust minus one. Intervals have at least 95% pointwise coverage. ' +
      'A lower or higher result requires the interval to clear ±5%.',
      table(['Step', 'Rust ms', 'Blood ms', 'Paired change [interval]'],
        [['SDK exports and imports', 'prepareMs'], ['Final CLI export', 'exportMs'], ['Whole workflow', 'elapsedMs']]
          .map(([step, key]) => {
            const x = row.summary[key];
            return [step, number(x.rust), number(x.blood), delta(x)];
          })),
      'The two installed engines produced matching WAVs, native samples, measurements and registry entries. ' +
      'Input clips are PCM24. The 30-second master is stereo float32 at 48 kHz.',
      table(['Source', 'Frames', 'Imported as'], tracks),
      'Master WAV ' + row.signature.encodedFileHash + '\n',
    ].join('\n\n');
  }
  if (m.suite === 'web') return webMarkdown(m, cases, sums);
  if (m.suite === 'companion') return playerMarkdown(m, cases, sums);
  if (m.suite === 'live') return liveMarkdown(m, cases, sums);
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
${m.audit ? 'Execution counters were enabled. The schedulers may execute different amounts of work. Counters are checked for repeatability within each backend.' : 'Execution counters were disabled for production wall-clock timing.'}
Times are medians in milliseconds. Changes are medians of paired Blood / Rust ratios minus one.
Negative means less time. Brackets give a pointwise interval of at least 95% for the median.
Lower or higher requires the whole interval to clear ±5%. Unclear includes small and noisy results.`,
  ];
  sections.push(...sums);
  for (const [title, metric] of [[m.suite === 'e2e' ? 'End-to-end CLI time' : 'Native CLI time', 'elapsedMs'], ['DSP stage', 'dspMs']]) {
    if (!cases.some(c => c.summary[metric]?.interval)) continue;
    sections.push('## ' + title);
    sections.push(table(['Workload', 'Rust ms', 'Blood ms', 'Paired change [interval]', 'Rust × realtime', 'Blood × realtime'],
      cases.filter(c => !c.hit || metric === 'elapsedMs').map(c => {
        const x = c.summary[metric];
        const duration = c.signature.frames * 1000 / m.sampleRate;
        return [c.name, number(x.rust), number(x.blood), delta(x),
          c.hit ? '—' : number(duration / x.rust), c.hit ? '—' : number(duration / x.blood)];
      })));
  }
  if (m.audit) sections.push('## Stage medians, CPU time and memory',
    'Each cell shows Rust / Blood. Native stages exclude CLI startup and post-render cache maintenance. Cache verification is part of planning. CPU times sum user and system time across threads. Peak RSS is the native process high-water mark in MiB.',
    table(['Workload', 'Setup', 'Plan + cache', 'DSP', 'Measure + encode', 'Publish', 'DSP CPU', 'Process CPU', 'RSS MiB'],
      cases.map(c => [c.name, ...['commandSetupMs', 'planningAndCacheMs', 'dspMs', 'measurementAndEncodingMs',
        'publicationMs', 'dspCpuMs', 'processCpuMs', 'peakRssBytes'].map(key => {
        const x = c.summary[key];
        const unit = key === 'peakRssBytes' ? 1024 ** 2 : 1;
        return x ? number(x.rust / unit) + ' / ' + number(x.blood / unit) : '—';
      })])));
  sections.push(context + ' These comparisons describe this machine and these workloads. The intervals assume independent pairs and are exploratory across multiple cases.');
  return sections.join('\n\n') + '\n';
}

function liveMarkdown(m, cases, sums) {
  const sections = [
    '# AudioCode interactive playback',
    m.audit ? 'Execution counters enabled.' : 'Execution counters disabled.',
    [m.cpu, m.platform, m.arch, m.sampleRate + ' Hz stereo', m.rustc, m.bloodc,
      'Node ' + m.node, m.revision + (m.dirty ? ' with local changes' : '')].join(' · '),
    'Each pair launches a fresh Node SDK client per backend, loads a real score and starts an interactive master session. ' +
    'Startup includes Node, evaluation, compilation, native preparation and the first 75 ms of verified WAV. ' +
    'The session requests twenty subsequent 100 ms packets without pacing, saves and applies a gain change, then seeks to 550 ms. ' +
    'Edit and seek each include the following 100 ms of audio. The tests stop at the SDK boundary, before browser and device buffering.',
    [m.warmups + ' warm-up pairs', m.pairs + ' measured pairs', 'balanced AB/BA order'].join(' · ') + '. ' +
    'Every run matched all 23 WAV hashes, packet boundaries, project hashes and edit classifications. ' +
    'Each row compares session medians in milliseconds. Changes are medians of paired Blood / Rust ratios minus one. ' +
    'Brackets give pointwise intervals of at least 95% for the median. Lower or higher requires the whole interval to clear ±5%.',
  ];
  sections.push(...sums);
  for (const [title, key] of [['Startup to first audio', 'firstAudioMs'], ['Session open', 'openMs'],
    ['Steady packet median', 'packetMedianMs'], ['Steady packet p95', 'packetP95Ms'], ['20 steady packets', 'packetTotalMs'],
    ['Save to revised audio', 'editToAudioMs'], ['Seek to audio', 'seekToAudioMs'],
    ['Full client lifetime', 'elapsedMs']]) {
    sections.push('## ' + title, table(['Workload', 'Rust ms', 'Blood ms', 'Paired change [interval]'],
      cases.map(c => {
        const x = c.summary[key];
        return [c.name, number(x.rust), number(x.blood), delta(x)];
      })));
  }
  const overruns = (row, side) => row.samples.flatMap(pair => pair[side].packetTimesMs).filter(v => v > 100).length;
  sections.push('## Steady packets exceeding 100 ms',
    table(['Workload', 'Edit class', 'Packets per engine', 'Rust', 'Blood'],
      cases.map(c => [c.name, c.signature.revision.classification, 20 * m.pairs, overruns(c, 'rust'), overruns(c, 'blood')])),
    'Packet p95 uses nearest rank within each session. These are service times on this machine. A slow call need not cause an audible dropout if the client queued enough audio. The intervals assume independent pairs and are exploratory across multiple workloads.');
  return sections.join('\n\n') + '\n';
}

function webMarkdown(m, cases, sums) {
  return [
    '# AudioCode Web score render',
    [m.cpu, m.platform, m.arch, m.sampleRate + ' Hz stereo', m.rustc, m.bloodc,
      m.browser, m.revision + (m.dirty ? ' with local changes' : '')].join(' · '),
    'Elapsed milliseconds from the studio renderScore call through a fresh sandbox, worker, TypeScript compilation, Wasm initialization and rendering to returned PCM, WAV and editor metadata. ' +
    'Runtime assets are already loaded. Browser navigation, UI drawing, Web Audio buffering and output checks are outside the timer.',
    [m.warmups + ' warm-up pairs', m.pairs + ' measured pairs', 'balanced AB/BA order'].join(' · ') + '. ' +
    'WAV and PCM hashes must repeat within each backend. The two WebAssembly math libraries can round differently. ' +
    'Project and timeline data must match. The WAV, master and each stem must stay within one 24-bit step maximum and 0.125 steps RMS. The table shows WAV errors. Per-plane errors are in results.json.',
    ...sums,
    table(['Score', 'Rust ms', 'Blood ms', 'Paired change [interval]', 'Max error', 'RMS error'],
      cases.map(c => {
        const x = c.summary.elapsedMs;
        return [c.name, number(x.rust), number(x.blood), delta(x), c.signature.max, c.signature.rms.toFixed(5)];
      })),
    'Each time is a median. Changes are medians of paired Blood / Rust ratios minus one. Brackets give pointwise intervals of at least 95% for the median assuming independent pairs. Lower or higher requires the whole interval to clear ±5%.',
  ].join('\n\n') + '\n';
}

function playerMarkdown(m, cases, sums) {
  const sections = [
    '# Companion playback in Chromium',
    [m.cpu, m.platform, m.arch, m.sampleRate + ' Hz stereo', m.rustc, m.bloodc,
      m.browser, m.revision + (m.dirty ? ' with local changes' : '')].join(' · '),
    'Each listener opens a fresh private workspace. Timing starts at a trusted Play click on the loaded page and ends at the scheduled Web Audio time of the first sample at or above −80 dBFS. The clock excludes device and speaker latency. First response and first decode timings use the same starting click.',
    [m.warmups + ' warm-up pairs', m.pairs + ' measured pairs', 'balanced AB/BA order'].join(' · ') + '. ' +
      'Every play matched the first 96,000 stereo frames exactly. The observer checked that decoded samples matched the native WAV and that the audio sources ran. Brackets give pointwise intervals of at least 95% for the median paired change. Lower or higher requires the whole interval to clear ±5%.',
    ...sums,
  ];
  for (const [title, key] of [['Play to onset', 'elapsedMs'], ['Play to first response', 'responseMs'],
    ['Play to first decoded packet', 'decodeMs']]) {
    sections.push('## ' + title, table(['Workload', 'Rust ms', 'Blood ms', 'Paired change [interval]'],
      cases.map(c => {
        const x = c.summary[key];
        return [c.name, number(x.rust), number(x.blood), delta(x)];
      })));
  }
  const interrupted = (row, side) => row.samples.filter(pair => pair[side].gaps > 0).length;
  const total = (row, side) => number(row.samples.reduce((sum, pair) => sum + pair[side].gapMs, 0));
  sections.push('## Scheduling gaps during the first two seconds',
    'A gap means no scheduled source covered the Web Audio clock for more than one sample. These intervals include browser and host scheduling effects. They do not establish device underruns.',
    table(['Workload', 'Plays per engine', 'Rust plays with gaps', 'Blood plays with gaps', 'Total Rust gap ms', 'Total Blood gap ms'],
      cases.map(c => [c.name, m.pairs, interrupted(c,'rust'), interrupted(c,'blood'), total(c,'rust'), total(c,'blood')])));
  return sections.join('\n\n') + '\n';
}
