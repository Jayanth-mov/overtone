/**
 * Dev server for the Editor's harness page and Playwright tests:
 *   . scripts/env.sh && cd frontend && npx vite --config src/panels/editor/dev/vite.config.ts
 * then open http://127.0.0.1:5183/src/panels/editor/dev/harness.html
 * Same config as the app, on the editor's own port and with its own dependency
 * cache, so it can run next to other engineers' dev servers.
 */
import { defineConfig, mergeConfig } from 'vite';
import base from '../../../../vite.config';

export default mergeConfig(
  base,
  defineConfig({
    cacheDir: '../.cache/editor-dev/vite',
    server: { host: '127.0.0.1', port: 5183, strictPort: true },
  }),
);
