import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const packageDir = resolve(process.cwd(), 'packages/use-server-time');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

describe('package workspace contract', () => {
  it('exposes only the four approved entry points without /core or wildcards', () => {
    const manifest = readJsonRecord(resolve(packageDir, 'package.json'));

    expect(manifest.name).toBe('@okkkde/use-server-time');
    expect(manifest.version).toBe('0.0.0');
    expect(manifest.license).toBe('PolyForm-Noncommercial-1.0.0');
    expect(manifest.sideEffects).toBe(false);
    expect(manifest.miniprogram).toBe('dist/miniprogram');

    const exportsMap = manifest.exports;
    expect(isRecord(exportsMap)).toBe(true);
    if (!isRecord(exportsMap)) {
      return;
    }

    const keys = Object.keys(exportsMap);
    expect(keys).toEqual(['.', './vue', './react', './miniprogram']);
    expect(keys.some((key) => key.includes('core') || key.includes('*'))).toBe(false);
  });

  it('keeps axios out of member manifests and marks vue/react as optional peers', () => {
    const manifest = readJsonRecord(resolve(packageDir, 'package.json'));

    expect(manifest.dependencies).toBeUndefined();

    for (const field of ['peerDependencies', 'devDependencies']) {
      const deps = manifest[field];
      expect(isRecord(deps)).toBe(true);
      if (isRecord(deps)) {
        expect('axios' in deps).toBe(false);
      }
    }

    const peerMeta = manifest.peerDependenciesMeta;
    expect(isRecord(peerMeta)).toBe(true);
    if (!isRecord(peerMeta)) {
      return;
    }

    const vueMeta = peerMeta.vue;
    const reactMeta = peerMeta.react;
    expect(isRecord(vueMeta) && vueMeta.optional === true).toBe(true);
    expect(isRecord(reactMeta) && reactMeta.optional === true).toBe(true);
  });

  it('delegates member test script to root test:server-time and preserves PolyForm license', () => {
    const manifest = readJsonRecord(resolve(packageDir, 'package.json'));
    const scripts = manifest.scripts;
    expect(isRecord(scripts)).toBe(true);
    if (isRecord(scripts)) {
      expect(scripts.test).toBe('pnpm -w run test:server-time');
      expect(scripts.build).toBe('node scripts/build.mjs');
    }

    const license = readFileSync(resolve(packageDir, 'LICENSE'), 'utf8');
    expect(license).toContain('PolyForm Noncommercial License 1.0.0');
  });
});
