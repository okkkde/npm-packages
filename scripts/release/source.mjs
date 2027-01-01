import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const branch = 'release/version-update';
export function verifyPull(pr, repo, sha, base) {
  assert(
    pr.merged_at && pr.merge_commit_sha === sha && pr.base.ref === 'main' && pr.head.ref === branch,
    'Wrong version merge',
  );
  assert(pr.head.repo?.full_name === repo && pr.base.repo.full_name === repo, 'Unexpected repository');
  assert(
    pr.body?.includes('<!-- ci-toolkit:version-pr -->') && pr.body.includes('Source: ' + base),
    'Missing version source',
  );
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY: repo, GITHUB_EVENT_PATH, GITHUB_OUTPUT, GH_TOKEN } = process.env;
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH));
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const api = async (path) => {
    const response = await fetch('https://api.github.com/repos/' + repo + '/' + path, {
      headers: { Authorization: 'Bearer ' + GH_TOKEN },
    });
    assert(response.ok, 'GitHub API ' + response.status);
    return response.json();
  };
  const manual = !!event.inputs;
  if (manual) assert(/^\d+$/.test(event.inputs.pr) && /^[a-f0-9]{40}$/.test(event.inputs.sha));
  const commits = manual
    ? [event.inputs.sha]
    : git('rev-list', '--first-parent', '--reverse', event.before + '..' + event.after)
        .split('\n')
        .filter(Boolean);
  const jobs = [];
  for (const sha of commits) {
    const parent = git('rev-parse', sha + '^1');
    if (!git('diff', '--name-only', parent, sha, '--', '.github/npm-release.json')) {
      assert(!manual, 'No release manifest change');
      continue;
    }
    const candidates = manual
      ? [await api('pulls/' + event.inputs.pr)]
      : (await api('commits/' + sha + '/pulls')).filter((p) => p.merge_commit_sha === sha && p.head.ref === branch);
    assert.equal(candidates.length, 1, 'Expected one version PR');
    const pr = manual ? candidates[0] : await api('pulls/' + candidates[0].number);
    verifyPull(pr, repo, sha, parent);
    assert(git('rev-list', '--first-parent', 'origin/main').split('\n').includes(sha), 'Source outside main');
    assert.equal(
      git('rev-parse', sha + '^{tree}'),
      (await api('git/commits/' + pr.head.sha)).tree.sha,
      'Version PR tree changed',
    );
    assert.equal(JSON.parse(git('show', sha + ':.github/npm-release.json')).source, parent);
    jobs.push({ sha, base: parent });
  }
  appendFileSync(GITHUB_OUTPUT, 'jobs=' + JSON.stringify(jobs) + '\n');
}
