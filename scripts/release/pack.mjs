import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import semver from 'semver';

export const digest = (file) => 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
function strings(value) {
  if (typeof value === 'string') return [value];
  return Object.values(value ?? {}).flatMap(strings);
}
export function validatePackage(pkg, files, item) {
  assert(pkg.name === item.name && pkg.version === item.newVersion && !pkg.private, 'Package mismatch');
  assert(!files.some((f) => /(^|\/)(\.env(?:\..*)?|\.npmrc|\.git|.*\.(?:key|pem))(\/|$)/i.test(f)), 'Sensitive file');
  const config = pkg.publishConfig ?? {};
  assert(!config.registry || new URL(config.registry).href === 'https://registry.npmjs.org/', 'Unexpected registry');
  assert(
    Object.keys(config).every((k) =>
      ['access', 'registry', 'provenance', 'tag', 'directory', 'linkDirectory'].includes(k),
    ),
    'Unexpected publish config',
  );
  const access = config.access ?? 'restricted';
  assert(
    access === 'public' || (access === 'restricted' && pkg.name.startsWith('@')),
    'Explicit public access required for unscoped packages',
  );
  for (const field of ['main', 'module', 'types', 'typings', 'bin', 'exports']) {
    for (const entry of strings(pkg[field])) {
      const pattern = '^package/' + entry.replace(/^\.\//, '').split('*').map(RegExp.escape).join('.*') + '$';
      assert(
        files.some((f) => new RegExp(pattern).test(f)),
        'Missing entry ' + entry,
      );
    }
  }
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    assert(
      !Object.values(pkg[key] ?? {}).some((v) => /^(workspace|link|file):/.test(v)),
      'Unresolved local dependency',
    );
  }
  return access;
}

export function order(items) {
  const sorted = [],
    remaining = new Map(items.map((i) => [i.name, i]));
  while (remaining.size) {
    const next = [...remaining.values()].find((i) => i.needs.every((name) => !remaining.has(name)));
    assert(next, 'Cyclic release dependencies');
    sorted.push(next);
    remaining.delete(next.name);
  }
  return sorted;
}
export function inspectArchive(file, item) {
  const tar = (...args) => execFileSync('tar', args, { encoding: 'utf8' });
  const pkg = JSON.parse(tar('-xOf', file, 'package/package.json'));
  const access = validatePackage(pkg, tar('-tzf', file).trim().split('\n'), item);
  return { pkg, access };
}

if (import.meta.main) {
  const plan = read('.github/npm-release.json');
  const items = plan.items.filter((i) => !i.private);
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP, 'packs-'));
  for (const [index, item] of items.entries()) {
    const file = join(dir, index + '.tgz');
    execFileSync('pnpm', ['pack', '--out', file], { cwd: item.path, stdio: 'inherit' });
    const { pkg, access } = inspectArchive(file, item);
    const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
    const needs = [];
    for (const dep of plan.items) {
      if (!(dep.name in deps)) continue;
      assert(!dep.private && semver.satisfies(dep.newVersion, deps[dep.name]), 'Unpublishable dependency ' + dep.name);
      needs.push(dep.name);
    }
    Object.assign(item, { file, access, needs, integrity: digest(file) });
  }
  writeFileSync(join(process.env.RUNNER_TEMP, 'packages.json'), JSON.stringify(order(items)));
}
