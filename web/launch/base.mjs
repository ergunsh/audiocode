import { resolve } from 'node:path';
import { build } from 'vite';

// Keep both typefaces in one render-blocking stylesheet. The landing page
// and every docs route can reuse it without a second trip for the fonts.
export async function buildBase(site) {
  const { output } = await build({
    root: resolve('web/launch'), configFile: false,
    build: { outDir: site, emptyOutDir: false, rollupOptions: { input: resolve('web/launch/base.css') } },
  });
  const css = output.find(asset => asset.fileName.endsWith('.css'));
  return '/' + css.fileName;
}

export function withBase(html, href) {
  return html.replace('<meta charset="utf-8">', `<meta charset="utf-8">
  <meta name="color-scheme" content="light dark">
  <link rel="stylesheet" href="${href}">`);
}
