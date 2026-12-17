import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scratchDirectory} from '../verification/support/workspace.mjs';

// Exercise the real prepack lifecycle once, then install this exact archive
// in each separate, offline consumer environment.
await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-package-'));
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--offline',
  '--pack-destination', scratch.path, '--cache', join(scratch.path, 'cache')],
  {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']}));
const archive = join(scratch.path, packed.filename);
execFileSync(process.execPath, ['scripts/verify-agent-capabilities.mjs', archive], {stdio: 'inherit'});
execFileSync(process.execPath, ['scripts/verify-agent-init.mjs', archive, '--skills'], {stdio: 'inherit'});
