// Embed the summaries alone so a shared report is offline and small even for
// long runs. Keep executable paths, flags and input data in the JSON record.
export function dashboard(reports) {
  const data = reports.map(({metadata: m, cases, totals = []}) => ({
    label: `${m.suite ?? 'pipeline'} · ${m.sampleRate / 1000} kHz · Blood CPU ${m.bloodCpu ?? 'default'} · ${m.audit ? "profiled" : "production"} · ${m.pairs} pairs · ${m.date.slice(11, 16)} UTC`,
    detail: `${m.date.slice(0, 10)} · ${m.cpu} · ${m.platform} ${m.arch} · ${m.rustc} · ${m.bloodc} · ${m.revision.slice(0, 8)}${m.dirty ? ' + edits' : ''}`,
    rows: cases.map(({name, summary}) => ({name, summary})),
    totals: totals.map(({hit, cases, summary}) => ({summary, label: cases.length + ' ' +
      (hit ? 'cache hits' : ['live', 'companion'].includes(m.suite) ? 'sessions' : m.suite === 'web' ? 'scores' : 'cold requests')})),
    context: m.suite === 'companion' ? 'Companion Play click to signal onset on the Web Audio clock. The first two seconds of decoded PCM matched exactly.' :
      m.suite === 'live' ? 'SDK playback through first audio, 20 steady packets, a saved edit and a seek.' :
      m.suite === 'web' ? 'Studio worker through returned audio and editor data. WAV and stems agree within one 24-bit step.' :
        m.suite === 'e2e' ? 'Node startup through score loading, compilation, rendering, publication and CLI exit.' :
          'Native process from prepared IR on disk to exit. Includes process startup and cache maintenance.',
  }));
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AudioCode · Rust vs Blood</title>
<style>
*{box-sizing:border-box}
body{margin:0 auto;max-width:1180px;padding:4vw 24px;color:#162d38;background:#f5f6f3;font:15px/1.5 system-ui,sans-serif}
header{color:#48616b;letter-spacing:2px;font-size:12px;font-weight:700}
h1{font-size:clamp(28px,4vw,48px);letter-spacing:-.04em;margin:8px 0;line-height:1.15}
p,footer{margin:10px 0 20px;color:#495f66}
nav{display:flex;flex-wrap:wrap;gap:14px;align-items:end}
label{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0;font-size:13px;font-weight:600;max-width:100%}
select{min-width:0;max-width:100%;text-overflow:ellipsis;padding:10px 30px 10px 12px;font:inherit;background:white;color:inherit;border:1px solid #bac9c8;border-radius:6px}
#counts{font-weight:600;font-size:14px;margin:12px 0}
#totals{display:flex;flex-wrap:wrap;gap:12px}
#totals article{background:#fff;flex:1 1 270px;padding:14px 18px;border:1px solid #d5dfdc;border-radius:10px;font-size:13px;font-variant-numeric:tabular-nums}
#totals strong{font-size:22px;display:block;margin:4px 0}
#totals small{font-size:13px;color:#495f66}
#context{font-size:14px;margin:14px 0}
section{overflow:auto;background:white;border-radius:10px;border:1px solid #d5dfdc}
table{width:100%;white-space:nowrap;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}
td,th{padding:10px 14px;text-align:right;border-bottom:1px solid #e8edeb}
th{font-size:12px;color:#40575e;background:#e8eeed}
td:first-child,th:first-child{text-align:left;font-weight:600;position:sticky;left:0;background:inherit;z-index:1}
thead tr{background:#e8eeed}tbody tr{background:white}tr:hover{background:#f3f6f6}
td:nth-child(4){width:38%;min-width:220px;padding-block:0}
td:last-child{font-size:13px}
.lower{color:#007667}.higher{color:#b43d18}.unclear{color:#526779}
.axis{height:42px;position:relative;background:linear-gradient(to right,transparent calc(50% - .5px),#779296 50%,transparent calc(50% + .5px))}
.axis i,.axis b,.axis span{display:block;position:absolute}
.axis span{top:0;bottom:0;background:#92a4b11a}
.axis i{top:20px;height:2px;background:currentColor}
.axis b{top:16px;width:10px;height:10px;border-radius:50%;background:currentColor;transform:translateX(-50%)}
#scale div{display:flex;justify-content:space-between}footer{font-size:12px;overflow-wrap:anywhere}
@media(max-width:600px){body{padding:24px 12px}select{font-size:12px;padding-right:4px}td,th{padding:9px 7px}}
</style>
<header>AUDIOCODE / RENDER BENCHMARKS</header>
<h1>Rust vs Blood</h1>
<p>Negative changes favor Blood. Each dot shows the median paired change. Lines show confidence intervals of at least 95%.</p>
<nav><label>Run<select id="runs"></select></label><label>Metric<select id="metrics"></select></label></nav>
<p id="context"></p><div id="totals"></div>
<p id="counts" aria-live="polite"></p>
<section><table>
<thead><tr><th>Workload</th><th id="rust">Rust</th><th id="blood">Blood</th><th id="scale"><div><span></span><span>0</span><span></span></div></th><th>Change</th><th>Interval</th></tr></thead>
<tbody></tbody></table></section>
<p>Rust and Blood columns show separate medians. A change counts as lower or higher only when the entire interval clears the shaded ±5% band. Intervals are pointwise. One pass sums times within each round before taking medians. Only runs that passed output verification are included.</p>
<footer></footer>
<script>(${mount.toString()})(${JSON.stringify(data).replaceAll('<', '\\u003c')})</script></html>`;
}

function mount(data) {
  const find = selector => document.querySelector(selector);
  const runs = find('#runs');
  const metrics = find('#metrics');
  data.forEach((item, index) => runs.add(new Option(item.label, index)));
  const names = {
    firstAudioMs: 'Startup to first audio', packetMedianMs: 'Median packet', packetP95Ms: '95th percentile packet',
    packetTotalMs: '20 steady packets', editToAudioMs: 'Save to first revised packet', seekToAudioMs: 'Seek to first packet', openMs: 'Session open',
    elapsedMs: 'Elapsed time', responseMs: 'Play to first response', decodeMs: 'Play to first decoded packet',
    dspMs: 'DSP elapsed time', dspCpuMs: 'DSP CPU time',
    processCpuMs: 'Process CPU time', commandSetupMs: 'Command setup',
    planningAndCacheMs: 'Planning and cache', measurementAndEncodingMs: 'Measurement and encoding',
    publicationMs: 'Publication', peakRssBytes: 'Peak resident memory',
  };
  function selectRun() {
    const current = metrics.value;
    metrics.replaceChildren();
    for (const [key, name] of Object.entries(names)) {
      if (data[runs.selectedIndex].rows.some(row => row.summary[key]?.interval)) {
        metrics.add(new Option(name, key, false, current === key));
      }
    }
    draw();
  }
  const pct = n => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  function draw() {
    const run = data[runs.selectedIndex];
    const key = metrics.value;
    const mib = key === 'peakRssBytes';
    const unit = mib ? 'MiB' : 'ms';
    const format = n => (n / (mib ? 1048576 : 1)).toFixed(2);
    const rows = run.rows.filter(row => row.summary[key]?.interval);
    const values = rows.map(row => row.summary[key]);
    const max = Math.max(10, ...values.flatMap(v => [-v.interval.low, v.interval.high]));
    const limit = 10 * Math.ceil(max / 10);
    const pos = n => (50 + n * 50 / limit) + '%';
    const count = verdict => values.filter(v => v.verdict === verdict).length;
    find('#context').textContent = run.context;
    const totals = find('#totals');
    totals.replaceChildren();
    for (const group of run.totals) {
      const x = group.summary[key];
      if (!x?.interval) continue;
      const card = totals.appendChild(document.createElement('article'));
      card.append('One pass · ' + group.label);
      const change = card.appendChild(document.createElement('strong'));
      change.className = x.verdict;
      change.textContent = pct(x.changePct) + ' · ' + x.verdict;
      card.append('Rust ' + format(x.rust) + ' ms  /  Blood ' + format(x.blood) + ' ms', document.createElement('br'));
      card.appendChild(document.createElement('small')).textContent = 'Interval ' + pct(x.interval.low) + ' to ' + pct(x.interval.high);
    }
    find('#counts').textContent = rows.length ?
      `${count('lower')} lower   ·   ${count('higher')} higher   ·   ${count('unclear')} unclear` :
      'No comparable samples for this metric.';
    find('#rust').textContent = 'Rust ' + unit;
    find('#blood').textContent = 'Blood ' + unit;
    find('#scale span:first-child').textContent = `−${limit}%`;
    find('#scale span:last-child').textContent = `+${limit}%`;
    find('footer').textContent = run.detail;
    const body = find('tbody');
    body.replaceChildren();
    for (const row of rows) {
      const x = row.summary[key];
      const tr = body.insertRow();
      for (const text of [row.name, format(x.rust), format(x.blood)]) tr.insertCell().textContent = text;
      const chart = tr.insertCell();
      chart.className = x.verdict;
      const axis = chart.appendChild(document.createElement('div'));
      axis.className = 'axis';
      const range = (tag, start, end) => {
        const part = axis.appendChild(document.createElement(tag));
        part.style.left = pos(start);
        part.style.right = pos(-end);
      };
      range('span', -5, 5);
      range('i', x.interval.low, x.interval.high);
      axis.appendChild(document.createElement('b')).style.left = pos(x.changePct);
      const change = tr.insertCell();
      change.className = x.verdict;
      change.textContent = pct(x.changePct) + ' ' + x.verdict;
      tr.insertCell().textContent = `${pct(x.interval.low)} to ${pct(x.interval.high)}`;
    }
  }
  runs.onchange = selectRun;
  metrics.onchange = draw;
  selectRun();
}
