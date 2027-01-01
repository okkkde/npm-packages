import { expect, test as base, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export { expect } from '@playwright/test';

/** 独立 Chromium 进程保留默认后台调度；返回的上下文使用真实页面可见性。 */
export const test = base.extend<{ clockContext: BrowserContext }, { nativeBrowser: Browser }>({
  nativeBrowser: [
    async ({ playwright }, use) => {
      const profile = await mkdtemp(join(tmpdir(), 'use-server-time-'));
      const child = spawn(
        playwright.chromium.executablePath(),
        [
          `--user-data-dir=${profile}`,
          '--remote-debugging-port=0',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let diagnostics = '';
      child.stderr.on('data', (chunk: Buffer) => {
        diagnostics += chunk.toString();
      });
      child.on('error', (error) => {
        diagnostics += error.message;
      });
      let browser: Browser | undefined = undefined;
      try {
        let address = '';
        await expect
          .poll(
            async () => {
              try {
                const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
                if (port && path) address = `ws://127.0.0.1:${port}${path}`;
              } catch {
                // 浏览器尚未写出调试地址时继续等待，超时将输出启动日志。
              }
              return address;
            },
            { timeout: 15_000, message: 'Chromium 必须成功启动并提供调试地址' },
          )
          .not.toBe('');
        // 默认 Playwright 会强制页面可见，必须关闭覆盖且使用默认上下文。
        browser = await playwright.chromium.connectOverCDP(address, { noDefaults: true });
        await use(browser);
      } catch (error) {
        throw new Error(`浏览器测试失败，Chromium 日志：${diagnostics}`, { cause: error });
      } finally {
        await browser?.close();
        if (typeof child.exitCode !== 'number' && !child.signalCode) {
          const exited = once(child, 'exit');
          child.kill('SIGTERM');
          await exited;
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    },
    { scope: 'worker' },
  ],
  clockContext: async ({ nativeBrowser }, use, testInfo) => {
    const context = nativeBrowser.contexts()[0];
    if (!context) throw new Error('未获取到 Chromium 默认上下文');
    // 留下启动标签页，避免 Linux 在关闭最后一个窗口后退出整个浏览器。
    const keeper = context.pages()[0];
    const errors: string[] = [];
    const trackPage = (page: Page): void => {
      page.on('pageerror', (error) => {
        errors.push(error.message);
      });
    };
    context.on('page', trackPage);
    await context.tracing.start({ screenshots: true, snapshots: true });
    try {
      await use(context);
      expect(errors, '浏览器不应出现页面脚本错误').toEqual([]);
    } finally {
      // 每次都保留真实浏览器轨迹，失败报告额外提供页面截图。
      if (testInfo.status !== testInfo.expectedStatus) {
        for (const [index, page] of context.pages().entries()) {
          if (!page.isClosed()) {
            const path = testInfo.outputPath(`页面-${index}.png`);
            await page.screenshot({ path }).catch(() => undefined);
            await testInfo.attach(`页面-${index}`, { path, contentType: 'image/png' }).catch(() => undefined);
          }
        }
      }
      const path = testInfo.outputPath('trace.zip');
      await context.tracing.stop({ path });
      await testInfo.attach('浏览器执行轨迹', { path, contentType: 'application/zip' });
      context.off('page', trackPage);
      await Promise.all(
        context
          .pages()
          .filter((page) => page !== keeper)
          .map((page) => page.close()),
      );
    }
  },
});
