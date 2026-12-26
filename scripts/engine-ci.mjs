// Make the same switch as the SDK. Ship Rust for rollback while its
// sources are present, including immediately after changing the default.
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { defaultBackend } from '../packages/sdk/src/engine-backend.ts';

const {values} = parseArgs({options: {blood: {type: 'boolean'}}});
const rust = existsSync('engine/Cargo.toml');
const blood = defaultBackend === 'blood' || Boolean(values.blood);
if (!rust && defaultBackend === 'rust') throw Error('Rust is the default but engine/Cargo.toml is missing');

const hosts = [
  {runner: 'macos-15', target: 'darwin-arm64'},
  // The Apple silicon runner also builds the Intel Blood executable.
  // Intel always participates in the installed-archive tests.
  ...(rust ? [{runner: 'macos-15-intel', target: 'darwin-x64'}] : []),
  {runner: 'ubuntu-22.04', target: 'linux-x64'},
  {runner: 'ubuntu-22.04-arm', target: 'linux-arm64'},
];
console.log('hosts=' + JSON.stringify(hosts));
console.log('rust=' + rust);
console.log('blood=' + blood);
console.log('paired=' + (rust && blood));
console.log('primary=' + defaultBackend);
console.log('alternate=' + (defaultBackend === 'rust' ? 'blood' : 'rust'));
