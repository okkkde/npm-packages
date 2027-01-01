import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // 使用构建后的页面预览，移除开发热更新连接，验证同一页面冻结后恢复。
  build: {
    outDir: join(tmpdir(), 'use-server-time-browser-test-dist'),
    emptyOutDir: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 5187,
    strictPort: true,
  },
  plugins: [
    {
      name: '浏览器测试校时响应',
      configurePreviewServer(server) {
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith('/favicon.ico')) return next();
          const mode = new URL(request.headers.referer ?? 'http://localhost').searchParams.get('mode');
          // 禁用 Node 自动 Date 头，确保无校时样本的场景真实成立。
          response.sendDate = false;
          if (mode === 'calibrated') {
            response.setHeader('Date', new Date(Date.now() + 60_000).toUTCString());
          }
          response.setHeader('Cache-Control', 'no-store');
          response.statusCode = mode === 'failed' ? 503 : 200;
          response.end();
        });
      },
    },
  ],
});
