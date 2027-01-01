import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const pkgDir = join(repoRoot, 'packages/use-server-time');
const clientName = 'Codex';
const testAppId = 'wx7165d9beabb36190';
const expectedServerDateHeader = 'Wed, 15 Jan 2025 12:00:00 GMT';
const expectedServerEpochMs = Date.parse(expectedServerDateHeader);
const expectedHeaderMs = expectedServerEpochMs + 120_123;
const expectedBodyMs = expectedServerEpochMs + 240_456;
const protectionMs = 30_000;
const consoleProbe = `use-server-time DevTools console 取证探针 ${randomUUID()}`;

function getPnpmEnv() {
  const corepackPnpmDir = join(process.env.HOME ?? '', '.cache/node/corepack/v1/pnpm/12.31.0');
  const currentPath = process.env.PATH ?? '';
  const nextPath = existsSync(corepackPnpmDir) ? `${corepackPnpmDir}:${currentPath}` : currentPath;
  return {
    ...process.env,
    PATH: nextPath,
  };
}

function runCmd(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: options.env ?? process.env,
    cwd: options.cwd,
    timeout: options.timeout ?? 120_000,
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function assertCmdOk(cmd, args, options = {}, label = cmd) {
  const result = runCmd(cmd, args, options);
  if (result.status !== 0) {
    throw new Error(
      `[${label}] 命令失败 (exit=${String(result.status)}):\nCMD: ${cmd} ${args.join(' ')}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  return result;
}

function runPnpm(args, options = {}, label = 'pnpm') {
  const corepackPnpmMjs = join(process.env.HOME ?? '', '.cache/node/corepack/v1/pnpm/12.31.0/bin/pnpm.mjs');
  if (existsSync(corepackPnpmMjs)) {
    return assertCmdOk(process.execPath, [corepackPnpmMjs, ...args], { ...options, env: getPnpmEnv() }, label);
  }
  return assertCmdOk('pnpm', args, { ...options, env: getPnpmEnv() }, label);
}

function parseJsonFromMixedOutput(text) {
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error(`无法从输出中解析 JSON:\n${text}`);
  }
  return JSON.parse(text.slice(firstBrace, lastBrace + 1));
}

function readWechatIdeResult(toolName, res, allowFail) {
  const combined = `${res.stdout}\n${res.stderr}`;
  if (res.status !== 0 && !allowFail) {
    throw new Error(`[wechatide ${toolName}] 失败 (exit=${String(res.status)}):\n${combined}`);
  }
  try {
    const parsed = parseJsonFromMixedOutput(res.stdout);
    if (!allowFail && parsed && parsed.ok === false) {
      throw new Error(`[wechatide ${toolName}] 返回 ok=false:\n${JSON.stringify(parsed, null, 2)}`);
    }
    return parsed;
  } catch (err) {
    if (allowFail) {
      return { ok: false, raw: combined };
    }
    throw err;
  }
}

function runWechatIde(toolName, args = [], allowFail = false) {
  return readWechatIdeResult(toolName, runCmd('wechatide', ['-c', clientName, toolName, ...args]), allowFail);
}

async function runWechatIdeAsync(toolName, args = [], allowFail = false) {
  const fullArgs = ['-c', clientName, toolName, ...args];
  let result;
  try {
    // 等待触发或查询小程序时，本机校时服务仍须处理请求。
    const output = await execFileAsync('wechatide', fullArgs, { timeout: 120_000, maxBuffer: 1024 * 1024 });
    result = { ...output, status: 0 };
  } catch (error) {
    if (typeof error?.code !== 'number') throw error;
    result = { stdout: error.stdout, stderr: error.stderr, status: error.code };
  }
  return readWechatIdeResult(toolName, result, allowFail);
}

function extractConsoleText(res) {
  const r = res?.result;
  if (typeof r === 'string') return r.trim();
  if (r && typeof r === 'object') {
    for (const key of ['output', 'stdout', 'content', 'logs', 'text', 'matched', 'data']) {
      const v = r[key];
      if (typeof v === 'string') return v.trim();
      if (Array.isArray(v)) {
        return v
          .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
          .join('\n')
          .trim();
      }
    }
  }
  throw new Error(`无法提取微信开发者工具控制台日志: ${JSON.stringify(res)}`);
}

function assertSuccessfulBindPagesConsole(res, launchId) {
  const text = extractConsoleText(res);
  assert.ok(text.includes(launchId), `未捕获当前启动的控制台探针，无法判定高版本路径是否静默:\n${text}`);
  assert.doesNotMatch(
    text,
    /\[@okkkde\/use-server-time\]\s+bindPages\(\)/,
    '全局绑定成功与逐页 Behavior 正常使用时均不得出现本包 bindPages() 降级警告',
  );
}

function isImportedProject(projectDir) {
  const { result } = runWechatIde('project_list', ['--scope', 'miniprogram']);
  assert.ok(
    result?.success === true &&
      result.scope === 'miniprogram' &&
      Array.isArray(result.projects) &&
      result.count === result.projects.length,
    '无法核对微信开发者工具完整项目列表',
  );
  const realTempRoot = realpathSync('/tmp');
  const normalizedPaths = result.projects.map((project) => {
    assert.ok(typeof project?.projectPath === 'string' && isAbsolute(project.projectPath), '项目列表缺少绝对路径');
    return resolve(project.projectPath).replace(/^\/tmp(?=\/|$)/, realTempRoot);
  });
  return normalizedPaths.includes(realpathSync(projectDir));
}

function cleanupDevtoolsProject(projectDir, windowOpened, projectOpened) {
  const operations = [];
  const perform = (tool) => {
    const result = runWechatIde(tool, ['--project', projectDir], true);
    operations.push(result);
    return (
      result.ok === true &&
      result.result?.success === true &&
      result.status !== 'pending' &&
      result.result?.status !== 'pending'
    );
  };

  try {
    if (windowOpened && !perform('close_project_window')) return { confirmed: false, operations };
    if (!projectOpened || !isImportedProject(projectDir)) return { confirmed: true, imported: false, operations };
    if (!perform('project_remove')) return { confirmed: false, operations };
    const imported = isImportedProject(projectDir);
    return { confirmed: !imported, imported, operations };
  } catch (error) {
    return { confirmed: false, operations, error: String(error) };
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function writeJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function collectFilesRecursive(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files.sort();
}

function measureFile(filePath) {
  const content = readFileSync(filePath);
  return {
    rawBytes: content.byteLength,
    gzipBytes: gzipSync(content, { level: 9 }).byteLength,
  };
}

function startLocalTimeServer() {
  return new Promise((resolvePromise, rejectPromise) => {
    let requestCount = 0;
    const requestsByToken = new Map();
    const server = http.createServer((req, res) => {
      requestCount += 1;
      const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
      const token = searchParams.get('token');
      if (pathname === '/time' && token !== null) {
        const trace = { receivedAtMs: Date.now() };
        const requests = requestsByToken.get(token) ?? [];
        requests.push(trace);
        requestsByToken.set(token, requests);
        res.once('finish', () => {
          trace.finishedAtMs = Date.now();
        });
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        Date: expectedServerDateHeader,
        'X-Server-Ms': String(expectedHeaderMs),
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({ ok: true, seq: requestCount, path: req.url ?? '/', token, meta: [{ ms: expectedBodyMs }] }),
      );
    });
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        rejectPromise(new Error('无法获取临时 HTTP 服务端口'));
        return;
      }
      resolvePromise({
        server,
        port: address.port,
        getRequestCount: (token) => (token === undefined ? requestCount : (requestsByToken.get(token)?.length ?? 0)),
        getRequestTrace: (token) => requestsByToken.get(token) ?? [],
      });
    });
  });
}

function scaffoldMiniProgramProject(projectDir, serverPort, libVersion) {
  writeJson(join(projectDir, 'package.json'), {
    name: 'ust-wx-devtools-verify',
    version: '1.0.0',
    private: true,
  });

  writeJson(join(projectDir, 'project.config.json'), {
    appid: testAppId,
    projectname: 'ust-wx-devtools-verify',
    compileType: 'miniprogram',
    libVersion,
    miniprogramRoot: './',
    setting: {
      urlCheck: false,
      es6: true,
      enhance: true,
      postcss: false,
      minified: false,
      packNpmManually: true,
      packNpmRelationList: [
        {
          packageJsonPath: './package.json',
          miniprogramNpmDistDir: './',
        },
      ],
      useCompilerPlugins: false,
    },
    condition: {},
  });

  writeJson(join(projectDir, 'app.json'), {
    pages: ['pages/index/index', 'pages/detail/detail', 'pages/tab2/tab2', 'pages/behavior-only/behavior-only'],
    window: {
      navigationBarTitleText: 'ServerTime Verify',
    },
    tabBar: {
      list: [
        { pagePath: 'pages/index/index', text: '首页' },
        { pagePath: 'pages/tab2/tab2', text: '标签2' },
      ],
    },
    style: 'v2',
    sitemapLocation: 'sitemap.json',
  });

  writeJson(join(projectDir, 'sitemap.json'), {
    desc: 'verify sitemap',
    rules: [{ action: 'allow', page: '*' }],
  });

  writeText(
    join(projectDir, 'app.js'),
    `const clockPackage = require('@okkkde/use-server-time');
const { serverTime } = clockPackage;

App({
  globalData: {
    clockPackageKeys: Object.keys(clockPackage).sort(),
    clockHasDispose: 'dispose' in serverTime,
    launchId: '',
    bindPagesWarnCalls: 0,
    bindPagesRetryUnavailable: null,
    serverPort: ${String(serverPort)},
    bindPagesEnabled: false,
    syncByWxRequestEnabled: false,
    behaviorLifecycleLog: [],
    requestDoneCount: 0,
    requestScenarioCount: 0,
    requestScenarios: Object.create(null),
    lastRequestError: null,
  },
  onLaunch() {
    const state = this.globalData;
    state.launchId = ${JSON.stringify(consoleProbe)} + ' / ' + Date.now() + ' / ' + Math.random().toString(36).slice(2);
    console.log(state.launchId + ' / onLaunch');
    this._stopWxRequest = serverTime.syncByWxRequest();
    state.syncByWxRequestEnabled = typeof this._stopWxRequest === 'function';
    const originalWarn = console.warn;
    console.warn = function(...args) {
      if (typeof args[0] === 'string' && args[0].startsWith('[@okkkde/use-server-time] bindPages()')) {
        state.bindPagesWarnCalls += 1;
        console.log(state.launchId + ' / bindPages warn call ' + state.bindPagesWarnCalls);
      }
      return originalWarn.apply(this, args);
    };
    try {
      this._stopBindPages = serverTime.bindPages();
      state.bindPagesEnabled = typeof this._stopBindPages === 'function';
      if (!state.bindPagesEnabled) {
        const retry = serverTime.bindPages();
        state.bindPagesRetryUnavailable = retry === undefined;
        if (typeof retry === 'function') retry();
      }
    } finally {
      console.warn = originalWarn;
    }
    this.triggerTimeSync();
  },
  triggerTimeSync(mode = 'none') {
    const state = this.globalData;
    state.requestScenarioCount += 1;
    const token = state.launchId + ' / ' + mode + ' / ' + state.requestScenarioCount;
    const result = {
      mode,
      token,
      callbacks: [],
      timing: [],
      selectorCalls: 0,
      selectorSawCallbackData: false,
      completed: false,
    };
    state.requestScenarios[mode] = result;
    let selectedData;
    if (mode !== 'none') {
      const options = {};
      if (mode === 'header' || mode === 'both') options.timestampHeader = 'x-server-ms';
      if (mode === 'body' || mode === 'both') {
        options.getTimestampFromBody = (data) => {
          result.selectorCalls += 1;
          selectedData = data;
          return data.meta[0].ms;
        };
      }
      const previousRelease = this._stopWxRequest;
      if (typeof previousRelease === 'function') previousRelease();
      this._stopWxRequest = serverTime.syncByWxRequest(options);
    }
    result.bound = typeof this._stopWxRequest === 'function';
    const record = (event, atMs, header) => {
      const millisecondsHeaders = Object.entries(header || {}).filter(([name]) => name.toLowerCase() === 'x-server-ms');
      result.timing.push({ event, atMs, millisecondsHeaders });
    };
    record('request', Date.now());
    const task = wx.request({
      url: 'http://127.0.0.1:' + state.serverPort + '/time?token=' + encodeURIComponent(token),
      method: 'GET',
      success(res) {
        const atMs = Date.now();
        result.callbacks.push('success');
        state.requestDoneCount += 1;
        result.statusCode = res.statusCode;
        result.dateHeader = res.header && (res.header.Date || res.header.date);
        result.bodyToken = res.data && res.data.token;
        result.bodyMs = res.data && res.data.meta[0].ms;
        result.selectorSawCallbackData = result.selectorCalls > 0 && selectedData === res.data;
        result.snapshot = serverTime.getSnapshot();
        record('success', atMs, res.header);
      },
      fail(err) {
        result.callbacks.push('fail');
        record('fail', Date.now());
        state.lastRequestError = err && err.errMsg ? err.errMsg : String(err);
        result.error = state.lastRequestError;
      },
      complete() {
        result.callbacks.push('complete');
        record('complete', Date.now());
        result.completed = true;
      },
    });
    // 产品已完成原任务上的监听注册。只追加观察，不修改参数或移除既有监听。
    try {
      task?.onHeadersReceived?.((event) => record('headersReceived', Date.now(), event?.header));
    } catch (error) {
      result.headerObserverError = String(error);
    }
    return token;
  },
  stopGlobalBindPages() {
    if (typeof this._stopBindPages === 'function') {
      this._stopBindPages();
      this._stopBindPages = undefined;
      this.globalData.bindPagesEnabled = false;
    }
  },
  getClockSnapshot() {
    return serverTime.getSnapshot();
  },
});
`,
  );

  // pages/index/index (无 Behavior，依赖 App 无参 bindPages)
  writeJson(join(projectDir, 'pages/index/index.json'), {});
  writeText(
    join(projectDir, 'pages/index/index.wxml'),
    `<view class="page-index">
  <text id="index-time">{{time}}</text>
  <text id="index-accurate">{{isRelativeAccurate}}</text>
</view>
`,
  );
  writeText(
    join(projectDir, 'pages/index/index.js'),
    `Page({
  data: { label: 'index' },
});
`,
  );

  // pages/detail/detail (普通跳转页，无 Behavior)
  writeJson(join(projectDir, 'pages/detail/detail.json'), {});
  writeText(
    join(projectDir, 'pages/detail/detail.wxml'),
    `<view class="page-detail">
  <text id="detail-time">{{time}}</text>
  <text id="detail-accurate">{{isRelativeAccurate}}</text>
</view>
`,
  );
  writeText(
    join(projectDir, 'pages/detail/detail.js'),
    `Page({
  data: { label: 'detail' },
});
`,
  );

  // pages/tab2/tab2 (Tab 2，无 Behavior)
  writeJson(join(projectDir, 'pages/tab2/tab2.json'), {});
  writeText(
    join(projectDir, 'pages/tab2/tab2.wxml'),
    `<view class="page-tab2">
  <text id="tab2-time">{{time}}</text>
  <text id="tab2-accurate">{{isRelativeAccurate}}</text>
</view>
`,
  );
  writeText(
    join(projectDir, 'pages/tab2/tab2.js'),
    `Page({
  data: { label: 'tab2' },
});
`,
  );

  // pages/behavior-only/behavior-only (逐页降级 Behavior + 页面自有生命周期共存)
  writeJson(join(projectDir, 'pages/behavior-only/behavior-only.json'), {});
  writeText(
    join(projectDir, 'pages/behavior-only/behavior-only.wxml'),
    `<view class="page-behavior">
  <text id="behavior-time">{{time}}</text>
  <text id="behavior-accurate">{{isRelativeAccurate}}</text>
</view>
`,
  );
  writeText(
    join(projectDir, 'pages/behavior-only/behavior-only.js'),
    `const { serverTimeBehavior } = require('@okkkde/use-server-time');

Page({
  behaviors: [serverTimeBehavior],
  data: { label: 'behavior-only' },
  onShow() {
    getApp().globalData.behaviorLifecycleLog.push('onShow');
  },
  onHide() {
    getApp().globalData.behaviorLifecycleLog.push('onHide');
  },
  onUnload() {
    getApp().globalData.behaviorLifecycleLog.push('onUnload');
  },
});
`,
  );
}

function updateLibVersion(projectDir, libVersion) {
  const cfgPath = join(projectDir, 'project.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.libVersion = libVersion;
  writeJson(cfgPath, cfg);
}

async function waitForPageReady(projectDir, expectedRoute, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = null;
  while (Date.now() < deadline) {
    const info = await runWechatIdeAsync(
      'automation_runtime_info',
      ['--project', projectDir, '--action', 'currentPage'],
      true,
    );
    lastInfo = info;
    const rawStr = JSON.stringify(info);
    if (info && info.ok !== false && rawStr.includes(expectedRoute)) {
      return info;
    }
    await sleep(600);
  }
  throw new Error(`等待页面 ${expectedRoute} 就绪超时，最后返回: ${JSON.stringify(lastInfo)}`);
}

async function evalInMiniProgram(projectDir, fnSource) {
  const wrapped = `function() { try { return JSON.stringify((${fnSource})()); } catch (e) { return JSON.stringify({ __evalError: String(e && e.stack ? e.stack : e) }); } }`;
  const res = await runWechatIdeAsync('automation_evaluate', ['--project', projectDir, '--fn-source', wrapped]);
  let rawVal = res?.result?.result ?? res?.result?.value ?? res?.result;
  if (rawVal && typeof rawVal === 'object' && typeof rawVal.result === 'string') {
    rawVal = rawVal.result;
  }
  if (typeof rawVal === 'string') {
    const parsed = JSON.parse(rawVal);
    if (parsed && typeof parsed === 'object' && '__evalError' in parsed) {
      throw new Error(`小程序 evaluate 执行异常: ${String(parsed.__evalError)}`);
    }
    return parsed;
  }
  return rawVal;
}

async function verifyWxRequestMode(projectDir, localServer, mode, expectedTime, token) {
  const source = `function() { return getApp().globalData.requestScenarios[${JSON.stringify(mode)}] || null; }`;
  const deadline = Date.now() + 15_000;
  let result;
  const queries = [];
  do {
    const startedAtMs = Date.now();
    result = await evalInMiniProgram(projectDir, source);
    queries.push({ startedAtMs, finishedAtMs: Date.now() });
    if (result?.completed) break;
    await sleep(600);
  } while (Date.now() < deadline);

  const requestCount = localServer.getRequestCount(result?.token);
  const serverTrace = localServer.getRequestTrace(result?.token);
  console.log('[devtools] 校时配置回调:', JSON.stringify({ expectedTime, requestCount, queries, serverTrace, result }));
  assert.ok(result?.completed, `${mode} 请求未完成`);
  if (token !== undefined) assert.equal(result.token, token, `${mode} 请求应来自本次 evaluate`);
  assert.equal(result.mode, mode);
  assert.equal(result.bound, true);
  assert.deepEqual(result.callbacks, ['success', 'complete']);
  assert.equal(result.statusCode, 200);
  assert.equal(result.dateHeader, expectedServerDateHeader);
  assert.equal(result.bodyToken, result.token);
  assert.equal(result.bodyMs, expectedBodyMs);
  assert.equal(requestCount, 1, `${mode} 应发出且仅发出一次真实请求`);
  assert.equal(result.selectorCalls, mode === 'body' ? 1 : 0);
  assert.equal(result.selectorSawCallbackData, mode === 'body');
  assert.equal(result.snapshot.isRelativeAccurate, true);
  assert.ok(Math.abs(result.snapshot.time - expectedTime) < 1000, `${mode} 回调看到的样本来源与预期不符`);
}

function captureSimulator(projectDir, evidenceDir, name) {
  const path = join(evidenceDir, name);
  const response = runWechatIde('simulator_screenshot', ['--project', projectDir, '--path', path]);
  assert.ok(existsSync(path) && readFileSync(path).length > 0, `微信截图文件缺失: ${JSON.stringify(response)}`);
  console.log('[devtools] 截图:', path);
}

async function main() {
  const [option, candidate, ...extraArguments] = process.argv.slice(2);
  if (option !== undefined) {
    assert.ok(
      option === '--candidate' && candidate?.endsWith('.tgz') && extraArguments.length === 0,
      '用法: node tests/use-server-time/consumers/run-wechat-devtools.mjs [--candidate <候选包.tgz>]',
    );
  }
  const workRoot = realpathSync(mkdtempSync('/tmp/ust-wx-devtools-'));
  const packDir = join(workRoot, 'pack');
  const evidenceDir = process.env.WX_EVIDENCE_DIR
    ? resolve(process.env.WX_EVIDENCE_DIR)
    : realpathSync(mkdtempSync('/tmp/ust-wx-evidence-'));
  mkdirSync(evidenceDir, { recursive: true });
  const projectDir = join(workRoot, 'wx-project');
  mkdirSync(projectDir, { recursive: true });

  const localServer = await startLocalTimeServer();
  let projectOpened = false;
  let windowOpened = false;
  let verified = false;

  try {
    // 1. 复用隔离消费者已验证的候选包，或单独运行时产出真实 .tgz。
    let tgzPath;
    if (candidate !== undefined) {
      tgzPath = resolve(candidate);
    } else {
      mkdirSync(packDir, { recursive: true });
      if (!existsSync(join(pkgDir, 'dist/miniprogram/index.js'))) {
        runPnpm(['--filter', '@okkkde/use-server-time', 'run', 'build'], { cwd: repoRoot }, 'build');
      }
      runPnpm(
        ['--filter', '@okkkde/use-server-time', 'pack', '--pack-destination', packDir],
        { cwd: repoRoot },
        'pnpm pack',
      );
      const tgzName = readdirSync(packDir).find((name) => name.endsWith('.tgz'));
      assert.ok(tgzName, '未产出候选包 .tgz');
      tgzPath = join(packDir, tgzName);
    }
    console.log(
      `[devtools] 候选包: ${tgzPath} SHA256=${createHash('sha256').update(readFileSync(tgzPath)).digest('hex')}`,
    );

    // 2. 初始化小程序项目并用 npm 安装真实 .tgz
    scaffoldMiniProgramProject(projectDir, localServer.port, '3.7.1');
    assertCmdOk(
      'npm',
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', tgzPath],
      { cwd: projectDir },
      'npm install tgz in wx project',
    );

    // 3. 记录开发者工具版本
    const devToolsVersion = runCmd('defaults', [
      'read',
      '/Applications/wechatwebdevtools.app/Contents/Info.plist',
      'CFBundleShortVersionString',
    ]).stdout.trim();

    // 4. 打开项目窗口并执行真实 build_npm
    await runWechatIdeAsync('open_project_window', ['--project', projectDir, '--window-mode', 'liteMode']);
    projectOpened = true;
    windowOpened = true;
    await sleep(3000);

    const buildNpmRes = await runWechatIdeAsync('build_npm', [
      '--project',
      projectDir,
      '--compile-type',
      'miniprogram',
    ]);
    console.log('[devtools] build_npm 完成:', JSON.stringify(buildNpmRes.result ?? buildNpmRes));

    // 5. 检查真实生成的 miniprogram_npm/@okkkde/use-server-time/ 文件树与字节数
    const builtPkgDir = join(projectDir, 'miniprogram_npm/@okkkde/use-server-time');
    assert.equal(existsSync(builtPkgDir), true, 'build_npm 未生成 miniprogram_npm/@okkkde/use-server-time');
    const builtFiles = collectFilesRecursive(builtPkgDir).map((full) => ({
      file: `miniprogram_npm/@okkkde/use-server-time/${relative(builtPkgDir, full)}`,
      ...measureFile(full),
    }));
    assert.equal(
      builtFiles.some((f) => f.file.includes('vue') || f.file.includes('react') || f.file.includes('axios')),
      false,
      `miniprogram_npm 不得包含 vue/react/axios 文件: ${builtFiles.map((f) => f.file).join(', ')}`,
    );

    const installedMpDir = join(projectDir, 'node_modules/@okkkde/use-server-time/dist/miniprogram');
    assert.deepEqual(
      builtFiles.map(({ file }) => file.slice('miniprogram_npm/@okkkde/use-server-time/'.length)),
      ['index.d.ts', 'index.js', 'package.json'],
    );
    for (const file of ['index.js', 'index.d.ts', 'package.json']) {
      const packaged = readFileSync(join(installedMpDir, file));
      const built = readFileSync(join(builtPkgDir, file));
      assert.ok(built.equals(packaged), `build_npm ${file} 与同一候选包不一致`);
      console.log(`[devtools] build_npm ${file} 字节一致 SHA256=${createHash('sha256').update(built).digest('hex')}`);
    }

    // 刷新模拟器使 miniprogram_npm 生效
    await runWechatIdeAsync('simulator_refresh', ['--project', projectDir]);
    await waitForPageReady(projectDir, 'pages/index/index', 20_000);
    await sleep(2000);

    // 读取高基础库版本
    const highSysInfo = await runWechatIdeAsync('automation_runtime_info', [
      '--project',
      projectDir,
      '--action',
      'systemInfo',
    ]);
    const highSdkVersion =
      highSysInfo?.result?.systemInfo?.result?.SDKVersion ??
      highSysInfo?.result?.SDKVersion ??
      highSysInfo?.result?.data?.SDKVersion ??
      '(unknown)';

    console.log('[devtools] 高基础库版本:', JSON.stringify({ devToolsVersion, highSdkVersion }));

    // 检查首页状态：syncByWxRequest + 无参 bindPages + 本机 HTTP Date 校时 + 自动写入
    const indexState = await evalInMiniProgram(
      projectDir,
      `function() {
        const app = getApp();
        const pages = getCurrentPages();
        const cur = pages[pages.length - 1];
        return {
          clockPackageKeys: app.globalData.clockPackageKeys,
          clockHasDispose: app.globalData.clockHasDispose,
          launchId: app.globalData.launchId,
          bindPagesWarnCalls: app.globalData.bindPagesWarnCalls,
          bindPagesEnabled: app.globalData.bindPagesEnabled,
          syncByWxRequestEnabled: app.globalData.syncByWxRequestEnabled,
          requestDoneCount: app.globalData.requestDoneCount,
          lastRequestError: app.globalData.lastRequestError,
          route: cur && cur.route,
          time: cur && cur.data && cur.data.time,
          isRelativeAccurate: cur && cur.data && cur.data.isRelativeAccurate,
          snapshot: app.getClockSnapshot(),
        };
      }`,
    );
    console.log('[devtools] 高版本首页状态:', JSON.stringify(indexState));
    assert.deepEqual(indexState.clockPackageKeys, ['serverTime', 'serverTimeBehavior'], '微信构建后的包根公开值');
    assert.equal(indexState.clockHasDispose, false, '微信默认时钟不得公开 dispose');
    assert.ok(indexState.launchId.startsWith(consoleProbe));
    assert.equal(indexState.bindPagesWarnCalls, 0, '高基础库绑定成功时直接观测到零次本包警告调用');
    assert.equal(indexState.bindPagesEnabled, true, '高基础库下 bindPages() 应启用');
    assert.equal(indexState.syncByWxRequestEnabled, true, 'syncByWxRequest() 应启用');
    assert.equal(indexState.requestDoneCount >= 1, true, '本机 HTTP 校时请求应完成');
    assert.equal(indexState.isRelativeAccurate, true, '首页 isRelativeAccurate 应为 true');
    assert.equal(
      Math.abs(indexState.time - expectedServerEpochMs) < 30_000,
      true,
      `首页时间应已校准到 2025-01-15，实际=${String(indexState.time)} 预期=${String(expectedServerEpochMs)}`,
    );

    await verifyWxRequestMode(projectDir, localServer, 'none', expectedServerEpochMs);
    captureSimulator(projectDir, evidenceDir, 'wx-high.jpg');

    // 验证秒级自动推进
    await sleep(1500);
    const indexTick = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return { time: cur.data.time, isRelativeAccurate: cur.data.isRelativeAccurate };
      }`,
    );
    assert.equal(indexTick.time > indexState.time, true, '首页 time 应自动递增');

    // 验证 navigateTo -> pages/detail/detail 自动更新
    runWechatIde('automation_navigate', [
      '--project',
      projectDir,
      '--action',
      'navigateTo',
      '--url',
      '/pages/detail/detail',
    ]);
    await waitForPageReady(projectDir, 'pages/detail/detail');
    await sleep(1200);
    const detailState = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return { route: cur.route, time: cur.data.time, isRelativeAccurate: cur.data.isRelativeAccurate };
      }`,
    );
    console.log('[devtools] detail 页状态:', JSON.stringify(detailState));
    assert.equal(detailState.isRelativeAccurate, true, 'detail 页应自动收到已校准时间');
    assert.equal(Math.abs(detailState.time - expectedServerEpochMs) < 30_000, true);

    // 验证 navigateBack 返回首页后继续自动更新
    runWechatIde('automation_navigate', ['--project', projectDir, '--action', 'navigateBack', '--delta', '1']);
    await waitForPageReady(projectDir, 'pages/index/index');
    await sleep(1300);
    const indexAfterBack = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return { route: cur.route, time: cur.data.time, isRelativeAccurate: cur.data.isRelativeAccurate };
      }`,
    );
    assert.equal(indexAfterBack.time > indexTick.time, true, '返回首页后 time 应继续更新');

    // 验证 switchTab -> pages/tab2/tab2 自动更新
    runWechatIde('automation_navigate', [
      '--project',
      projectDir,
      '--action',
      'switchTab',
      '--url',
      '/pages/tab2/tab2',
    ]);
    await waitForPageReady(projectDir, 'pages/tab2/tab2');
    await sleep(1200);
    const tab2State = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return { route: cur.route, time: cur.data.time, isRelativeAccurate: cur.data.isRelativeAccurate };
      }`,
    );
    console.log('[devtools] tab2 页状态:', JSON.stringify(tab2State));
    assert.equal(tab2State.isRelativeAccurate, true, 'tab2 页应自动收到已校准时间');

    // 验证逐页降级 Behavior（停止全局 bindPages 后导航至 behavior-only 页，再离开验证 onShow/onUnload 共存）
    await evalInMiniProgram(
      projectDir,
      `function() {
        getApp().stopGlobalBindPages();
        return getApp().globalData.bindPagesEnabled;
      }`,
    );
    runWechatIde('automation_navigate', [
      '--project',
      projectDir,
      '--action',
      'navigateTo',
      '--url',
      '/pages/behavior-only/behavior-only',
    ]);
    await waitForPageReady(projectDir, 'pages/behavior-only/behavior-only');
    await sleep(1300);
    const behaviorState1 = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return {
          route: cur.route,
          time: cur.data.time,
          isRelativeAccurate: cur.data.isRelativeAccurate,
          lifecycleLog: getApp().globalData.behaviorLifecycleLog.slice(),
        };
      }`,
    );
    await sleep(1300);
    const behaviorState2 = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return { time: cur.data.time, isRelativeAccurate: cur.data.isRelativeAccurate };
      }`,
    );
    runWechatIde('automation_navigate', ['--project', projectDir, '--action', 'navigateBack', '--delta', '1']);
    await waitForPageReady(projectDir, 'pages/tab2/tab2');
    await sleep(800);
    const behaviorLifecycleAfterUnload = await evalInMiniProgram(
      projectDir,
      `function() { return getApp().globalData.behaviorLifecycleLog.slice(); }`,
    );
    console.log(
      '[devtools] Behavior 降级页状态:',
      JSON.stringify({ behaviorState1, behaviorState2, behaviorLifecycleAfterUnload }),
    );
    assert.equal(behaviorState1.isRelativeAccurate, true, '停止全局后逐页 Behavior 仍应生效');
    assert.equal(behaviorState2.time > behaviorState1.time, true, '逐页 Behavior time 应持续推进');
    assert.equal(behaviorLifecycleAfterUnload.includes('onShow'), true, '页面自有 onShow 必须共存触发');
    assert.equal(behaviorLifecycleAfterUnload.includes('onUnload'), true, '页面自有 onUnload 必须共存触发');

    // 启动时的探针必须经同一 grep 命中，否则无法用日志证明没有降级警告。
    const highConsole = runWechatIde('get_simulator_console', [
      '--project',
      projectDir,
      '--command',
      'grep -n use-server-time',
    ]);
    console.log('[devtools] 高版本正常路径控制台原始返回:', JSON.stringify(highConsole?.result));
    assertSuccessfulBindPagesConsole(highConsole, indexState.launchId);

    // 毫秒样本有 30 秒保护。等前次真实请求完成后再计时，使三种配置各自验证采纳。
    for (const [index, [mode, expectedTime]] of [
      ['header', expectedHeaderMs],
      ['body', expectedBodyMs],
      ['both', expectedHeaderMs],
    ].entries()) {
      if (index > 0) await sleep(protectionMs);
      const requestCountBefore = localServer.getRequestCount();
      const startedAtMs = Date.now();
      const token = await evalInMiniProgram(
        projectDir,
        `function() {
        return getApp().triggerTimeSync(${JSON.stringify(mode)});
      }`,
      );
      console.log('[devtools] 校时触发:', JSON.stringify({ mode, token, startedAtMs, finishedAtMs: Date.now() }));
      assert.equal(typeof token, 'string');
      assert.ok(token.startsWith(indexState.launchId + ' / ' + mode + ' / '));
      await verifyWxRequestMode(projectDir, localServer, mode, expectedTime, token);
      assert.equal(localServer.getRequestCount() - requestCountBefore, 1, `${mode} 无额外 HTTP 请求`);
    }

    // 6. 4.6 真实低基础库（2.33.0，处于 2.9.2 <= v < 3.5.5）console.warn 可见性与逐页降级实测
    runWechatIde('close_project_window', ['--project', projectDir], true);
    windowOpened = false;
    await sleep(1500);

    updateLibVersion(projectDir, '2.33.0');
    await runWechatIdeAsync('open_project_window', ['--project', projectDir, '--window-mode', 'fullMode']);
    windowOpened = true;
    await waitForPageReady(projectDir, 'pages/index/index', 20_000);
    await sleep(2000);

    const lowSysInfo = await runWechatIdeAsync('automation_runtime_info', [
      '--project',
      projectDir,
      '--action',
      'systemInfo',
    ]);
    const lowSdkVersion =
      lowSysInfo?.result?.systemInfo?.result?.SDKVersion ??
      lowSysInfo?.result?.SDKVersion ??
      lowSysInfo?.result?.data?.SDKVersion ??
      '(unknown)';
    const lowIndexState = await evalInMiniProgram(
      projectDir,
      `function() {
        const app = getApp();
        const cur = getCurrentPages().slice(-1)[0];
        return {
          launchId: app.globalData.launchId,
          bindPagesWarnCalls: app.globalData.bindPagesWarnCalls,
          bindPagesRetryUnavailable: app.globalData.bindPagesRetryUnavailable,
          bindPagesEnabled: app.globalData.bindPagesEnabled,
          syncByWxRequestEnabled: app.globalData.syncByWxRequestEnabled,
          indexHasTime: Object.prototype.hasOwnProperty.call(cur.data, 'time'),
        };
      }`,
    );
    const lowConsole = runWechatIde('get_simulator_console', [
      '--project',
      projectDir,
      '--command',
      'grep -n use-server-time',
    ]);
    const lowConsoleText = extractConsoleText(lowConsole);
    console.log('[devtools] 真实低基础库控制台原始返回:', JSON.stringify(lowConsole?.result));
    console.log('[devtools] 真实低基础库实测:', JSON.stringify({ lowSdkVersion, lowIndexState, lowConsoleText }));
    assert.equal(lowSdkVersion, '2.33.0', '低基础库验证必须运行在实际配置的版本');
    assert.equal(lowIndexState.bindPagesEnabled, false, '低基础库下 bindPages() 应返回 undefined（未启用）');
    assert.equal(lowIndexState.bindPagesRetryUnavailable, true, '低基础库同一模块的重复调用仍应返回 undefined');
    assert.equal(lowIndexState.bindPagesWarnCalls, 1, '低基础库同一模块的两次绑定只调用一次本包 console.warn');
    assert.ok(lowIndexState.launchId.startsWith(consoleProbe));
    assert.ok(lowConsoleText.includes(lowIndexState.launchId + ' / bindPages warn call 1'));
    assert.equal(lowIndexState.indexHasTime, false, '低基础库下未声明 Behavior 的首页不应写入 time');
    assert.match(
      lowConsoleText,
      /\[@okkkde\/use-server-time\] bindPages\(\).*2\.33\.0.*3\.5\.5.*behaviors: \[serverTimeBehavior\]/,
      '低基础库下控制台应显示本包警告、当前版本、最低版本和逐页降级方式',
    );

    // 在真实低基础库下导航到 behavior-only 页验证逐页降级仍工作
    runWechatIde('automation_navigate', [
      '--project',
      projectDir,
      '--action',
      'navigateTo',
      '--url',
      '/pages/behavior-only/behavior-only',
    ]);
    await waitForPageReady(projectDir, 'pages/behavior-only/behavior-only');
    await sleep(1500);
    const lowBehaviorState = await evalInMiniProgram(
      projectDir,
      `function() {
        const cur = getCurrentPages().slice(-1)[0];
        return {
          time: cur.data.time,
          isRelativeAccurate: cur.data.isRelativeAccurate,
          lifecycleLog: getApp().globalData.behaviorLifecycleLog.slice(),
        };
      }`,
    );
    console.log('[devtools] 真实低基础库下 Behavior 降级页:', JSON.stringify(lowBehaviorState));
    assert.equal(typeof lowBehaviorState.time, 'number', '低基础库下逐页 Behavior 必须正常写入 time');
    assert.equal(lowBehaviorState.lifecycleLog.includes('onShow'), true, '低基础库下页面自有 onShow 必须触发');
    captureSimulator(projectDir, evidenceDir, 'wx-low.jpg');

    console.log('\n=== 微信开发者工具实测汇总 ===');
    console.log(`- 开发者工具版本: ${devToolsVersion}`);
    console.log(`- 高基础库实测版本: ${String(highSdkVersion)} (控制台探针可见，无本包 bindPages() 降级警告)`);
    console.log(`- 低基础库实测版本: ${String(lowSdkVersion)} (console.warn 命中: ${lowConsoleText})`);
    console.log(`- 本机临时 HTTP 服务接收请求数: ${String(localServer.getRequestCount())}`);
    console.log('- 真实构建 miniprogram_npm 文件树与字节数:');
    for (const row of builtFiles) {
      console.log(`  - ${row.file}: raw=${String(row.rawBytes)} B, gzip=${String(row.gzipBytes)} B`);
    }
    verified = true;
  } finally {
    const cleanup = cleanupDevtoolsProject(projectDir, windowOpened, projectOpened);
    await new Promise((resolvePromise) => {
      localServer.server.close(() => resolvePromise());
    });
    console.log('[devtools] 临时项目清理:', JSON.stringify({ projectDir, cleanup }));
    if (!cleanup.confirmed) {
      console.error(`[devtools] 微信工具尚未确认清理，保留临时项目 ${projectDir}`);
      if (verified) throw new Error('微信开发者工具临时项目清理未完成');
    } else {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }
  console.log('[PASS] 微信开发者工具真包字节校验、四配置真实请求、页面推进、逐页降级与警告实测全部通过');
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
