import { execFileSync } from 'node:child_process';
import { writeFileSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const { SOURCE, RECEIPT, GITHUB_OUTPUT, GITHUB_REPOSITORY } = process.env;
const { name, version, integrity } = JSON.parse(RECEIPT);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const plan = JSON.parse(git('show', SOURCE + ':.github/npm-release.json'));
const item = plan.items.find((i) => i.name === name && i.newVersion === version && !i.private);
assert(item && /^sha512-[a-zA-Z0-9+/]+=*$/.test(integrity));
const tag = name + '@' + version;
const log = git('show', SOURCE + ':' + item.path + '/CHANGELOG.md').split(/^## /m)[1];
assert(log.startsWith(version + '\n'));
writeFileSync('notes.md', log.slice(version.length).trim() + '\n');
const asset = name.replace(/^@/, '').replace('/', '-') + '-' + version + '.sha512';
const data = Buffer.from(integrity.slice(7), 'base64').toString('hex') + '  ' + asset.slice(0, -7) + '.tgz\n';
writeFileSync(asset, data);
writeFileSync(
  'assets.json',
  JSON.stringify([{ name: asset, path: asset, hash: 'sha256:' + createHash('sha256').update(data).digest('hex') }]),
);
const prerelease = version.includes('-');
const releases = JSON.parse(
  execFileSync('gh', ['api', '--paginate', '--slurp', 'repos/' + GITHUB_REPOSITORY + '/releases?per_page=100'], {
    encoding: 'utf8',
  }),
).flat();
const main = git('rev-list', '--first-parent', 'origin/main').split('\n');
const rank = main.indexOf(SOURCE);
assert(rank >= 0);
const latest =
  !prerelease &&
  releases
    .filter((r) => !r.draft && !r.prerelease && r.tag_name !== tag)
    .every((r) => {
      const other = main.indexOf(r.target_commitish);
      return other > rank || (other === rank && r.tag_name < tag);
    });
appendFileSync(GITHUB_OUTPUT, 'tag=' + tag + '\nlatest=' + latest + '\nprerelease=' + prerelease + '\n');
