import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import nodeResolve from '@rollup/plugin-node-resolve';
import { rollup } from 'rollup';
import { dts } from 'rollup-plugin-dts';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(packageDir, 'dist');
const tmpDir = join(packageDir, '.build-tmp');
const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

const webEntryNames = ['index', 'vue', 'react'];
const requiredSourceEntries = ['src/index.ts', 'src/vue.ts', 'src/react.ts', 'src/miniprogram/index.ts'];

function isAllowedWebExternal(id) {
  return id === 'vue' || id === 'react' || id.startsWith('vue/') || id.startsWith('react/');
}

function isForbiddenModuleSpecifier(id) {
  return (
    id === 'axios' ||
    id.startsWith('axios/') ||
    id === '@okkkde/use-server-time/core' ||
    id.startsWith('@okkkde/use-server-time/core/')
  );
}

function createGuardPlugin(label, allowExternal) {
  return {
    name: `guard-${label}`,
    resolveId(source) {
      if (isForbiddenModuleSpecifier(source)) {
        throw new Error(`[${label}] 禁止引用内部或开发依赖模块: ${source}`);
      }
      if (!source.startsWith('.') && !source.startsWith('/') && !source.startsWith('\0')) {
        if (!allowExternal(source)) {
          throw new Error(`[${label}] 存在未授权外部依赖: ${source}`);
        }
      }
      return null;
    },
  };
}

function handleWarning(warning) {
  if (warning.code === 'UNRESOLVED_IMPORT') {
    throw new Error(`构建出现未解析依赖: ${warning.message}`);
  }
  console.warn(`[rollup] ${warning.message}`);
}

function runTsc(args) {
  execFileSync(process.execPath, [tscBin, ...args], {
    cwd: packageDir,
    stdio: 'inherit',
  });
}

function collectFiles(dir) {
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...collectFiles(fullPath));
    } else if (entry.isFile()) {
      result.push(fullPath);
    }
  }
  return result;
}

function extractRelativeChunkImports(code, extension) {
  const escapedExt = extension.replace('.', '\\.');
  const esmRegex = new RegExp(`from\\s+['"](\\.\\/chunks\\/[^'"]+${escapedExt})['"]`, 'g');
  const cjsRegex = new RegExp(`require\\(['"](\\.\\/chunks\\/[^'"]+${escapedExt})['"]\\)`, 'g');
  const found = new Set();
  for (const match of code.matchAll(esmRegex)) {
    if (match[1]) {
      found.add(match[1]);
    }
  }
  for (const match of code.matchAll(cjsRegex)) {
    if (match[1]) {
      found.add(match[1]);
    }
  }
  return found;
}

function assertSharedChunk(formatLabel, extension) {
  const sets = webEntryNames.map((name) => {
    const filePath = join(distDir, `${name}${extension}`);
    const content = readFileSync(filePath, 'utf8');
    return extractRelativeChunkImports(content, extension);
  });
  const [first, ...rest] = sets;
  const shared = [...(first ?? [])].filter((chunk) => rest.every((set) => set.has(chunk)));
  if (shared.length === 0) {
    throw new Error(`[${formatLabel}] 未检测到 .、./vue、./react 共享的默认时钟 chunk (${extension})`);
  }
  console.log(`[verify] ${formatLabel} 共享 chunk: ${shared.join(', ')}`);
}

function assertDistInvariants() {
  const expectedFiles = [
    'index.js',
    'vue.js',
    'react.js',
    'index.cjs',
    'vue.cjs',
    'react.cjs',
    'index.d.ts',
    'vue.d.ts',
    'react.d.ts',
    'index.d.cts',
    'vue.d.cts',
    'react.d.cts',
    'miniprogram/index.js',
    'miniprogram/index.d.ts',
    'miniprogram/package.json',
  ];

  for (const rel of expectedFiles) {
    const full = join(distDir, rel);
    if (!existsSync(full)) {
      throw new Error(`构建产物缺失: dist/${rel}`);
    }
  }

  const mpPkgRaw = readFileSync(join(distDir, 'miniprogram/package.json'), 'utf8');
  const mpPkg = JSON.parse(mpPkgRaw);
  if (mpPkg.type !== 'commonjs') {
    throw new Error('dist/miniprogram/package.json 必须声明 "type": "commonjs"');
  }

  const mpJs = readFileSync(join(distDir, 'miniprogram/index.js'), 'utf8');
  if (/\brequire\s*\(/.test(mpJs) || /\bimport\s+(?:[^'"]+\s+from\s+)?['"]/.test(mpJs)) {
    throw new Error('dist/miniprogram/index.js 必须完全自包含，禁止外部 require/import');
  }

  const mpDts = readFileSync(join(distDir, 'miniprogram/index.d.ts'), 'utf8');
  if (
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]+\s+from\s+)?['"]/.test(mpDts) ||
    /\/\/\/\s*<reference\b/.test(mpDts)
  ) {
    throw new Error('dist/miniprogram/index.d.ts 必须完全闭合，禁止外部 import/export from/reference');
  }

  const moduleSpecifierAxiosPattern = /(?:from|require\(|import\()\s*['"]axios(?:\/[^'"]*)?['"]|types=['"]axios['"]/;
  const coreSubpathPattern = /@okkkde\/use-server-time\/core(?:\/|['"])/;

  for (const file of collectFiles(distDir)) {
    if (file.endsWith('.json')) {
      continue;
    }
    const content = readFileSync(file, 'utf8');
    if (moduleSpecifierAxiosPattern.test(content)) {
      throw new Error(`产物泄露 Axios 模块引用: ${file}`);
    }
    if (coreSubpathPattern.test(content)) {
      throw new Error(`产物泄露 /core 子路径引用: ${file}`);
    }
  }

  assertSharedChunk('ESM', '.js');
  assertSharedChunk('CJS', '.cjs');
}

async function buildWebRuntime() {
  const input = {
    index: join(tmpDir, 'web/index.js'),
    vue: join(tmpDir, 'web/vue.js'),
    react: join(tmpDir, 'web/react.js'),
  };

  const bundle = await rollup({
    input,
    external: isAllowedWebExternal,
    onwarn: handleWarning,
    plugins: [createGuardPlugin('web-runtime', isAllowedWebExternal), nodeResolve({ extensions: ['.js', '.mjs'] })],
  });

  try {
    await bundle.write({
      dir: distDir,
      format: 'es',
      entryFileNames: '[name].js',
      chunkFileNames: 'chunks/[name]-[hash].js',
    });
    await bundle.write({
      dir: distDir,
      format: 'cjs',
      entryFileNames: '[name].cjs',
      chunkFileNames: 'chunks/[name]-[hash].cjs',
      exports: 'named',
    });
  } finally {
    await bundle.close();
  }
}

async function buildWebDeclarations() {
  for (const name of webEntryNames) {
    const inputPath = join(tmpDir, `web/${name}.d.ts`);
    const bundle = await rollup({
      input: inputPath,
      external: isAllowedWebExternal,
      onwarn: handleWarning,
      plugins: [createGuardPlugin(`web-dts-${name}`, isAllowedWebExternal), dts()],
    });

    try {
      await bundle.write({
        file: join(distDir, `${name}.d.ts`),
        format: 'es',
      });
      await bundle.write({
        file: join(distDir, `${name}.d.cts`),
        format: 'es',
      });
    } finally {
      await bundle.close();
    }
  }
}

async function buildMiniProgram() {
  const mpOutDir = join(distDir, 'miniprogram');
  mkdirSync(mpOutDir, { recursive: true });

  const jsBundle = await rollup({
    input: join(tmpDir, 'miniprogram/miniprogram/index.js'),
    external: () => false,
    onwarn: handleWarning,
    plugins: [createGuardPlugin('miniprogram-runtime', () => false), nodeResolve({ extensions: ['.js', '.mjs'] })],
  });

  try {
    await jsBundle.write({
      file: join(mpOutDir, 'index.js'),
      format: 'cjs',
      exports: 'named',
    });
  } finally {
    await jsBundle.close();
  }

  const dtsBundle = await rollup({
    input: join(tmpDir, 'miniprogram/miniprogram/index.d.ts'),
    external: () => false,
    onwarn: handleWarning,
    plugins: [createGuardPlugin('miniprogram-dts', () => false), dts()],
  });

  try {
    await dtsBundle.write({
      file: join(mpOutDir, 'index.d.ts'),
      format: 'es',
    });
  } finally {
    await dtsBundle.close();
  }

  writeFileSync(join(mpOutDir, 'package.json'), '{\n  "type": "commonjs"\n}\n', 'utf8');
}

async function main() {
  rmSync(distDir, { recursive: true, force: true });
  rmSync(tmpDir, { recursive: true, force: true });

  const missing = requiredSourceEntries.filter((rel) => !existsSync(join(packageDir, rel)));
  if (missing.length > 0) {
    throw new Error(`缺少必需源码入口文件，无法构建: ${missing.join(', ')}`);
  }

  runTsc(['--noEmit', '-p', 'tsconfig.core.json']);
  runTsc(['-p', 'tsconfig.miniprogram.json']);
  runTsc(['-p', 'tsconfig.web.json']);

  mkdirSync(distDir, { recursive: true });

  await buildWebRuntime();
  await buildWebDeclarations();
  await buildMiniProgram();

  assertDistInvariants();
  rmSync(tmpDir, { recursive: true, force: true });
  console.log('[build] @okkkde/use-server-time 构建与产物不变量校验完成');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
