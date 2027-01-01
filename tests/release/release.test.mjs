import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPull, branch } from '../../scripts/release/source.mjs';
import { validatePackage, order } from '../../scripts/release/pack.mjs';
import { authError, deliver, channel } from '../../scripts/release/publish.mjs';

const item = { name: '@demo/a', newVersion: '2.0.0', integrity: 'sha512-test' };
const version = { dist: { integrity: item.integrity } };
const published = { versions: { '2.0.0': version }, 'dist-tags': { latest: '2.0.0' } };

test('只接受同仓库受管版本合并', () => {
  const repo = { full_name: 'org/pkg' };
  const pr = {
    head: { repo, ref: branch },
    base: { repo, ref: 'main' },
    merged_at: 'today',
    merge_commit_sha: 'abc',
    body: '<!-- ci-toolkit:version-pr -->\nSource: base',
  };
  verifyPull(pr, repo.full_name, 'abc', 'base');
  assert.throws(() => verifyPull(pr, repo.full_name, 'wrong', 'base'));
  assert.throws(() => verifyPull({ ...pr, body: '' }, repo.full_name, 'abc', 'base'));
  assert.throws(() =>
    verifyPull({ ...pr, head: { ref: branch, repo: { full_name: 'fork/pkg' } } }, repo.full_name, 'abc', 'base'),
  );
});

test('打包时拒绝私有包、未解析依赖、密钥和缺失入口', () => {
  const pkg = { name: item.name, version: item.newVersion, main: './index.js' };
  const files = ['package/index.js'];
  assert.equal(validatePackage(pkg, files, item), 'restricted');
  assert.throws(() => validatePackage({ ...pkg, private: true }, files, item));
  assert.throws(() => validatePackage({ ...pkg, dependencies: { b: 'workspace:^' } }, files, item));
  assert.throws(() => validatePackage(pkg, [...files, 'package/.env.local'], item));
  assert.throws(() => validatePackage(pkg, [], item));
});

test('按依赖排序并阻止循环发布', () => {
  const a = { name: 'a', needs: [] },
    b = { name: 'b', needs: ['a'] };
  assert.deepEqual(order([b, a]), [a, b]);
  assert.throws(() => order([b, { ...a, needs: ['b'] }]));
});

test('只有认证错误和当前包的首次上传错误允许回退', () => {
  assert(authError('npm error code E401', item.name));
  const put = '404 Not Found - PUT https://registry.npmjs.org/@demo%2fa - Not found';
  assert(authError(put, item.name));
  assert(!authError(put.replace('PUT', 'GET'), item.name));
  assert(!authError(put, '@demo/b'));
  assert(!authError('ETIMEDOUT', item.name));
});

test('上传后延迟可见只读轮询并复用相同版本', async () => {
  let uploads = 0,
    reads = 0;
  const api = {
    lookup: async () => (++reads < 3 ? {} : published),
    upload: async () => uploads++,
    sleep: async () => {},
  };
  await deliver(item, api);
  await deliver(item, api);
  assert.equal(uploads, 1);
  assert.equal(reads, 4);
});

test('不可见超时及摘要冲突阻止交付', async () => {
  await assert.rejects(deliver(item, { lookup: async () => ({}), upload: async () => {}, attempts: 1 }), /pending/);
  await assert.rejects(deliver({ ...item, integrity: 'different' }, { lookup: async () => published }), /conflict/);
});

test('补发不回退稳定版，预发布独立晋升', async () => {
  assert.equal(channel('1.0.0', published['dist-tags']), null);
  assert.equal(channel('3.0.0-beta.1', published['dist-tags']), 'beta');
  const tags = { latest: '1.0.0' };
  await deliver(item, {
    lookup: async () => ({ ...published, 'dist-tags': tags }),
    promote: async (tag) => {
      tags[tag] = item.newVersion;
    },
  });
  assert.equal(tags.latest, item.newVersion);
});
