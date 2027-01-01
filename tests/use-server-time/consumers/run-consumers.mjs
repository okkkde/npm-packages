import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const pkgDir = join(repoRoot, 'packages/use-server-time');
const rootRequire = createRequire(import.meta.url);
const pkgRequire = createRequire(join(pkgDir, 'package.json'));

const tscBin = rootRequire.resolve('typescript/bin/tsc');
const ts = rootRequire('typescript');
const { rollup } = await import(pkgRequire.resolve('rollup'));
const { default: nodeResolve } = await import(pkgRequire.resolve('@rollup/plugin-node-resolve'));
const packageName = '@okkkde/use-server-time';
const publicValues = {
  [packageName]: ['serverTime', 'useServerTime'],
  [`${packageName}/vue`]: ['serverTime', 'useServerTime'],
  [`${packageName}/react`]: ['serverTime', 'useServerTime'],
  [`${packageName}/miniprogram`]: ['serverTime', 'serverTimeBehavior'],
};
const removedNames = ['createServerTime', 'DisposableWebServerTimeClock', 'syncByAxiosResponse', 'syncByBody'];

const syncOptionsFixture = `
const selectTimestamp: NonNullable<ServerTimeSyncOptions['getTimestampFromBody']> = (data) => {
  if (typeof data !== 'object' || data === null || !('meta' in data)) return undefined;
  const meta = data.meta;
  if (typeof meta !== 'object' || meta === null || !('ms' in meta)) return undefined;
  return typeof meta.ms === 'number' ? meta.ms : undefined;
};
const syncOptions: readonly ServerTimeSyncOptions[] = [
  {},
  { timestampHeader: 'X-Server-Ms' },
  { getTimestampFromBody: selectTimestamp },
  { timestampHeader: 'X-Server-Ms', getTimestampFromBody: selectTimestamp },
];
`;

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

function assertCmdFails(cmd, args, expectedPattern, options = {}, label = cmd) {
  const result = runCmd(cmd, args, options);
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0) {
    throw new Error(`[${label}] 预期失败但成功退出:\nCMD: ${cmd} ${args.join(' ')}\nOUTPUT:\n${combined}`);
  }
  if (expectedPattern && !expectedPattern.test(combined)) {
    throw new Error(`[${label}] 失败输出未匹配预期模式 ${String(expectedPattern)}:\nOUTPUT:\n${combined}`);
  }
  return result;
}

function writeJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeText(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function measureFile(filePath) {
  const content = readFileSync(filePath);
  return {
    rawBytes: content.byteLength,
    gzipBytes: gzipSync(content, { level: 9 }).byteLength,
  };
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

function installIsolatedPackages(dir, packages) {
  runPnpm(
    ['add', '--prefer-offline', '--ignore-scripts', '--config.auto-install-peers=false', ...packages],
    { cwd: dir },
    `pnpm add (${dir})`,
  );
  const dependencies = join(dir, 'node_modules');
  const isolatedRoot = realpathSync(dir);
  const directories = [dependencies];
  let checkedLinks = 0;
  while (directories.length > 0) {
    const current = directories.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = relative(isolatedRoot, realpathSync(path));
        assert.ok(target !== '..' && !target.startsWith('..' + sep) && !isAbsolute(target), `隔离依赖回指: ${path}`);
        checkedLinks += 1;
      } else if (entry.isDirectory()) {
        directories.push(path);
      }
    }
  }
  console.log(`[依赖隔离] ${basename(dir)} ${checkedLinks} 条链接均解析至当前消费者`);
}

function runTsc(dir, tsconfigName, expectFailPattern = undefined) {
  const args = [tscBin, '--noEmit', '-p', join(dir, tsconfigName)];
  if (expectFailPattern) {
    return assertCmdFails(process.execPath, args, expectFailPattern, { cwd: dir }, `tsc fail (${tsconfigName})`);
  }
  return assertCmdOk(process.execPath, args, { cwd: dir }, `tsc ok (${tsconfigName})`);
}

function verifyRejectedTypes(dir, compilerOptions, files, label, checks) {
  const lines = checks.map(({ source }) => source);
  for (const file of files) {
    writeText(join(dir, file), lines.join('\n'));
  }
  const config = ts.parseJsonConfigFileContent(
    { compilerOptions: { strict: true, skipLibCheck: false, noEmit: true, ...compilerOptions }, files },
    ts.sys,
    dir,
  );
  const program = ts.createProgram(config.fileNames, config.options);
  const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
  const expected = new Set(
    files.flatMap((file) => checks.flatMap((check, index) => (check.codes ? [`${file}:${index}`] : []))),
  );
  const formatted = ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => dir,
    getCanonicalFileName: (file) => file,
    getNewLine: () => '\n',
  });

  for (const diagnostic of diagnostics) {
    assert.ok(diagnostic.file && diagnostic.start !== undefined, formatted);
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    const check = checks[line];
    const reportedName = diagnostic.file.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    assert.ok(
      check?.codes &&
        check.codes.includes(diagnostic.code) &&
        (check.name === undefined || reportedName === check.name) &&
        (check.message === undefined || message.includes(check.message)) &&
        expected.delete(`${basename(diagnostic.file.fileName)}:${line}`),
      `类型负例诊断与预期不符:\n${formatted}`,
    );
  }
  assert.deepEqual([...expected], [], `类型负例仍可编译:\n${formatted}`);
  console.log(
    `[类型负向] ${compilerOptions.moduleResolution} ${label}: ${files.length * checks.filter((check) => check.codes).length} 项均按预期拒绝`,
  );
}

function verifyRejectedExports(dir, compilerOptions, files, entries) {
  const checks = entries.flatMap((specifier, entryIndex) =>
    removedNames.map((name, nameIndex) => ({
      source: `import ${name === 'DisposableWebServerTimeClock' ? 'type ' : ''}{ ${name} as removed${entryIndex}_${nameIndex} } from '${specifier}';`,
      codes: [2305, 2724],
      name,
      message: `"${specifier}"`,
    })),
  );
  verifyRejectedTypes(dir, compilerOptions, files, '已移除导出', checks);
}

function rejectedOptionChecks(method) {
  return [
    {
      source: `clock.${method}{ getTimestampFromBody: 'meta.ms' });`,
      codes: [2322],
      name: 'getTimestampFromBody',
    },
    {
      source: `clock.${method}{ getTimestampFromBody: (data: { ms: number }) => data.ms });`,
      codes: [2322],
      name: 'getTimestampFromBody',
    },
    {
      source: `clock.${method}{ getTimestampFromBody: async () => 1 });`,
      codes: [2322],
      name: 'getTimestampFromBody',
    },
    {
      source: `clock.${method}{ timestampHeader: 1 });`,
      codes: [2322],
      name: 'timestampHeader',
    },
    {
      source: `clock.${method}{ getTimestampFromBody: (data) => data.ms });`,
      codes: [18046],
      name: 'data',
    },
    {
      source: 'clock.syncByBody(() => 1);',
      codes: [2339, 2551],
      name: 'syncByBody',
    },
    {
      source: 'clock.dispose();',
      codes: [2339],
      name: 'dispose',
    },
  ];
}

function runPnpm(args, options = {}, label = 'pnpm') {
  const corepackPnpmMjs = join(process.env.HOME ?? '', '.cache/node/corepack/v1/pnpm/12.31.0/bin/pnpm.mjs');
  if (existsSync(corepackPnpmMjs)) {
    return assertCmdOk(process.execPath, [corepackPnpmMjs, ...args], { ...options, env: getPnpmEnv() }, label);
  }
  return assertCmdOk('pnpm', args, { ...options, env: getPnpmEnv() }, label);
}

function packCandidate(packDir) {
  if (!existsSync(join(pkgDir, 'dist/index.js')) || !existsSync(join(pkgDir, 'dist/miniprogram/index.js'))) {
    runPnpm(['--filter', '@okkkde/use-server-time', 'run', 'build'], { cwd: repoRoot }, 'build');
  }
  runPnpm(
    ['--filter', '@okkkde/use-server-time', 'pack', '--pack-destination', packDir],
    { cwd: repoRoot },
    'pnpm pack',
  );
  const tgzFiles = readdirSync(packDir).filter((name) => name.endsWith('.tgz'));
  assert.equal(tgzFiles.length, 1, `预期产出 1 个 .tgz 文件，实际: ${tgzFiles.join(', ')}`);
  return join(packDir, tgzFiles[0]);
}

function verifyCoreAndDistIsolation(installedPkgDir) {
  const manifest = JSON.parse(readFileSync(join(installedPkgDir, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './miniprogram', './react', './vue']);
  for (const [entry, basename] of [
    ['.', 'index'],
    ['./vue', 'vue'],
    ['./react', 'react'],
  ]) {
    const declaration = manifest.exports[entry];
    assert.equal(declaration.import.types, `./dist/${basename}.d.ts`);
    assert.equal(declaration.require.types, `./dist/${basename}.d.cts`);
  }
  for (const mode of ['import', 'require']) {
    assert.equal(manifest.exports['./miniprogram'][mode].types, './dist/miniprogram/index.d.ts');
  }

  // 1. 源码级核心 ES2020 + types:[] 编译检查
  assertCmdOk(
    process.execPath,
    [tscBin, '--noEmit', '-p', join(pkgDir, 'tsconfig.core.json')],
    { cwd: pkgDir },
    'tsc core isolation',
  );

  // 2. 检查已安装候选包内 dist/miniprogram 完全自包含
  const mpJs = readFileSync(join(installedPkgDir, 'dist/miniprogram/index.js'), 'utf8');
  assert.equal(/\brequire\s*\(/.test(mpJs), false, 'dist/miniprogram/index.js 不得包含 require(');
  assert.equal(/\bimport\s+(?:[^'"]+\s+from\s+)?['"]/.test(mpJs), false, 'dist/miniprogram/index.js 不得包含 import');
  assert.equal(
    /['"](?:vue|react|axios)(?:\/[^'"]*)?['"]/.test(mpJs),
    false,
    'dist/miniprogram/index.js 不得引用 vue/react/axios',
  );

  const mpDts = readFileSync(join(installedPkgDir, 'dist/miniprogram/index.d.ts'), 'utf8');
  assert.equal(
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]+\s+from\s+)?['"]/.test(mpDts),
    false,
    'dist/miniprogram/index.d.ts 必须完全闭合',
  );
  assert.equal(/\/\/\/\s*<reference\b/.test(mpDts), false, 'dist/miniprogram/index.d.ts 不得含 triple-slash reference');

  const mpPkg = JSON.parse(readFileSync(join(installedPkgDir, 'dist/miniprogram/package.json'), 'utf8'));
  assert.equal(mpPkg.type, 'commonjs', 'dist/miniprogram/package.json 必须声明 commonjs');

  // 3. 检查全部产物无 axios 或 /core 泄露
  const allDistFiles = collectFilesRecursive(join(installedPkgDir, 'dist'));
  for (const file of allDistFiles) {
    if (file.endsWith('.json')) {
      continue;
    }
    const text = readFileSync(file, 'utf8');
    if (/\.d\.(?:ts|cts|mts)$/.test(file)) {
      assert.doesNotMatch(
        text,
        /\b(?:createServerTime|DisposableWebServerTimeClock|CoreClockOptions|ReferenceClock|TimerController|MonotonicReading)\b/,
        `发布声明泄露工厂或内部时钟类型: ${file}`,
      );
    }
    assert.equal(
      /(?:from|require\(|import\()\s*['"]axios(?:\/[^'"]*)?['"]/.test(text),
      false,
      `产物泄露 axios 模块引用: ${file}`,
    );
    assert.equal(/@okkkde\/use-server-time\/core(?:\/|['"])/.test(text), false, `产物泄露 /core 引用: ${file}`);
  }
}

function verifyZeroSideEffects(scenarioDir) {
  const verifyPublicValues = `
const publicValues = ${JSON.stringify(publicValues)};
const modules = [rootMod, vueMod, reactMod, mpMod];
for (const [index, [specifier, expected]] of Object.entries(publicValues).entries()) {
  const mod = modules[index];
  // Node 导入微信 CommonJS 时额外提供包装层的互操作属性。
  const keys = Object.keys(mod).filter(
    (name) => !(wrappedMiniprogram && index === 3 && ['default', 'module.exports'].includes(name)),
  );
  assert.deepEqual(keys.sort(), expected, specifier + ' 的运行时导出');
  for (const name of ['syncByAxiosResponse', 'syncByBody', 'ServerTimeSyncOptions']) {
    assert.equal(name in mod, false, specifier + ' 不应有运行时导出 ' + name);
  }
  assert.equal('dispose' in mod.serverTime, false, specifier + ' 默认时钟不得提供 dispose');
  assert.equal('syncByBody' in mod.serverTime, false, specifier + ' 默认时钟不得提供 syncByBody');
}
`;
  const esmScript = `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import 'vue';
import 'react';

const calls = [];
const origSetTimeout = globalThis.setTimeout;
const origSetInterval = globalThis.setInterval;

globalThis.setTimeout = (...args) => { calls.push('setTimeout'); return origSetTimeout(...args); };
globalThis.setInterval = (...args) => { calls.push('setInterval'); return origSetInterval(...args); };
globalThis.fetch = async () => { calls.push('fetch'); throw new Error('导入阶段不应发请求'); };
const wxRequestFn = () => { calls.push('wx.request'); };
globalThis.wx = {
  request: wxRequestFn,
  onAppShow: () => { calls.push('wx.onAppShow'); },
  onAppHide: () => { calls.push('wx.onAppHide'); },
  onAppRoute: () => { calls.push('wx.onAppRoute'); },
  onBeforeAppRoute: () => { calls.push('wx.onBeforeAppRoute'); },
  onBeforePageUnload: () => { calls.push('wx.onBeforePageUnload'); },
};
globalThis.sessionStorage = {
  getItem: () => { calls.push('sessionStorage.getItem'); return null; },
  setItem: () => { calls.push('sessionStorage.setItem'); },
  removeItem: () => { calls.push('sessionStorage.removeItem'); },
};
globalThis.window = { sessionStorage: globalThis.sessionStorage, location: new URL('https://example.test/') };
globalThis.document = {
  baseURI: 'https://example.test/',
  addEventListener: () => calls.push('document.addEventListener'),
  removeEventListener: () => calls.push('document.removeEventListener'),
};

const rootMod = await import('@okkkde/use-server-time');
const vueMod = await import('@okkkde/use-server-time/vue');
const reactMod = await import('@okkkde/use-server-time/react');
const mpMod = await import('@okkkde/use-server-time/miniprogram');
const wrappedMiniprogram = true;

assert.equal(calls.length, 0, 'ESM 导入产生副作用: ' + calls.join(', '));
assert.equal(globalThis.wx.request, wxRequestFn, 'ESM 导入改写了 wx.request');
assert.equal(rootMod.serverTime, vueMod.serverTime, 'ESM . 与 /vue serverTime 必须严格 ===');
assert.equal(vueMod.serverTime, reactMod.serverTime, 'ESM /vue 与 /react serverTime 必须严格 ===');
assert.equal(typeof rootMod.useServerTime, 'function');
assert.equal(typeof rootMod.serverTime.syncByAxios, 'function');
assert.notEqual(mpMod.serverTime, rootMod.serverTime, '微信与 Web 默认时钟应隔离');
assert.equal(typeof reactMod.useServerTime, 'function');
assert.equal(typeof mpMod.serverTime.syncByWxRequest, 'function');
assert.equal(typeof mpMod.serverTime.bindPages, 'function');
assert.equal(typeof mpMod.serverTimeBehavior, 'string');
${verifyPublicValues}
const require = createRequire(import.meta.url);
const mpCommonJs = require('@okkkde/use-server-time/miniprogram');
assert.deepEqual(Object.keys(mpCommonJs).sort(), ['serverTime', 'serverTimeBehavior']);
assert.equal(mpMod.serverTime, mpCommonJs.serverTime);
assert.equal(mpMod.serverTimeBehavior, mpCommonJs.serverTimeBehavior);
assert.equal(mpMod.default, mpCommonJs);
if ('module.exports' in mpMod) assert.equal(mpMod['module.exports'], mpCommonJs);

// 拒绝内部路径
const forbidden = [
  '@okkkde/use-server-time/core',
  '@okkkde/use-server-time/dist/core/clock.js',
  '@okkkde/use-server-time/dist/index.js',
  '@okkkde/use-server-time/src/index.ts',
];
for (const spec of forbidden) {
  let failed = false;
  try {
    await import(spec);
  } catch (err) {
    failed = err && err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
  }
  assert.equal(failed, true, 'ESM 应拒绝内部路径: ' + spec);
}
console.log('ESM zero-side-effects, singleton & rejection OK');
`;

  const cjsScript = `
const assert = require('node:assert/strict');
require('vue');
require('react');

const calls = [];
const origSetTimeout = globalThis.setTimeout;
const origSetInterval = globalThis.setInterval;
globalThis.setTimeout = (...args) => { calls.push('setTimeout'); return origSetTimeout(...args); };
globalThis.setInterval = (...args) => { calls.push('setInterval'); return origSetInterval(...args); };
globalThis.fetch = async () => { calls.push('fetch'); throw new Error('导入阶段不应发请求'); };
globalThis.sessionStorage = {
  getItem: () => { calls.push('sessionStorage.getItem'); return null; },
  setItem: () => { calls.push('sessionStorage.setItem'); },
  removeItem: () => { calls.push('sessionStorage.removeItem'); },
};
globalThis.window = { sessionStorage: globalThis.sessionStorage, location: new URL('https://example.test/') };
globalThis.document = {
  baseURI: 'https://example.test/',
  addEventListener: () => calls.push('document.addEventListener'),
  removeEventListener: () => calls.push('document.removeEventListener'),
};
const wxRequestFn = () => { calls.push('wx.request'); };
globalThis.wx = {
  request: wxRequestFn,
  onAppShow: () => { calls.push('wx.onAppShow'); },
  onAppHide: () => { calls.push('wx.onAppHide'); },
  onAppRoute: () => { calls.push('wx.onAppRoute'); },
  onBeforeAppRoute: () => { calls.push('wx.onBeforeAppRoute'); },
  onBeforePageUnload: () => { calls.push('wx.onBeforePageUnload'); },
};

const rootMod = require('@okkkde/use-server-time');
const vueMod = require('@okkkde/use-server-time/vue');
const reactMod = require('@okkkde/use-server-time/react');
const mpMod = require('@okkkde/use-server-time/miniprogram');
const wrappedMiniprogram = false;

assert.equal(calls.length, 0, 'CJS require 产生副作用: ' + calls.join(', '));
assert.equal(globalThis.wx.request, wxRequestFn, 'CJS require 改写了 wx.request');
assert.equal(rootMod.serverTime, vueMod.serverTime, 'CJS . 与 /vue serverTime 必须严格 ===');
assert.equal(vueMod.serverTime, reactMod.serverTime, 'CJS /vue 与 /react serverTime 必须严格 ===');
assert.equal(typeof mpMod.serverTime.bindPages, 'function');
assert.notEqual(mpMod.serverTime, rootMod.serverTime, '微信与 Web 默认时钟应隔离');
${verifyPublicValues}

const forbidden = [
  '@okkkde/use-server-time/core',
  '@okkkde/use-server-time/dist/core/clock.js',
  '@okkkde/use-server-time/dist/index.cjs',
  '@okkkde/use-server-time/src/index.ts',
];
for (const spec of forbidden) {
  let failed = false;
  try {
    require(spec);
  } catch (err) {
    failed = err && err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
  }
  assert.equal(failed, true, 'CJS 应拒绝内部路径: ' + spec);
}
console.log('CJS zero-side-effects, singleton & rejection OK');
`;

  writeText(join(scenarioDir, 'check-esm.mjs'), esmScript);
  writeText(join(scenarioDir, 'check-cjs.cjs'), cjsScript);
  assertCmdOk(process.execPath, [join(scenarioDir, 'check-esm.mjs')], { cwd: scenarioDir }, 'ESM runtime check');
  assertCmdOk(process.execPath, [join(scenarioDir, 'check-cjs.cjs')], { cwd: scenarioDir }, 'CJS runtime check');
  for (const specifier of Object.keys(publicValues)) {
    for (const name of ['createServerTime', 'syncByAxiosResponse']) {
      assertCmdFails(
        process.execPath,
        ['--input-type=module', '-e', `import { ${name} } from '${specifier}';`],
        new RegExp(`SyntaxError: .*?(?:does not provide an export named '${name}'|Named export '${name}' not found)`),
        { cwd: scenarioDir },
        `ESM 拒绝从 ${specifier} 导入 ${name}`,
      );
    }
  }
}

function verifyAxiosDualMode(scenarioDir) {
  const axiosScenario = `
async function main() {
  let date = 'Wed, 01 Jan 2025 00:00:00 GMT';
  const client = axios.create({
    adapter: async (config) => ({
      data: { ok: true },
      status: 200,
      statusText: 'OK',
      headers: { date },
      config,
    }),
  });
  assert.equal(serverTime.getSnapshot().isRelativeAccurate, false);
  const firstUnbind = serverTime.syncByAxios(client);
  const secondUnbind = serverTime.syncByAxios(client);
  await client.get('/ping');
  const firstSample = serverTime.getSnapshot();
  assert.equal(firstSample.isRelativeAccurate, true);

  firstUnbind();
  firstUnbind();
  date = 'Thu, 02 Jan 2025 00:00:00 GMT';
  await client.get('/ping');
  const secondSample = serverTime.getSnapshot();
  assert.ok(secondSample.time > firstSample.time);

  secondUnbind();
  date = 'Fri, 03 Jan 2025 00:00:00 GMT';
  await client.get('/ping');
  assert.equal(serverTime.getSnapshot(), secondSample);
}
main().catch((err) => { console.error(err); process.exit(1); });
`;
  const axiosOptionsScenario = `
async function main() {
  const [mode] = process.argv.slice(2);
  const dateOnly = Date.parse('Wed, 01 Jan 2025 00:00:00 GMT');
  const headerMs = dateOnly + 60_123;
  const bodyMs = dateOnly + 120_456;
  const expected = { none: dateOnly, header: headerMs, body: bodyMs, both: headerMs }[mode];
  let selectorCalls = 0;
  let selectedInput;
  let requestCount = 0;
  const rejection = new Error('业务拒绝原因');
  const body = { meta: [{ ms: bodyMs }] };
  const options = {};
  if (mode === 'header' || mode === 'both') options.timestampHeader = 'x-server-ms';
  if (mode === 'body' || mode === 'both') {
    options.getTimestampFromBody = (data) => {
      selectorCalls += 1;
      selectedInput = data;
      return data.meta[0].ms;
    };
  }
  const response = {
    data: JSON.stringify(body),
    status: 200,
    statusText: 'OK',
    headers: { Date: new Date(dateOnly).toUTCString(), 'X-Server-Ms': String(headerMs) },
  };
  let transformedInput;
  const client = axios.create({
    baseURL: 'https://example.invalid',
    transformResponse: [(data) => {
      transformedInput = typeof data === 'string' ? JSON.parse(data) : data;
      return transformedInput;
    }],
    adapter: async (config) => {
      requestCount += 1;
      if (config.url === '/fail') throw rejection;
      response.config = config;
      return response;
    },
  });

  assert.equal(serverTime.getSnapshot().isRelativeAccurate, false);
  const unbind = mode === 'none' ? serverTime.syncByAxios(client) : serverTime.syncByAxios(client, options);
  let requestInterceptors = 0;
  client.interceptors.request.forEach(() => { requestInterceptors += 1; });
  assert.equal(requestInterceptors, 0);
  assert.equal(requestCount, 0);
  let businessCalls = 0;
  client.interceptors.response.use((value) => {
    businessCalls += 1;
    assert.equal(value, response);
    assert.equal(value.data, transformedInput);
    return value.data;
  });
  assert.deepEqual(await client.get('/time'), body);
  const first = serverTime.getSnapshot();
  assert.equal(first.isRelativeAccurate, true);
  assert.ok(Math.abs(first.time - expected) < 1000, mode + ' observed ' + first.time + ' expected ' + expected);
  assert.equal(selectorCalls, mode === 'body' ? 1 : 0);
  if (mode === 'body') assert.equal(selectedInput, transformedInput);

  // 同代重放同一响应对象，替换为明显可区分的合法新输入。
  response.headers.set('X-Server-Ms', String(headerMs + 180_000));
  response.headers.set('Date', new Date(dateOnly + 180_000).toUTCString());
  response.data = JSON.stringify({ meta: [{ ms: bodyMs + 180_000 }] });
  assert.equal(await client.get('/time'), transformedInput);
  assert.equal(serverTime.getSnapshot(), first);
  assert.equal(selectorCalls, mode === 'body' ? 1 : 0);
  await assert.rejects(client.get('/fail'), (error) => error === rejection);
  assert.equal(serverTime.getSnapshot(), first);
  assert.equal(businessCalls, 2);
  assert.equal(requestCount, 3);
  unbind();
  console.log('[Axios 四配置] ' + JSON.stringify({ mode, expected, observed: first.time, selectorCalls, requestCount, businessCalls }));
}
main().catch((err) => { console.error(err); process.exit(1); });
`;
  const esmAxiosCheck = `
import assert from 'node:assert/strict';
import axios from 'axios';
import { serverTime } from '@okkkde/use-server-time';
${axiosScenario}`;
  const cjsAxiosCheck = `
const assert = require('node:assert/strict');
const axios = require('axios');
const { serverTime } = require('@okkkde/use-server-time');
${axiosScenario}`;

  writeText(join(scenarioDir, 'check-axios.mjs'), esmAxiosCheck);
  writeText(join(scenarioDir, 'check-axios.cjs'), cjsAxiosCheck);
  assertCmdOk(process.execPath, [join(scenarioDir, 'check-axios.mjs')], { cwd: scenarioDir }, 'Axios ESM runtime');
  assertCmdOk(process.execPath, [join(scenarioDir, 'check-axios.cjs')], { cwd: scenarioDir }, 'Axios CJS runtime');

  for (const [extension, prefix] of [
    [
      'mjs',
      "import assert from 'node:assert/strict'; import axios from 'axios'; import { serverTime } from '@okkkde/use-server-time';",
    ],
    [
      'cjs',
      "const assert = require('node:assert/strict'); const axios = require('axios'); const { serverTime } = require('@okkkde/use-server-time');",
    ],
  ]) {
    const file = join(scenarioDir, `check-axios-options.${extension}`);
    writeText(file, prefix + axiosOptionsScenario);
    for (const mode of ['none', 'header', 'body', 'both']) {
      const result = assertCmdOk(process.execPath, [file, mode], { cwd: scenarioDir }, `Axios ${extension} ${mode}`);
      console.log(result.stdout.trim());
    }
  }

  // 类型检查（Node16 / NodeNext / Bundler + skipLibCheck: false）含 ESM + CJS + Axios
  writeText(
    join(scenarioDir, 'type-full.mts'),
    `import axios from 'axios';
import { serverTime, useServerTime, type ServerTimeSyncOptions, type UseServerTimeReturn } from '@okkkde/use-server-time';
import { serverTime as vueTime, useServerTime as useVueServerTime, type ServerTimeSyncOptions as VueOptions } from '@okkkde/use-server-time/vue';
import { serverTime as reactTime, useServerTime as useReactServerTime, type ServerTimeSyncOptions as ReactOptions } from '@okkkde/use-server-time/react';
import { serverTime as mpServerTime, serverTimeBehavior, type ServerTimeSyncOptions as MpOptions } from '@okkkde/use-server-time/miniprogram';
${syncOptionsFixture}
const client = axios.create();
for (const options of syncOptions) {
  const vueOptions: VueOptions = options;
  const reactOptions: ReactOptions = options;
  const mpOptions: MpOptions = options;
  serverTime.syncByAxios(client, options)();
  vueTime.syncByAxios(client, vueOptions)();
  reactTime.syncByAxios(client, reactOptions)();
  mpServerTime.syncByWxRequest(mpOptions)?.();
}
const unbind = serverTime.syncByAxios(client);
unbind();
const unsubscribe = serverTime.subscribe(() => {});
unsubscribe();

const vueRet = useVueServerTime();
const rootRet: UseServerTimeReturn = useServerTime();
const reactSnap = useReactServerTime();
const mpRelease = mpServerTime.bindPages();
const wxRelease = mpServerTime.syncByWxRequest();
export { vueRet, rootRet, reactSnap, mpRelease, wxRelease, serverTimeBehavior };
`,
  );

  writeText(
    join(scenarioDir, 'type-full.cts'),
    `import axios = require('axios');
import rootPkg = require('@okkkde/use-server-time');
import vuePkg = require('@okkkde/use-server-time/vue');
import reactPkg = require('@okkkde/use-server-time/react');
import mpPkg = require('@okkkde/use-server-time/miniprogram');
import type { ServerTimeSyncOptions } from '@okkkde/use-server-time';
import type { ServerTimeSyncOptions as VueOptions } from '@okkkde/use-server-time/vue';
import type { ServerTimeSyncOptions as ReactOptions } from '@okkkde/use-server-time/react';
import type { ServerTimeSyncOptions as MpOptions } from '@okkkde/use-server-time/miniprogram';
${syncOptionsFixture}
const client = axios.create();
for (const options of syncOptions) {
  const vueOptions: VueOptions = options;
  const reactOptions: ReactOptions = options;
  const mpOptions: MpOptions = options;
  rootPkg.serverTime.syncByAxios(client, options)();
  vuePkg.serverTime.syncByAxios(client, vueOptions)();
  reactPkg.serverTime.syncByAxios(client, reactOptions)();
  mpPkg.serverTime.syncByWxRequest(mpOptions)?.();
}
mpPkg.serverTime.syncByWxRequest()?.();
const release = rootPkg.serverTime.syncByAxios(client);
release();
const unsubscribe = reactPkg.serverTime.subscribe(() => {});
unsubscribe();
const vueState = vuePkg.useServerTime();
const reactSnap = reactPkg.useServerTime();
const mpRelease = mpPkg.serverTime.bindPages();
export = { vueState, reactSnap, mpRelease };
`,
  );

  writeText(
    join(scenarioDir, 'type-forbidden-core.mts'),
    `import { createCoreClock } from '@okkkde/use-server-time/core';
export { createCoreClock };
`,
  );

  writeText(
    join(scenarioDir, 'type-forbidden-deep.mts'),
    `import * as internalMod from '@okkkde/use-server-time/dist/index.js';
export { internalMod };
`,
  );

  const modes = [
    { name: 'node16', module: 'Node16', moduleResolution: 'Node16', files: ['type-full.mts', 'type-full.cts'] },
    { name: 'nodenext', module: 'NodeNext', moduleResolution: 'NodeNext', files: ['type-full.mts', 'type-full.cts'] },
    { name: 'bundler', module: 'ESNext', moduleResolution: 'Bundler', files: ['type-full.mts'] },
  ];

  for (const mode of modes) {
    writeJson(join(scenarioDir, `tsconfig.${mode.name}.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mode.module,
        moduleResolution: mode.moduleResolution,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: mode.files,
    });
    runTsc(scenarioDir, `tsconfig.${mode.name}.json`);
    verifyRejectedExports(
      scenarioDir,
      { module: mode.module, moduleResolution: mode.moduleResolution, target: 'ES2022', lib: ['ES2022', 'DOM'] },
      mode.files.map((file) => file.replace('type-full', 'type-forbidden-factory')),
      Object.keys(publicValues),
    );
    const compilerOptions = {
      module: mode.module,
      moduleResolution: mode.moduleResolution,
      target: 'ES2022',
      lib: ['ES2022', 'DOM'],
    };
    for (const specifier of Object.keys(publicValues)) {
      const pathName = specifier.slice(packageName.length + 1) || 'root';
      const isMiniProgram = pathName === 'miniprogram';
      const files = mode.files.map((file) => file.replace('type-full', `type-bad-${pathName}`));
      const checks = [
        { source: `import { serverTime as clock } from '${specifier}';` },
        ...rejectedOptionChecks(isMiniProgram ? 'syncByWxRequest(' : 'syncByAxios(client, '),
      ];
      if (!isMiniProgram) checks.unshift({ source: "import axios from 'axios'; const client = axios.create();" });
      if (pathName === 'vue' || pathName === 'root') {
        checks.push(
          { source: `import { useServerTime, type UseServerTimeReturn } from '${specifier}';` },
          {
            source: 'const { syncByAxiosResponse } = useServerTime();',
            codes: [2339],
            name: 'syncByAxiosResponse',
          },
          {
            source: "type Removed = UseServerTimeReturn['syncByAxiosResponse'];",
            codes: [2339],
            message: 'syncByAxiosResponse',
          },
        );
      }
      verifyRejectedTypes(scenarioDir, compilerOptions, files, specifier, checks);
    }

    writeJson(join(scenarioDir, `tsconfig.${mode.name}.forbid-core.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mode.module,
        moduleResolution: mode.moduleResolution,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['type-forbidden-core.mts'],
    });
    runTsc(scenarioDir, `tsconfig.${mode.name}.forbid-core.json`, /TS2307|Cannot find module/);

    writeJson(join(scenarioDir, `tsconfig.${mode.name}.forbid-deep.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mode.module,
        moduleResolution: mode.moduleResolution,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['type-forbidden-deep.mts'],
    });
    runTsc(scenarioDir, `tsconfig.${mode.name}.forbid-deep.json`, /TS2307|Cannot find module/);
  }
}

function verifyNoAxiosConsumer(scenarioDir) {
  assert.equal(existsSync(join(scenarioDir, 'node_modules/axios')), false, '无 Axios 场景不得存在 axios');
  writeText(
    join(scenarioDir, 'no-axios.mts'),
    `import { serverTime, useServerTime } from '@okkkde/use-server-time';
import { useServerTime as useVueServerTime } from '@okkkde/use-server-time/vue';
import { useServerTime as useReactServerTime } from '@okkkde/use-server-time/react';
import { serverTime as mpServerTime, serverTimeBehavior } from '@okkkde/use-server-time/miniprogram';

const fakeClient = {
  interceptors: {
    response: {
      use: <R,>(fn: (response: R) => R): number => {
        void fn;
        return 1;
      },
      eject: (_id: number): void => {},
    },
  },
};
const unbind = serverTime.syncByAxios(fakeClient);
unbind();
const unsubscribe = serverTime.subscribe(() => {});
unsubscribe();
serverTime.syncByHeaders({ date: 'Wed, 01 Jan 2025 00:00:00 GMT' });
export const summary = {
  root: useServerTime,
  vue: useVueServerTime,
  react: useReactServerTime,
  mp: mpServerTime,
  behavior: serverTimeBehavior,
};
`,
  );

  for (const [name, mod, res] of [
    ['node16', 'Node16', 'Node16'],
    ['nodenext', 'NodeNext', 'NodeNext'],
    ['bundler', 'ESNext', 'Bundler'],
  ]) {
    writeJson(join(scenarioDir, `tsconfig.${name}.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mod,
        moduleResolution: res,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['no-axios.mts'],
    });
    runTsc(scenarioDir, `tsconfig.${name}.json`);
  }

  writeText(
    join(scenarioDir, 'run-no-axios.mjs'),
    `import assert from 'node:assert/strict';
import { serverTime } from '@okkkde/use-server-time';
import { serverTime as vueTime } from '@okkkde/use-server-time/vue';
import { serverTime as reactTime } from '@okkkde/use-server-time/react';
import { serverTime as mpTime } from '@okkkde/use-server-time/miniprogram';

const unsubscribe = serverTime.subscribe(() => {});
assert.equal(serverTime.syncByTimestamp(1_735_689_600_000), true);
unsubscribe();
assert.equal(serverTime.syncByHeaders({ date: 'Wed, 01 Jan 2025 00:00:00 GMT' }), false);
assert.equal(serverTime, vueTime);
assert.equal(vueTime, reactTime);
assert.equal(typeof mpTime.now(), 'number');
console.log('No-Axios runtime OK');
`,
  );
  assertCmdOk(process.execPath, [join(scenarioDir, 'run-no-axios.mjs')], { cwd: scenarioDir }, 'No-Axios runtime');
}

function verifyVueOnlyConsumer(scenarioDir) {
  assert.equal(existsSync(join(scenarioDir, 'node_modules/react')), false, 'Vue-only 场景不得存在 react');
  assert.equal(existsSync(join(scenarioDir, 'node_modules/axios')), false, 'Vue-only 场景不得存在 axios');

  writeText(
    join(scenarioDir, 'vue-only.mts'),
    `import { effectScope } from 'vue';
import { serverTime, useServerTime } from '@okkkde/use-server-time';
import { serverTime as vueServerTime, useServerTime as useVueServerTime } from '@okkkde/use-server-time/vue';

const scope = effectScope();
const state = scope.run(() => useServerTime());
const state2 = scope.run(() => useVueServerTime());
scope.stop();
export { serverTime, vueServerTime, state, state2 };
`,
  );

  for (const [name, mod, res] of [
    ['node16', 'Node16', 'Node16'],
    ['nodenext', 'NodeNext', 'NodeNext'],
    ['bundler', 'ESNext', 'Bundler'],
  ]) {
    writeJson(join(scenarioDir, `tsconfig.${name}.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mod,
        moduleResolution: res,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['vue-only.mts'],
    });
    runTsc(scenarioDir, `tsconfig.${name}.json`);
  }

  writeText(
    join(scenarioDir, 'run-vue-only.mjs'),
    `import assert from 'node:assert/strict';
import { effectScope } from 'vue';
import { serverTime, useServerTime } from '@okkkde/use-server-time';
import { serverTime as vueServerTime } from '@okkkde/use-server-time/vue';

assert.equal(serverTime, vueServerTime);
const scope = effectScope();
const ret = scope.run(() => useServerTime());
assert.equal(typeof ret.time.value, 'number');
scope.stop();
console.log('Vue-only runtime OK');
`,
  );
  assertCmdOk(process.execPath, [join(scenarioDir, 'run-vue-only.mjs')], { cwd: scenarioDir }, 'Vue-only runtime');
}

function verifyReactOnlyConsumer(scenarioDir) {
  assert.equal(existsSync(join(scenarioDir, 'node_modules/vue')), false, 'React-only 场景不得存在 vue');
  assert.equal(existsSync(join(scenarioDir, 'node_modules/axios')), false, 'React-only 场景不得存在 axios');

  writeText(
    join(scenarioDir, 'react-only.mts'),
    `import { createElement } from 'react';
import { serverTime, useServerTime } from '@okkkde/use-server-time/react';

export function ClockView() {
  const snapshot = useServerTime();
  return createElement('span', null, String(snapshot.time));
}
const unsubscribe = serverTime.subscribe(() => {});
unsubscribe();
export { serverTime };
`,
  );

  for (const [name, mod, res] of [
    ['node16', 'Node16', 'Node16'],
    ['nodenext', 'NodeNext', 'NodeNext'],
    ['bundler', 'ESNext', 'Bundler'],
  ]) {
    writeJson(join(scenarioDir, `tsconfig.${name}.json`), {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: mod,
        moduleResolution: res,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['react-only.mts'],
    });
    runTsc(scenarioDir, `tsconfig.${name}.json`);
  }

  writeText(
    join(scenarioDir, 'run-react-only.mjs'),
    `import assert from 'node:assert/strict';
import { serverTime, useServerTime } from '@okkkde/use-server-time/react';

assert.equal(typeof serverTime.now(), 'number');
assert.equal(typeof useServerTime, 'function');
let notifications = 0;
const unsubscribe = serverTime.subscribe(() => { notifications += 1; });
assert.equal(serverTime.syncByTimestamp(1_735_689_600_000), true);
const beforeUnsubscribe = notifications;
assert.ok(beforeUnsubscribe > 0);
unsubscribe();
assert.equal(serverTime.syncByTimestamp(1_735_689_601_000), true);
assert.equal(notifications, beforeUnsubscribe);
console.log('React-only runtime OK');
`,
  );
  assertCmdOk(process.execPath, [join(scenarioDir, 'run-react-only.mjs')], { cwd: scenarioDir }, 'React-only runtime');
}

function verifyLegacyTypes(scenarioDir, framework, source) {
  writeText(join(scenarioDir, 'consumer.mts'), source);
  writeText(join(scenarioDir, 'consumer.cts'), source);

  for (const [module, moduleResolution] of [
    ['Node16', 'Node16'],
    ['NodeNext', 'NodeNext'],
    ['ESNext', 'Bundler'],
  ]) {
    const settings = {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module,
        moduleResolution,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
      files: moduleResolution === 'Bundler' ? ['consumer.mts'] : ['consumer.mts', 'consumer.cts'],
    };
    writeJson(join(scenarioDir, 'tsconfig.legacy.json'), settings);
    const config = ts.parseJsonConfigFileContent(settings, ts.sys, scenarioDir);
    const program = ts.createProgram(config.fileNames, config.options);
    const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
    const upstream = diagnostics.filter(
      (diagnostic) =>
        framework === 'vue' &&
        diagnostic.code === 2344 &&
        diagnostic.file?.fileName.endsWith(
          '/@vue+runtime-core@3.0.11/node_modules/@vue/runtime-core/dist/runtime-core.d.ts',
        ) &&
        diagnostic.start !== undefined &&
        diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line === 1333,
    );
    const host = {
      getCurrentDirectory: () => scenarioDir,
      getCanonicalFileName: (file) => file,
      getNewLine: () => '\n',
    };
    const unexpected = diagnostics.filter((diagnostic) => !upstream.includes(diagnostic));
    assert.equal(unexpected.length, 0, ts.formatDiagnosticsWithColorAndContext(unexpected, host));
    console.log(
      `[legacy ${framework}] ${moduleResolution} ${config.fileNames.length === 2 ? 'ESM/CJS' : 'ESM'} skipLibCheck:false：非已知上游诊断为 0`,
    );
    const { status, stdout, stderr } = runCmd(
      process.execPath,
      [tscBin, '--noEmit', '--pretty', 'false', '-p', join(scenarioDir, 'tsconfig.legacy.json')],
      { cwd: scenarioDir },
    );
    console.log(`[legacy ${framework}] ${moduleResolution} tsc exit=${status}; 上游 TS2344=${upstream.length}`);
    assert.equal(status, upstream.length > 0 ? 2 : 0, stdout + stderr);
    if (upstream.length > 0) {
      console.log(ts.formatDiagnostics(upstream, host).trimEnd());
    }
  }
}

function verifyLegacyWebConsumers(workRoot, tgzPath) {
  const cases = [
    {
      framework: 'vue',
      otherFramework: 'react',
      versions: { vue: '3.0.11', '@vue/server-renderer': '3.0.11' },
      types: `import { createSSRApp, h, type Ref } from 'vue';
import { useServerTime } from '@okkkde/use-server-time';
import { useServerTime as useVueServerTime } from '@okkkde/use-server-time/vue';

export const app = createSSRApp({
  setup() {
    const { stop } = useServerTime();
    stop();
    const { time, isRelativeAccurate } = useVueServerTime();
    const timeRef: Ref<number> = time;
    const accurateRef: Ref<boolean> = isRelativeAccurate;
    return () => h('span', \`\${timeRef.value}:\${accurateRef.value}\`);
  },
});`,
    },
    {
      framework: 'react',
      otherFramework: 'vue',
      versions: { react: '18.3.1', 'react-dom': '18.3.1', '@types/react': '18.3.20', '@types/react-dom': '18.3.7' },
      types: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useServerTime } from '@okkkde/use-server-time/react';

export function ClockView() {
  const { time, isRelativeAccurate } = useServerTime();
  const epoch: number = time;
  const accurate: boolean = isRelativeAccurate;
  return createElement('span', null, \`\${epoch}:\${accurate}\`);
}

export function mountClock(container: Element) {
  const root = createRoot(container);
  root.render(createElement(ClockView));
  return () => root.unmount();
}`,
    },
  ];

  for (const { framework, otherFramework, versions, types } of cases) {
    const name = `consumer-legacy-${framework}`;
    const scenarioDir = join(workRoot, name);
    writeJson(join(scenarioDir, 'package.json'), { name, private: true, type: 'module' });
    const dependencies = Object.entries({ ...versions, jsdom: '29.1.1' });
    installIsolatedPackages(scenarioDir, [tgzPath, ...dependencies.map(([pkg, version]) => `${pkg}@${version}`)]);
    for (const [pkg, version] of dependencies) {
      const manifest = JSON.parse(readFileSync(join(scenarioDir, 'node_modules', pkg, 'package.json'), 'utf8'));
      assert.equal(manifest.version, version, `${name} 必须实际安装 ${pkg}@${version}`);
    }
    for (const pkg of [otherFramework, 'axios']) {
      assert.equal(existsSync(join(scenarioDir, 'node_modules', pkg)), false, `${name} 不得安装 ${pkg}`);
    }

    verifyLegacyTypes(scenarioDir, framework, types);
    verifyWebLifecycle(scenarioDir, framework);
  }
}

function verifyWebLifecycle(scenarioDir, framework) {
  const fixture = `legacy-${framework}.mjs`;
  for (const file of [fixture, 'legacy-browser.mjs']) {
    cpSync(join(__dirname, 'fixtures', file), join(scenarioDir, file));
  }
  for (const mode of ['ssr', 'browser']) {
    const result = assertCmdOk(
      process.execPath,
      [join(scenarioDir, fixture), mode],
      { cwd: scenarioDir, env: { ...process.env, NODE_ENV: 'development' } },
      `${basename(scenarioDir)} ${mode}`,
    );
    console.log(result.stdout.trim());
  }
}

function verifyMiniProgramOnlyAndTsMapping(scenarioDir) {
  assert.equal(existsSync(join(scenarioDir, 'node_modules/vue')), false, 'MP-only 场景不得存在 vue');
  assert.equal(existsSync(join(scenarioDir, 'node_modules/react')), false, 'MP-only 场景不得存在 react');
  assert.equal(existsSync(join(scenarioDir, 'node_modules/axios')), false, 'MP-only 场景不得存在 axios');

  // 1. 直接 /miniprogram 子路径验证（仅 ES2020 + types:[]）
  writeText(
    join(scenarioDir, 'mp-subpath.mts'),
    `import { serverTime, serverTimeBehavior, type ServerTimeSyncOptions } from '@okkkde/use-server-time/miniprogram';
${syncOptionsFixture}
for (const options of syncOptions) serverTime.syncByWxRequest(options)?.();
const unbindReq = serverTime.syncByWxRequest();
const unbindPages = serverTime.bindPages();
const snap = serverTime.getSnapshot();
export { unbindReq, unbindPages, snap, serverTimeBehavior };
`,
  );
  for (const [name, mod, res] of [
    ['node16', 'Node16', 'Node16'],
    ['nodenext', 'NodeNext', 'NodeNext'],
    ['bundler', 'ESNext', 'Bundler'],
  ]) {
    writeJson(join(scenarioDir, `tsconfig.subpath.${name}.json`), {
      compilerOptions: {
        target: 'ES2020',
        lib: ['ES2020'],
        types: [],
        module: mod,
        moduleResolution: res,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['mp-subpath.mts'],
    });
    runTsc(scenarioDir, `tsconfig.subpath.${name}.json`);
  }

  // 2. 5.3 原生 TS 微信示例：paths 将包根 @okkkde/use-server-time 指向 dist/miniprogram/index.d.ts，编译输出 require('@okkkde/use-server-time')
  writeText(
    join(scenarioDir, 'mp-src/app.ts'),
    `import { serverTime, type ServerTimeSyncOptions } from '@okkkde/use-server-time';
${syncOptionsFixture}
export function verifyMappedOptions() {
  return syncOptions.map((options) => serverTime.syncByWxRequest(options));
}

export function bootApp(): { stopRequest: (() => void) | undefined; stopPages: (() => void) | undefined } {
  const stopRequest = serverTime.syncByWxRequest();
  const stopPages = serverTime.bindPages();
  return { stopRequest, stopPages };
}
`,
  );
  writeText(
    join(scenarioDir, 'mp-src/page.ts'),
    `import { serverTime, serverTimeBehavior } from '@okkkde/use-server-time';

export function getPageConfig(): { behaviors: string[]; now: number } {
  return {
    behaviors: [serverTimeBehavior],
    now: serverTime.now(),
  };
}
`,
  );

  writeJson(join(scenarioDir, 'tsconfig.mp-root.json'), {
    compilerOptions: {
      target: 'ES2020',
      lib: ['ES2020'],
      types: [],
      module: 'CommonJS',
      moduleResolution: 'Node',
      baseUrl: '.',
      paths: {
        '@okkkde/use-server-time': ['./node_modules/@okkkde/use-server-time/dist/miniprogram/index.d.ts'],
      },
      rootDir: './mp-src',
      outDir: './mp-out',
      strict: true,
      skipLibCheck: false,
    },
    include: ['./mp-src/**/*.ts'],
  });
  assertCmdOk(
    process.execPath,
    [tscBin, '-p', join(scenarioDir, 'tsconfig.mp-root.json')],
    { cwd: scenarioDir },
    'tsc mp-root emit',
  );

  const emittedAppJs = readFileSync(join(scenarioDir, 'mp-out/app.js'), 'utf8');
  const emittedPageJs = readFileSync(join(scenarioDir, 'mp-out/page.js'), 'utf8');
  assert.match(emittedAppJs, /require\(["']@okkkde\/use-server-time["']\)/, '编译产出 app.js 必须 require 包根');
  assert.match(emittedPageJs, /require\(["']@okkkde\/use-server-time["']\)/, '编译产出 page.js 必须 require 包根');

  // 负向类型检查：拒绝 bindPages 传参
  writeText(
    join(scenarioDir, 'mp-bad-bindpages.ts'),
    `import { serverTime } from '@okkkde/use-server-time';
serverTime.bindPages(['pages/index/index']);
`,
  );
  writeJson(join(scenarioDir, 'tsconfig.mp-bad.json'), {
    compilerOptions: {
      target: 'ES2020',
      lib: ['ES2020'],
      types: [],
      module: 'CommonJS',
      moduleResolution: 'Node',
      baseUrl: '.',
      paths: {
        '@okkkde/use-server-time': ['./node_modules/@okkkde/use-server-time/dist/miniprogram/index.d.ts'],
      },
      strict: true,
      skipLibCheck: false,
      noEmit: true,
    },
    files: ['mp-bad-bindpages.ts'],
  });
  runTsc(scenarioDir, 'tsconfig.mp-bad.json', /TS2554|Expected 0 arguments/);
  verifyRejectedExports(
    scenarioDir,
    {
      target: 'ES2020',
      lib: ['ES2020'],
      types: [],
      module: 'CommonJS',
      moduleResolution: 'Node',
      baseUrl: '.',
      paths: { [packageName]: ['./node_modules/@okkkde/use-server-time/dist/miniprogram/index.d.ts'] },
    },
    ['mp-bad-factory.ts'],
    [packageName],
  );
  verifyRejectedTypes(
    scenarioDir,
    {
      target: 'ES2020',
      lib: ['ES2020'],
      types: [],
      module: 'CommonJS',
      moduleResolution: 'Node',
      baseUrl: '.',
      paths: { [packageName]: ['./node_modules/@okkkde/use-server-time/dist/miniprogram/index.d.ts'] },
    },
    ['mp-bad-options.ts'],
    '微信根名映射',
    [{ source: `import { serverTime as clock } from '${packageName}';` }, ...rejectedOptionChecks('syncByWxRequest(')],
  );

  // 3. 隔离复制 miniprogram_npm/@okkkde/use-server-time（完全脱离 node_modules）解析与运行验证
  const isolatedMpRunDir = join(scenarioDir, '../mp-isolated-runtime');
  const mpNpmPkgDir = join(isolatedMpRunDir, 'miniprogram_npm/@okkkde/use-server-time');
  mkdirSync(mpNpmPkgDir, { recursive: true });
  cpSync(join(scenarioDir, 'node_modules/@okkkde/use-server-time/dist/miniprogram'), mpNpmPkgDir, { recursive: true });
  cpSync(join(scenarioDir, 'mp-out'), join(isolatedMpRunDir, 'compiled'), { recursive: true });

  assert.equal(existsSync(join(isolatedMpRunDir, 'node_modules')), false, '隔离复制运行目录不得包含 node_modules');

  writeText(
    join(isolatedMpRunDir, 'verify-copied-mp.cjs'),
    `const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const mpNpmRoot = path.join(__dirname, 'miniprogram_npm');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === '@okkkde/use-server-time') {
    return path.join(mpNpmRoot, '@okkkde/use-server-time/index.js');
  }
  return origResolve.call(this, request, parent, isMain, options);
};

const listeners = new Map();
const emit = (name, evt) => {
  for (const fn of [...(listeners.get(name) ?? [])]) {
    fn(evt);
  }
};
const addL = (name) => (fn) => {
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name).add(fn);
};
const remL = (name) => (fn) => {
  listeners.get(name)?.delete(fn);
};

const pageA = {
  route: 'pages/index/index',
  data: {},
  updates: [],
  setData(patch) {
    Object.assign(this.data, patch);
    this.updates.push(patch);
  },
};
globalThis.getCurrentPages = () => [pageA];
globalThis.Behavior = (def) => {
  globalThis.__lastBehaviorDef = def;
  return 'behavior://server-time';
};
let headerHandler = null;
globalThis.wx = {
  getAppBaseInfo: () => ({ SDKVersion: '3.6.0' }),
  onBeforeAppRoute: addL('beforeAppRoute'),
  offBeforeAppRoute: remL('beforeAppRoute'),
  onAppRoute: addL('appRoute'),
  offAppRoute: remL('appRoute'),
  onBeforePageUnload: addL('beforePageUnload'),
  offBeforePageUnload: remL('beforePageUnload'),
  onAppShow: addL('appShow'),
  offAppShow: remL('appShow'),
  onAppHide: addL('appHide'),
  offAppHide: remL('appHide'),
  request(opts) {
    const task = {
      onHeadersReceived(cb) { headerHandler = cb; },
      offHeadersReceived() { headerHandler = null; },
    };
    setTimeout(() => {
      if (headerHandler) headerHandler({ header: { Date: 'Wed, 01 Jan 2025 00:00:00 GMT' } });
      if (opts && typeof opts.success === 'function') {
        opts.success({ statusCode: 200, header: { Date: 'Wed, 01 Jan 2025 00:00:00 GMT' }, data: {} });
      }
    }, 5);
    return task;
  },
};

const mp = require('@okkkde/use-server-time');
assert.deepEqual(Object.keys(mp).sort(), ['serverTime', 'serverTimeBehavior']);
assert.equal('dispose' in mp.serverTime, false);
const { bootApp } = require('./compiled/app.js');
const { getPageConfig } = require('./compiled/page.js');

const cfg = getPageConfig();
assert.deepEqual(cfg.behaviors, ['behavior://server-time']);
const { stopRequest, stopPages } = bootApp();
assert.equal(typeof stopRequest, 'function');
assert.equal(typeof stopPages, 'function');

emit('beforeAppRoute', {});
emit('appRoute', {});
assert.equal(typeof pageA.data.time, 'number');

globalThis.wx.request({
  url: 'https://example.invalid/ping',
  success() {
    assert.equal(pageA.data.isRelativeAccurate, true);
    stopPages();
    stopRequest();
    for (const [k, set] of listeners.entries()) {
      assert.equal(set.size, 0, '解绑后监听未归零: ' + k);
    }
    console.log('Isolated miniprogram_npm copy runtime OK');
  },
});
`,
  );
  assertCmdOk(
    process.execPath,
    [join(isolatedMpRunDir, 'verify-copied-mp.cjs')],
    { cwd: isolatedMpRunDir },
    'Isolated copied miniprogram_npm runtime',
  );
}

async function runNoTreeshakeRollupAudit(label, scenarioDir, entryCode, allowedExternals) {
  const entryPath = join(scenarioDir, `rollup-entry-${label}.mjs`);
  writeText(entryPath, entryCode);

  const externalList = new Set(allowedExternals);
  const bundle = await rollup({
    input: entryPath,
    treeshake: false,
    external: (id) => {
      for (const ext of externalList) {
        if (id === ext || id.startsWith(`${ext}/`)) {
          return true;
        }
      }
      return false;
    },
    plugins: [
      nodeResolve({
        rootDir: scenarioDir,
        modulePaths: [join(scenarioDir, 'node_modules')],
        extensions: ['.mjs', '.js', '.cjs'],
        exportConditions: ['import', 'module', 'default'],
      }),
    ],
    onwarn(warning) {
      if (warning.code === 'UNRESOLVED_IMPORT') {
        throw new Error(`[rollup-${label}] 存在未解析导入: ${warning.message}`);
      }
    },
  });

  try {
    const { output } = await bundle.generate({
      format: 'es',
    });
    const chunk = output[0];
    assert.ok(chunk && chunk.type === 'chunk', `[rollup-${label}] 未产出 chunk`);
    const imports = [...chunk.imports].sort();
    const moduleIds = Object.keys(chunk.modules)
      .filter((id) => !id.startsWith('\0'))
      .map((id) => relative(scenarioDir, id))
      .sort();

    for (const imp of imports) {
      assert.equal(
        allowedExternals.some((ext) => imp === ext || imp.startsWith(`${ext}/`)),
        true,
        `[rollup-${label}] 出现未授权外部导入: ${imp}`,
      );
    }
    assert.equal(imports.includes('axios'), false, `[rollup-${label}] 不得导入 axios`);

    const rawBytes = Buffer.byteLength(chunk.code, 'utf8');
    const gzipBytes = gzipSync(Buffer.from(chunk.code, 'utf8'), { level: 9 }).byteLength;

    return {
      label,
      imports,
      moduleIds,
      rawBytes,
      gzipBytes,
    };
  } finally {
    await bundle.close();
  }
}

async function main() {
  const workRoot = mkdtempSync('/tmp/ust-consumers-');
  const keepTemp = process.env.KEEP_CONSUMER_TMP === '1';

  try {
    const [option, existingTgz, ...extraArguments] = process.argv.slice(2);
    if (option !== undefined) {
      assert.ok(
        ['--legacy-web', '--candidate'].includes(option) &&
          existingTgz?.endsWith('.tgz') &&
          extraArguments.length === 0,
        '用法: node tests/use-server-time/consumers/run-consumers.mjs [(--legacy-web | --candidate) <候选包.tgz>]',
      );
    }

    let tgzPath;
    if (existingTgz !== undefined) {
      tgzPath = resolve(existingTgz);
    } else {
      const packDir = join(workRoot, 'pack');
      mkdirSync(packDir, { recursive: true });
      tgzPath = packCandidate(packDir);
    }
    console.log(`[pack] 候选包: ${tgzPath} SHA256=${createHash('sha256').update(readFileSync(tgzPath)).digest('hex')}`);
    if (option === '--legacy-web') {
      verifyLegacyWebConsumers(workRoot, tgzPath);
      return;
    }

    // 场景 1: 全量 + 真实 axios@1.13.2
    const fullDir = join(workRoot, 'consumer-full-axios');
    writeJson(join(fullDir, 'package.json'), { name: 'consumer-full-axios', private: true, type: 'module' });
    installIsolatedPackages(fullDir, [tgzPath, 'axios@1.13.2', 'vue@3.5.48', 'react@19.3.1', '@types/react@19.3.4']);

    const installedPkgDir = join(fullDir, 'node_modules/@okkkde/use-server-time');
    verifyCoreAndDistIsolation(installedPkgDir);
    verifyZeroSideEffects(fullDir);
    verifyAxiosDualMode(fullDir);

    // 场景 2: 完全不安装 axios（Vue + React）
    const noAxiosDir = join(workRoot, 'consumer-no-axios');
    writeJson(join(noAxiosDir, 'package.json'), { name: 'consumer-no-axios', private: true, type: 'module' });
    installIsolatedPackages(noAxiosDir, [tgzPath, 'vue@3.5.48', 'react@19.3.1', '@types/react@19.3.4']);
    verifyNoAxiosConsumer(noAxiosDir);

    // 场景 3: 只装 Vue（无 React/Axios）
    const vueOnlyDir = join(workRoot, 'consumer-vue-only');
    writeJson(join(vueOnlyDir, 'package.json'), { name: 'consumer-vue-only', private: true, type: 'module' });
    installIsolatedPackages(vueOnlyDir, [tgzPath, 'vue@3.5.48', '@vue/server-renderer@3.5.48', 'jsdom@29.1.1']);
    verifyVueOnlyConsumer(vueOnlyDir);
    verifyWebLifecycle(vueOnlyDir, 'vue');

    // 场景 4: 只装 React（无 Vue/Axios）
    const reactOnlyDir = join(workRoot, 'consumer-react-only');
    writeJson(join(reactOnlyDir, 'package.json'), { name: 'consumer-react-only', private: true, type: 'module' });
    installIsolatedPackages(reactOnlyDir, [
      tgzPath,
      'react@19.3.1',
      'react-dom@19.3.1',
      '@types/react@19.3.4',
      'jsdom@29.1.1',
    ]);
    verifyReactOnlyConsumer(reactOnlyDir);
    verifyWebLifecycle(reactOnlyDir, 'react');

    verifyLegacyWebConsumers(workRoot, tgzPath);

    // 场景 5: 不装任何框架与 Axios 的微信消费者 + 5.3 原生 TS 映射与隔离复制 miniprogram_npm
    const mpOnlyDir = join(workRoot, 'consumer-mp-only');
    writeJson(join(mpOnlyDir, 'package.json'), { name: 'consumer-mp-only', private: true });
    installIsolatedPackages(mpOnlyDir, [tgzPath]);
    verifyMiniProgramOnlyAndTsMapping(mpOnlyDir);

    // 5.2 关闭 Tree Shaking 的 Rollup 模块图与字节数审计
    const vueRollup = await runNoTreeshakeRollupAudit(
      'vue',
      vueOnlyDir,
      `export { serverTime, useServerTime } from '@okkkde/use-server-time/vue';\n`,
      ['vue'],
    );
    assert.equal(
      vueRollup.moduleIds.some((id) => id.includes('react') || id.includes('miniprogram') || id.includes('axios')),
      false,
      `Vue 模块图包含未授权模块: ${vueRollup.moduleIds.join(', ')}`,
    );

    const reactRollup = await runNoTreeshakeRollupAudit(
      'react',
      reactOnlyDir,
      `export { serverTime, useServerTime } from '@okkkde/use-server-time/react';\n`,
      ['react'],
    );
    assert.equal(
      reactRollup.moduleIds.some((id) => id.includes('vue') || id.includes('miniprogram') || id.includes('axios')),
      false,
      `React 模块图包含未授权模块: ${reactRollup.moduleIds.join(', ')}`,
    );

    // 微信入口是 CJS，单独用 Rollup + commonjs 或直接以 dist/miniprogram/index.js 为输入校验无外部依赖
    const mpDistFile = join(mpOnlyDir, 'node_modules/@okkkde/use-server-time/dist/miniprogram/index.js');
    const mpRollup = await runNoTreeshakeRollupAudit('miniprogram', mpOnlyDir, readFileSync(mpDistFile, 'utf8'), []);
    assert.deepEqual(mpRollup.imports, [], '微信产物不得存在任何外部依赖');
    assert.equal(mpRollup.moduleIds.length, 1, `微信产物必须为单文件自包含，实际: ${mpRollup.moduleIds.join(', ')}`);

    // 汇总候选包内全部 JS/CJS/DTS 产物字节数
    const distFiles = collectFilesRecursive(join(installedPkgDir, 'dist'));
    const distSizes = distFiles.map((full) => ({
      file: `dist/${relative(join(installedPkgDir, 'dist'), full)}`,
      ...measureFile(full),
    }));

    const report = {
      tgzPath: keepTemp ? tgzPath : '(cleaned)',
      rollupNoTreeshake: [vueRollup, reactRollup, mpRollup],
      distSizes,
    };

    console.log('\n=== Rollup (treeshake: false) 模块图与字节数审计 ===');
    for (const item of report.rollupNoTreeshake) {
      console.log(
        `- ${item.label}: raw=${String(item.rawBytes)} B, gzip=${String(item.gzipBytes)} B, externals=[${item.imports.join(', ')}], modules=[${item.moduleIds.join(', ')}]`,
      );
    }
    console.log('\n=== 候选包 dist/ 产物字节数明细 ===');
    for (const row of report.distSizes) {
      console.log(`- ${row.file}: raw=${String(row.rawBytes)} B, gzip=${String(row.gzipBytes)} B`);
    }
    console.log('\n[PASS] 5.1、5.2 与 5.3（隔离 TS 映射与复制运行）全部通过');
  } finally {
    if (!keepTemp) {
      rmSync(workRoot, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
