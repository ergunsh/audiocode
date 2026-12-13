import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localSkill } from './skill.mjs';

// A directory-index host resolves both /docs and /docs/. Vite preview
// otherwise falls back to the launch homepage for a slashless docs URL.
export const docsPreview = {
  name: 'audiocode-docs-directories',
  configurePreviewServer(server) {
    server.middlewares.use((req, _res, next) => {
      req.url = req.url.replace(/^(\/docs(?:\/[a-z0-9-]+)*)(?=\?|$)/, '$1/');
      next();
    });
  },
};

// Private, same-machine rehearsal only. Never copy a local archive or its
// filesystem path into the deployable site.
export default async function config({ isPreview }) {
  const archive = process.env.AUDIOCODE_PREVIEW_ARCHIVE;
  if (!isPreview || !archive) return { appType: 'mpa', plugins: [docsPreview] };
  const path = await realpath(resolve(archive));
  const route = '/.well-known/agent-skills/audiocode/SKILL.md';
  const skill = await readFile(fileURLToPath(new URL('./dist' + route, import.meta.url)), 'utf8');
  const trial = localSkill(skill, path);
  return {
    preview: { host: '127.0.0.1', cors: false },
    appType: 'mpa',
    plugins: [docsPreview, {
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
