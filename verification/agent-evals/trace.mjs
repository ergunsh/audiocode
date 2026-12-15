// Loaded by npm's generated audition script. Never record URLs or local filenames.
import {appendFileSync} from 'node:fs';
const [start, count, previous] = process.argv.slice(3);
process.on('exit', status => {
  appendFileSync('.audio/auditions.jsonl', JSON.stringify({
    start: Number(start), count: Number(count), compared: previous?.startsWith('sha256:') ?? false, status,
  }) + '\n');
});
