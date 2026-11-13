/**
 * Dev-server config for the practice e2e runs: the app's own config with hot
 * reload and file watching off, so other modules being edited while the tests
 * run cannot reload the page mid-test.
 *
 *   npx vite --config src/practice/dev/vite.e2e.config.ts --port 5185 --strictPort
 */
import { mergeConfig } from 'vite';
import base from '../../../vite.config';

export default mergeConfig(base, {
  server: { hmr: false, watch: null },
});
