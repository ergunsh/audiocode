// Compare complete experiments offline. Keep a second CPU configuration
// or an installed-package workflow out of the primary timing population.
import {existsSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {comparisonDashboard} from './dashboard.mjs';
import {readMatrix} from './matrix-io.mjs';
import {checkSamples} from './matrix-checks.mjs';

const paths = process.argv.slice(2);
if (!paths.length) throw new Error('Provide matrix directories or results.json paths');

const sets = [];
function label(reports) {
  const m = reports[0].metadata;
  const rates = new Set(reports.map(r => r.metadata.sampleRate));
  if (m.suite === 'package') return 'Installed package · ' + m.sampleRate / 1000 + ' kHz';
  const cpus = m.parallelism ? m.parallelism + (m.parallelism === 1 ? ' CPU' : ' CPUs') : 'Selected runs';
  return cpus + ' · ' + (rates.size > 1 ? rates.size + ' sample rates' : m.sampleRate / 1000 + ' kHz');
}

for (const path of paths) {
  const directory = statSync(path).isDirectory();
  if (directory && existsSync(join(path, 'plan.json'))) {
    sets.push({reports: readMatrix(path).reports});
    continue;
  }
  const file = directory ? join(path, 'results.json') : path;
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const m = report.metadata;
  if (m.comparison === 'standalone') checkSamples(report);
  const fields = ['revision', 'node', 'arch', 'cpu', 'platform', 'parallelism', 'pairs',
    'cpuList', 'cpuMax', 'sdk', 'bloodCpu', 'bloodThreads', 'bloodLtoRequested', 'bloodNoLto', 'rust', 'blood'];
  const key = JSON.stringify(fields.map(f => m[f]));
  const last = sets.at(-1);
  if (last?.key === key && m.suite !== 'package' && !last.reports.some(({metadata: other}) =>
    other.suite === 'package' || other.suite === m.suite && other.sampleRate === m.sampleRate && other.audit === m.audit)) {
    last.reports.push(report);
  } else sets.push({key, reports:[report]});
}
const labels = sets.map(({reports}) => label(reports));
for (const [i, set] of sets.entries()) {
  const repeat = labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i]);
  set.label = (repeat ? (i + 1) + '. ' : '') + labels[i];
}
process.stdout.write(comparisonDashboard(sets));
