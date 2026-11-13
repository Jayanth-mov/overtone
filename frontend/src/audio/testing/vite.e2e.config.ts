/**
 * Dev-server config for the audio module's Playwright runs: the project config
 * with HMR and file watching switched off, so edits elsewhere in the tree
 * (other people working in parallel) cannot hot-reload a page mid-test.
 *
 *   npx vite --config src/audio/testing/vite.e2e.config.ts --port 5182 --strictPort
 */
import { mergeConfig } from 'vite';
import base from '../../../vite.config';

export default mergeConfig(base, {
  server: { hmr: false, watch: null },
});
