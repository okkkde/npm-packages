import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import semver from 'semver';

const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const git = (...args) => run('git', ...args);
const pnpm = (...args) => run('pnpm', ...args);
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const record = '.github/npm-release.json';
const [mode, base] = process.argv.slice(2);
const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), 'npm-plan-'));

function generate() {
  const source = git('rev-parse', 'HEAD');
  const file = join(temp, 'plan.json');
  pnpm('exec', 'changeset', 'status', '--output', file);
  const { releases, changesets } = read(file);
  const members = JSON.parse(pnpm('-r', 'list', '--depth', '-1', '--json')).filter((m) => m.path !== process.cwd());
  const items = releases
    .filter((r) => r.newVersion !== r.oldVersion)
    .map(({ name, oldVersion, newVersion }) => {
      const member = members.find((m) => m.name === name);
      assert(member && member.version === oldVersion && semver.gt(newVersion, oldVersion), 'Invalid package plan');
      const path = member.path.slice(process.cwd().length + 1);
      assert(/^packages\/[\w.-]+$/.test(path) && /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name));
      const manifest = read(path + '/package.json');
      return { name, path, oldVersion, newVersion, private: !!manifest.private };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (!items.length) return false;
  assert(changesets.length, 'Missing changesets');
  pnpm('exec', 'changeset', 'version');
  pnpm('install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts');
  const body = [];
  for (const item of items) {
    const { path, name, oldVersion, newVersion } = item;
    assert.equal(read(path + '/package.json').version, newVersion);
    const log = readFileSync(path + '/CHANGELOG.md', 'utf8');
    const entry = log.split(/^## /m)[1];
    assert(entry?.startsWith(newVersion + '\n'), 'Missing changelog entry');
    const notes = entry.slice(newVersion.length).trim();
    assert(notes && !notes.includes('<!-- ci-toolkit:'));
    body.push(
      '# ' +
        name +
        ': `' +
        oldVersion +
        ' -> ' +
        newVersion +
        '`\n\n' +
        notes.replace(/^### (Major|Minor|Patch) Changes$/gm, (_, level) => '## ' + level.toLowerCase()),
    );
  }
  writeFileSync(
    record,
    JSON.stringify({ source, changesets: changesets.map((c) => c.id).sort(), items }, null, 2) + '\n',
  );
  pnpm(
    'exec',
    'prettier',
    '--write',
    record,
    ...items.flatMap((i) => [i.path + '/package.json', i.path + '/CHANGELOG.md']),
  );
  git('add', '-A');
  const changed = git('diff', '--cached', '--name-only').split('\n');
  const allowed = new Set([
    record,
    'pnpm-lock.yaml',
    ...items.flatMap((i) => [i.path + '/package.json', i.path + '/CHANGELOG.md']),
    ...changesets.map((c) => '.changeset/' + c.id + '.md'),
  ]);
  assert(
    changed.every((f) => allowed.has(f)),
    'Unexpected version diff: ' + changed,
  );
  assert(
    changesets.every((c) => !existsSync('.changeset/' + c.id + '.md')),
    'Unconsumed changeset',
  );
  if (mode === 'prepare') {
    const title =
      'release: version update' +
      (members.length === 1 ? ' ' + items[0].name + ' ' + items[0].oldVersion + ' -> ' + items[0].newVersion : '');
    writeFileSync(root + '/node_modules/version-body.md', body.join('\n\n'));
    writeFileSync(
      root + '/node_modules/version.patch',
      execFileSync('git', ['diff', '--cached', '--binary'], { maxBuffer: 32 * 1024 * 1024 }),
    );
    if (process.env.GITHUB_OUTPUT)
      writeFileSync(process.env.GITHUB_OUTPUT, 'title=' + title + '\nready=true\n', { flag: 'a' });
  }
  return true;
}

// Replay on the exact parent. The resulting Git tree must match every byte of the merge.
const source = mode === 'prepare' ? git('rev-parse', 'HEAD') : base;
assert(/^[a-f0-9]{40}$/.test(source));
const dir = join(temp, 'workspace');
git('clone', '--no-hardlinks', '--no-checkout', root, dir);
try {
  process.chdir(dir);
  // Changesets resolves the local base branch even on detached PR runners.
  git('checkout', '-B', 'main', source);
  pnpm('install', '--frozen-lockfile', '--ignore-scripts');
  const ready = generate();
  if (mode === 'verify') {
    assert(ready, 'No version changes');
    assert.equal(
      git('write-tree'),
      run('git', '-C', root, 'rev-parse', 'HEAD^{tree}'),
      'Version merge differs from replay',
    );
  }
} finally {
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
}
