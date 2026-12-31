import { spawnSync, execFileSync } from 'node:child_process';
import { realpathSync, readFileSync, writeFileSync, mkdtempSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import semver from 'semver';
import { digest, inspectArchive } from './pack.mjs';

const registry = 'https://registry.npmjs.org/';
export function authError(message, name) {
  return (
    /\b(E401|E403|ENEEDAUTH)\b/.test(message) ||
    message.toLowerCase().includes('404 not found - put ' + registry + name.replace('/', '%2f') + ' -')
  );
}
export function channel(version, tags) {
  const tag = semver.prerelease(version) ? 'beta' : 'latest';
  return tags[tag] && semver.gt(tags[tag], version) ? null : tag;
}

export async function deliver(item, { lookup, upload, promote, sleep = wait, attempts = 10 }) {
  const { name, newVersion: v, integrity } = item;
  let state = await lookup();
  if (!state.versions?.[v]) {
    const tag = semver.prerelease(v) && channel(v, state['dist-tags'] ?? {}) ? 'beta' : 'candidate';
    await upload(tag);
    for (let i = 0; i < attempts; i++) {
      state = await lookup();
      if (state.versions?.[v]) break;
      if (i + 1 < attempts) await sleep(6000);
    }
  }
  assert(state.versions?.[v], 'Upload pending verification, recover after registry visibility');
  assert.equal(state.versions[v].dist.integrity, integrity, 'Registry integrity conflict');
  const target = channel(v, state['dist-tags']);
  if (target && state['dist-tags'][target] !== v) {
    await promote(target);
    state = await lookup();
    assert.equal(state['dist-tags'][target], v, 'Wrong dist-tag');
  }
  if (semver.prerelease(v)) assert.notEqual(state['dist-tags'].latest, v, 'Prerelease unexpectedly selected as latest');
}

function client(item) {
  const { name, newVersion: v, file, access } = item;
  const cwd = mkdtempSync(join(process.env.RUNNER_TEMP, 'npm-'));
  const config = join(cwd, 'auth.npmrc');
  const empty = join(cwd, 'empty.npmrc');
  writeFileSync(empty, '');
  writeFileSync(config, '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n', { mode: 0o600 });
  const url = registry + name.replace('/', '%2f');
  const lookup = async () => {
    const response = await fetch(url, {
      headers:
        access === 'restricted' && process.env.NPM_TOKEN ? { Authorization: 'Bearer ' + process.env.NPM_TOKEN } : {},
      redirect: 'error',
    });
    if (response.status === 404) return {};
    assert(response.ok, 'Registry query failed ' + response.status);
    return response.json();
  };
  function npm(args, token) {
    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      NPM_CONFIG_USERCONFIG: token ? config : empty,
    };
    for (const [key, val] of Object.entries(process.env)) {
      if (key.startsWith('GITHUB_') && !key.includes('TOKEN')) env[key] = val;
      if (!token && key.startsWith('ACTIONS_ID_TOKEN_REQUEST_')) env[key] = val;
    }
    if (token) env.NODE_AUTH_TOKEN = token;
    return spawnSync('npm', [...args, '--ignore-scripts', '--registry=' + registry], {
      env,
      cwd,
      encoding: 'utf8',
      timeout: 120000,
    });
  }
  async function authenticated(args) {
    const first = npm(args);
    if (first.status === 0) {
      console.log(name, args[0], 'OIDC succeeded');
      return;
    }
    if (args[0] === 'publish' && (await lookup()).versions?.[v]) return;
    assert(
      authError(first.stderr ?? '', name) && process.env.NPM_TOKEN,
      'npm ' + args[0] + ' failed, check auth, policy and registry state',
    );
    console.log(name, 'retrying authenticated operation with NPM_TOKEN');
    assert.equal(
      npm(args, process.env.NPM_TOKEN).status,
      0,
      'npm token operation failed, check 2FA and package permissions',
    );
  }
  return {
    lookup,
    upload: (tag) => authenticated(['publish', file, '--access', access, '--tag', tag]),
    promote: (tag) => authenticated(['dist-tag', 'add', name + '@' + v, tag]),
  };
}

if (import.meta.main) {
  const out = join(process.env.RUNNER_TEMP, 'output');
  const plan = JSON.parse(execFileSync('git', ['show', process.env.SOURCE + ':.github/npm-release.json'])).items.filter(
    (i) => !i.private,
  );
  const items = JSON.parse(readFileSync(join(out, 'packages.json')));
  assert.deepEqual(items.map((i) => i.name).sort(), plan.map((i) => i.name).sort());
  for (const item of items) {
    const expected = plan.find((i) => i.name === item.name);
    assert(expected.newVersion === item.newVersion && /^\/out\/packs-[a-zA-Z0-9]+\/\d+\.tgz$/.test(item.file));
    const manifest = JSON.parse(
      execFileSync('git', ['show', process.env.SOURCE + ':' + expected.path + '/package.json']),
    );
    assert.equal(item.access, manifest.publishConfig?.access ?? 'restricted');
    item.file = join(out, item.file.slice(5));
    assert.equal(realpathSync(item.file), realpathSync(out) + item.file.slice(out.length));
    assert.equal(inspectArchive(item.file, expected).access, item.access);
  }
  const done = [];
  for (const item of items) {
    try {
      assert(
        item.needs.every((n) => done.some((d) => d.name === n)),
        'Dependency not published',
      );
      assert.equal(digest(item.file), item.integrity);
      await deliver(item, client(item));
      done.push({ name: item.name, version: item.newVersion, integrity: item.integrity });
    } catch (e) {
      console.error(item.name, e.message);
      process.exitCode = 1;
    }
  }
  appendFileSync(process.env.GITHUB_OUTPUT, 'published=' + JSON.stringify(done) + '\n');
}
