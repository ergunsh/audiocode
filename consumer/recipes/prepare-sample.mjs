// Run from the consumer project directory. This intentionally creates one asset.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { dB, hz, ms, projectContext, registry, render, sec, sine, standalone } from 'audiocode';
const context = projectContext(pathToFileURL(resolve('audiocode.project.ts')));
const source = standalone(sine(hz(330)).gain(dB(-18)), { duration: sec(0.5), executionContext: context });
const result = await render(source, 'master', { tail: 'truncate' });
console.log(JSON.stringify(await registry(context.projectRoot).import(result.path, { as: 'example/tone' })));
