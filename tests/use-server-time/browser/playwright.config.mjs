import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const configDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(configDir, '../../..');
const artifactBaseDir = process.env.PLAYWRIGHT_ARTIFACT_DIR ?? join(tmpdir(), 'use-server-time-playwright');

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  // 后台状态属于整个浏览器窗口，串行执行防止其他用例抢占前台标签页。
  workers: 1,
  fullyParallel: false,
  retries: 0,
  maxFailures: 1,
  timeout: 30_000,
  forbidOnly: Boolean(process.env.CI),
  outputDir: join(artifactBaseDir, 'test-results'),
  reporter: [
    ['list'],
    ['junit', { outputFile: join(artifactBaseDir, 'test-results/browser-junit.xml') }],
    ['html', { outputFolder: join(artifactBaseDir, 'playwright-report'), open: 'never' }],
  ],
  webServer: {
    cwd: repoRoot,
    command:
      'node ./node_modules/vite/bin/vite.js build --config tests/use-server-time/browser/vite.config.mjs && node ./node_modules/vite/bin/vite.js preview --config tests/use-server-time/browser/vite.config.mjs',
    url: 'http://127.0.0.1:5187',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
