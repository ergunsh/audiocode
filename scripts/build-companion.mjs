import { rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
// Remove assets from the retired copy pipeline even in an existing checkout.
await rm(new URL('../dist/dev/player/', import.meta.url), {recursive:true, force:true});
const result = spawnSync('npm', ['run', 'build', '--workspace', '@audiocode/companion'], {stdio:'inherit'});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
