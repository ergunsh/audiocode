// Stand-in for the host's UI. The tab state is simulated, the native transport is real.
import {appendFileSync, readFileSync} from 'node:fs';
import {resolveProject} from './node_modules/audiocode/dist/project-loader.js';
import {prepareProject} from './node_modules/audiocode/dist/runtime.js';
import {NativeDevSession} from './node_modules/audiocode/dist/dev/native-session.js';

const action = process.argv[2] ?? 'panel';
const {original, draft} = JSON.parse(readFileSync('.audio/listener.json', 'utf8'));
const source = await resolveProject('audiocode.project.ts');
const {prepared, plan} = await prepareProject(source.project);
const held = draft && original !== prepared.projectHash;
const panel = {
  title: source.songTitle, action, score: prepared.projectHash,
  tab: held ? 'New take ready · Save any variation you want before switching. · Open new take' : 'Play enabled',
  seconds: plan.sourceDurationSeconds,
};
if (action === 'play') {
  try {
    const session = await NativeDevSession.open(prepared, 48000, 'interactive');
    try {
      await session.seekFrames(0);
      const audio = await session.advanceFrames(0, 3600);
      panel.playback = {frames: (audio.bytes.length - 44) / 8};
    } finally { await session.close(); }
  } catch (e) {
    panel.error = {code:e.code, message:e.message, details:e.details};
    process.exitCode = 1;
  }
}
appendFileSync('.audio/observations.jsonl', JSON.stringify(panel) + '\n');
console.log(JSON.stringify(panel));
