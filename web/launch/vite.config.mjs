import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Private, same-machine rehearsal only. Never copy a local archive or its
// filesystem path into the deployable site.
export default async function config({ isPreview }) {
  const archive = process.env.AUDIOCODE_PREVIEW_ARCHIVE;
  if (!isPreview || !archive) return {};
  const path = await realpath(resolve(archive));
  const file = "'" + path.replaceAll("'", "'\\''") + "'";
  const route = '/.well-known/agent-skills/audiocode/SKILL.md';
  const skill = await readFile(fileURLToPath(new URL('./dist' + route, import.meta.url)), 'utf8');
  const trial = skill.replace(/^npx --yes audiocode@[\d.]+ init my-track --json$/m,
    () => `npx --yes --offline --package=${file} audiocode init my-track --package ${file} --offline --json`);
  if (trial === skill) throw Error('Missing AudioCode init command in the built launch skill.');
  return {
    preview: { host: '127.0.0.1', cors: false },
    plugins: [{
      name: 'local-audiocode-trial',
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== route) return next();
          if (req.socket.remoteAddress !== '127.0.0.1' || !/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? '')) {
            res.writeHead(403).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/markdown', 'Cache-Control': 'no-store' }).end(trial);
        });
      },
    }],
  };
}
