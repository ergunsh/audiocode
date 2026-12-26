import {overview, playbackCounts} from './overview.mjs';

// Embed the summaries alone so a shared report is offline and small even for
// long runs. Keep executable paths, flags and input data in the JSON record.
function views(reports) {
  const data = reports.map(({metadata: m, cases, totals = []}) => ({
    target: m.audit === false ? m.suite + m.sampleRate : null,
    quality: playbackCounts({metadata: m, cases}),
    label: m.suite === 'package' ? `Installed package v${m.version} · ${m.sampleRate / 1000} kHz · ${m.pairs} pairs · ${m.date.slice(11, 16)} UTC` :
      `${m.suite ?? 'pipeline'} · ${m.sampleRate / 1000} kHz · Blood CPU ${m.bloodCpu ?? 'default'} · ${m.audit ? "profiled" : "production"} · ${m.pairs} pairs · ${m.date.slice(11, 16)} UTC`,
    detail: `${m.date.slice(0, 10)} · ${m.cpu} · ${m.platform} ${m.arch} · ${m.parallelism} CPU${m.parallelism === 1 ? '' : 's'} · ${m.rustc} · ${m.bloodc} · ${m.revision.slice(0, 8)}${m.dirty ? ' + edits' : ''}`,
    rows: cases.map(({name, summary}) => ({name, summary})),
    totals: totals.map(({hit, cases, summary}) => ({summary, label: cases.length + ' ' +
      (hit ? 'cache hits' : ['live', 'companion'].includes(m.suite) ? 'sessions' : m.suite === 'web' ? 'scores' : 'cold requests')})),
    context: m.suite === 'package' ? 'Installed SDK and CLI. Render and import three source WAVs, then export the 30-second Stillwater master.' :
      m.suite === 'companion' ? 'Companion Play click to signal onset on the Web Audio clock. The first two seconds of decoded PCM matched exactly.' :
      m.suite === 'live' ? 'SDK playback through first audio, 20 steady packets, a saved edit and a seek.' :
      m.suite === 'web' ? 'Studio worker through returned audio and editor data. WAV, master and stem hashes match exactly.' :
        m.suite === 'e2e' ? 'Node startup through score loading, compilation, rendering, publication and CLI exit.' :
          'Native process from prepared IR on disk to exit. Includes process startup and cache maintenance.',
  }));
  if (reports.length > 1 && reports.every(r => r.metadata.revision === reports[0].metadata.revision)) {
    const {primary, passes, adjusted, familySize, counts, stages} = overview(reports);
    const detail = data[0].detail;
    if (stages.length && stages.every(x => x.summary.elapsedMs.interval)) {
      data.unshift({
        label: 'Cold CLI stages · 48 kHz · adjusted intervals',
        rows: stages,
        totals: [],
        detail,
        context: 'Native stage times across ten cold CLI jobs with instrumentation enabled. A separate Bonferroni correction covers these five stages. SDK and process launch times are excluded.',
      });
    }
    if (familySize > 1 && !counts.unavailable) {
      data.unshift({
        label: 'All production workloads · adjusted intervals',
        rows: adjusted,
        totals: [],
        detail,
        context: 'Elapsed time for each of the ' + familySize + ' production workloads. Bonferroni-adjusted intervals give at least 95% simultaneous coverage for these medians, assuming independent pairs.',
      });
    }
    if (passes.length > 1) {
      data.unshift({
        label: 'Overview · one pass at each sample rate',
        overview: true,
        rows: passes,
        totals: primary ? [{label: primary.name, summary: primary.summary}] : [],
        detail,
        context: 'One pass runs each job once. Times are summed within each round before comparison. ' +
          (primary ? 'The main result covers ten cold CLI renders at 48 kHz. ' : '') +
          'Select a workload group to inspect the individual jobs.',
      });
    }
  }
  return data;
}

export function dashboard(reports) {
  return comparisonDashboard([{label: '', reports}]);
}

// Keep the comparison family and the row-to-detail links local to each
// experiment. A pinned-CPU control can contain the very same job names.
export function comparisonDashboard(sets) {
  const groups = sets.map(({label, reports}) => ({label, data: views(reports)}));
  return `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>AudioCode · Rust vs Blood</title>
<style>
*{box-sizing:border-box}
body{margin:0 auto;max-width:1180px;padding:4vw 24px;color:#162d38;background:#f5f6f3;font:15px/1.5 system-ui,sans-serif}
header{color:#48616b;letter-spacing:2px;font-size:12px;font-weight:700}
h1{font-size:clamp(28px,4vw,48px);letter-spacing:-.04em;margin:8px 0;line-height:1.15}
p,footer{margin:10px 0 20px;color:#495f66}
#sets{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 18px}
#sets:empty{display:none}
#sets button{font-size:13px;font-weight:600;background:white;border:1px solid #bac9c8;border-radius:20px;padding:7px 14px}
#sets button[aria-pressed=true]{color:white;background:#075e57;border-color:#075e57}
nav{display:flex;flex-wrap:wrap;gap:14px;align-items:end}
label{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0;font-size:13px;font-weight:600;max-width:100%}
select{min-width:0;max-width:100%;text-overflow:ellipsis;padding:10px 30px 10px 12px;font:inherit;background:white;color:inherit;border:1px solid #bac9c8;border-radius:6px}
#counts{font-weight:600;font-size:14px;margin:12px 0}
#totals{display:flex;flex-wrap:wrap;gap:12px}
#totals article{background:#fff;flex:1 1 270px;padding:14px 18px;border:1px solid #d5dfdc;border-radius:10px;font-size:13px;font-variant-numeric:tabular-nums}
#totals strong{font-size:22px;display:block;margin:4px 0}
#totals small{font-size:13px;color:#495f66}
#context{font-size:14px;margin:14px 0}
#quality{margin-top:24px}#quality h2{font-size:18px;margin:0}
#quality p{font-size:14px;margin:5px 0 12px}
#quality td:nth-child(4){width:auto;min-width:0}
#quality td:last-child{font-size:inherit}
#totals article:only-child{display:grid;grid-template-columns:1fr auto;column-gap:20px;align-items:center}
#totals article:only-child strong{grid-row:span 2;font-size:26px}
#totals article:only-child br{display:none}
#totals article:only-child small{grid-column:1}
@media(max-width:620px){#totals article:only-child{display:block}#totals article:only-child br{display:block}}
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
button{color:#006e65;font:inherit;cursor:pointer;background:transparent;border:0;text-align:left;padding:0}
button:hover{text-decoration:underline}
td button::after{content:"";display:inline-block;width:6px;height:6px;border:solid currentColor;border-width:2px 2px 0 0;transform:rotate(45deg);margin:0 0 1px 6px}
#back{padding:10px;font-size:13px;font-weight:600;white-space:nowrap}
@media(max-width:875px){
  nav{align-items:flex-start}label{width:100%}select{width:100%}
  section{overflow:hidden}table,tbody{display:block}
  thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:4px;border-bottom:1px solid #d5dfdc;padding:11px 12px}
  tr:last-child{border:0}
  td,td:first-child,td:last-child,#quality td:last-child{display:block;position:static;padding:3px 0;border:none;text-align:left;white-space:normal;overflow-wrap:anywhere;font-size:13px}
  td:first-child{grid-column:1/-1;font-size:14px}
  body>section td:nth-child(4){grid-column:1/-1;min-width:0;width:100%;padding:0 6px}
  td::before{content:attr(data-label);font-size:11px;color:#516972;margin-right:5px}
  td:first-child::before,body>section td:nth-child(4)::before{content:none}
  body>section td[data-unit]::after{content:attr(data-unit)}
  td:nth-child(3),body>section td:nth-child(6){text-align:right}
  #quality td:not(:first-child){text-align:left}
  #quality td:not(:first-child)::before{display:block}
  body>section td:last-child::before{display:none}
}
</style>
<header>AUDIOCODE / RENDER BENCHMARKS</header>
<h1>Rust vs Blood</h1>
<p>Negative changes favor Blood. Each dot shows the median paired change. Lines show confidence intervals of at least 95%.</p>
<div id="sets" role="group" aria-label="Experiment"></div>
<nav><button id="back" type="button" hidden>← Overview</button><label>Run<select id="runs"></select></label><label>Metric<select id="metrics"></select></label></nav>
<p id="context"></p><div id="totals"></div>
<p id="counts" aria-live="polite"></p>
<section><table>
<thead><tr><th>Workload</th><th id="rust">Rust</th><th id="blood">Blood</th><th id="scale"><div><span></span><span>0</span><span></span></div></th><th>Change</th><th>Interval</th></tr></thead>
<tbody></tbody></table></section>
<div id="quality"></div>
<p>Rust and Blood columns show separate medians. A change counts as lower or higher only when the entire interval clears the shaded ±5% band. Intervals are pointwise except in the adjusted production view. One pass sums times within each round before taking medians. Only runs that passed output verification are included.</p>
<footer></footer>
<script>(${mount.toString()})(${JSON.stringify(groups).replaceAll('<', '\\u003c')})</script></html>`;
}

function mount(groups) {
  const find = selector => document.querySelector(selector);
  const runs = find('#runs');
  const metrics = find('#metrics');
  const sets = find('#sets');
  let data;
  function show(index) {
    for (const [i, button] of [...sets.children].entries()) button.setAttribute('aria-pressed', String(index === i));
    data = groups[index].data;
    runs.replaceChildren();
    data.forEach((item, i) => runs.add(new Option(item.label, i)));
    metrics.replaceChildren();
    selectRun();
  }
  if (groups.length > 1) {
    for (const [i, group] of groups.entries()) {
      const button = sets.appendChild(document.createElement('button'));
      button.type = 'button';
      button.textContent = group.label;
      button.onclick = () => show(i);
    }
  }
  const names = {
    elapsedMs: 'Elapsed time', firstAudioMs: 'Startup to first audio', packetMedianMs: 'Median packet', packetP95Ms: '95th percentile packet',
    packetTotalMs: '20 steady packets', editToAudioMs: 'Save to first revised packet', seekToAudioMs: 'Seek to first packet', openMs: 'Session open',
    prepareMs: 'Prepare and import three WAVs', exportMs: 'Export master',
    responseMs: 'Play to first response', decodeMs: 'Play to first decoded packet',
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
    find('#back').hidden = !data[0].overview || runs.selectedIndex === 0;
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
      card.appendChild(document.createElement('span')).textContent = 'One pass · ' + group.label;
      const change = card.appendChild(document.createElement('strong'));
      change.className = x.verdict;
      change.textContent = pct(x.changePct) + ' · ' + x.verdict;
      card.appendChild(document.createElement('span')).textContent = 'Rust ' + format(x.rust) + ' ms  /  Blood ' + format(x.blood) + ' ms';
      card.appendChild(document.createElement('br'));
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
    const notes = find('#quality');
    notes.replaceChildren();
    if (run.quality) {
      const {title, info, labels, rows} = run.quality;
      notes.appendChild(document.createElement('h2')).textContent = title;
      notes.appendChild(document.createElement('p')).textContent = info;
      const table = notes.appendChild(document.createElement('section')).appendChild(document.createElement('table'));
      const head = table.createTHead().insertRow();
      for (const label of labels) head.appendChild(document.createElement('th')).textContent = label;
      const body = table.createTBody();
      for (const fields of rows) {
        const tr = body.insertRow();
        for (const [i, field] of fields.entries()) {
          const cell = tr.insertCell();
          cell.dataset.label = labels[i];
          cell.textContent = field;
        }
      }
    }
    const body = find('body > section tbody');
    body.replaceChildren();
    for (const row of rows) {
      const x = row.summary[key];
      const tr = body.insertRow();
      const name = tr.insertCell();
      const detail = row.suite && data.findIndex(r => r.target === row.suite + row.sampleRate);
      if (detail > 0) {
        const button = name.appendChild(document.createElement('button'));
        button.type = 'button';
        button.textContent = row.name;
        button.onclick = () => navigate(detail);
      } else name.textContent = row.name;
      for (const side of ['rust', 'blood']) {
        const cell = tr.insertCell();
        cell.dataset.label = side === 'rust' ? 'Rust' : 'Blood';
        cell.dataset.unit = ' ' + unit;
        cell.textContent = format(x[side]);
      }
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
  function navigate(index) {
    runs.selectedIndex = index;
    selectRun();
    runs.focus({preventScroll:true});
    find('nav').scrollIntoView({block:'start'});
  }
  find('#back').onclick = () => navigate(0);
  runs.onchange = selectRun;
  metrics.onchange = draw;
  show(0);
}
