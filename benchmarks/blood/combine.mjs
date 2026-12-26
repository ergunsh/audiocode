import {readFileSync} from 'node:fs';
import {dashboard} from './dashboard.mjs';

const paths = process.argv.slice(2);
if (!paths.length) throw new Error('Provide one or more results.json paths');
process.stdout.write(dashboard(paths.map(path => JSON.parse(readFileSync(path, 'utf8')))));
