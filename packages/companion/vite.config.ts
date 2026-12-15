import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
import {servePanel} from '../sdk/src/dev/panel.ts';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Contributor-only proxy; production serves built assets from the coordinator.
const coordinator = process.env.AUDIOCODE_COMPANION_COORDINATOR;
if (coordinator && !/^http:\/\/127\.0\.0\.1:\d+$/.test(coordinator)) {
  throw new Error('AUDIOCODE_COMPANION_COORDINATOR must be an explicit loopback origin');
}
export default defineConfig({
  plugins: [react(), tailwindcss(), {
    name: 'loopback-contributor-origin',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const origin = request.headers.origin;
        if ((origin && origin !== 'http://127.0.0.1:' + request.socket.localPort) || request.headers['sec-fetch-site'] === 'cross-site') {
          response.statusCode = 403; response.end('Cross-origin contributor request refused'); return;
        }
        if (request.url === '/canvas-panel.html') return servePanel(response);
        next();
      });
    },
  }],
  server: {host:'127.0.0.1',port:5173,strictPort:true,cors:false,
    ...(coordinator ? {proxy:{'/api':{target:coordinator,changeOrigin:true,
      configure(proxy) { proxy.on('proxyReq', request => {request.setHeader('origin',coordinator);}); },
    }}} : {}),
  },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { outDir: '../../dist/dev/companion', emptyOutDir: true, sourcemap: true },
  test: { environment: 'jsdom', setupFiles: ['./src/test-setup.ts'] },
});
