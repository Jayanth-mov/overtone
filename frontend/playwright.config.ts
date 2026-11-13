import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests drive the locally installed Google Chrome (no browser
 * download). Start the app first (`./run.sh --no-open` or `scripts/dev.sh`),
 * or set OVERTONE_URL to point at a running instance.
 *
 * Artifacts (failure screenshots) go to a folder of their own per run, so runs
 * started at the same time (several engineers, several ports) do not wipe each
 * other's results: ../.cache/playwright-results/<run id>. Set PW_OUTPUT to pick
 * the folder (or pass --output).
 */
// Computed once in the runner; its workers inherit the variable and agree on the folder.
process.env.PW_RUN_ID ??= `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
const outputDir = process.env.PW_OUTPUT || `../.cache/playwright-results/${process.env.PW_RUN_ID}`;

export default defineConfig({
  testDir: 'e2e',
  testIgnore: ['**/._*'],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  outputDir,
  use: {
    baseURL: process.env.OVERTONE_URL ?? 'http://127.0.0.1:8765',
    channel: 'chrome',
    headless: true,
    viewport: { width: 1600, height: 1000 },
    deviceScaleFactor: 1,
    screenshot: 'only-on-failure',
    trace: 'off',
    launchOptions: {
      args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'],
    },
  },
});
