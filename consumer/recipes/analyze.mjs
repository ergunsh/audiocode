// Copy groove.ts beside this file before running it in the consumer project.
import project from './groove.ts';
import { build, contributors, estimate, hz, render } from 'audiocode';
const built = await build(project);
if (!built.ok) throw new Error(JSON.stringify(built.diagnostics));
const estimateBefore = await estimate(project, 'master');
const exported = await render(project, 'master', { intent: 'export' });
const capture = await render(project, 'master', { intent: 'analysis' });
const facts = await contributors(project, { renderHash: capture.renderHash, summingPoint: 'main', band: hz(20, 20000) });
console.log(JSON.stringify({ built, estimateBefore, exported, facts }));
