import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { planNightly, planStable, releaseNumber } from '../../scripts/ci/release-plan.ts';

const scratchRoots: string[] = [];

afterEach(() => {
  for (const directory of scratchRoots.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const git = (repository: string, args: readonly string[]): string =>
  execFileSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: repository,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  }).trim();

interface Fixture {
  readonly root: string;
  readonly commits: readonly string[];
  readonly offMain: string;
}

const threeMainCommitsAndOneCommitMainNeverReached = (): Fixture => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-release-plan-')));
  scratchRoots.push(root);
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  const commits = ['one', 'two', 'three'].map((name) => {
    writeFileSync(path.join(root, 'tracked.txt'), `${name}\n`);
    git(root, ['add', 'tracked.txt']);
    git(root, ['commit', '--quiet', '-m', name]);
    return git(root, ['rev-parse', 'HEAD']);
  });
  git(root, ['update-ref', 'refs/remotes/origin/main', commits[2]!]);
  git(root, ['checkout', '--quiet', '-b', 'side']);
  writeFileSync(path.join(root, 'tracked.txt'), 'side\n');
  git(root, ['commit', '--quiet', '-am', 'side']);
  const offMain = git(root, ['rev-parse', 'HEAD']);
  return { root, commits, offMain };
};

const mainHistory = (count: number): { readonly root: string; readonly commits: string[] } => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-release-plan-')));
  scratchRoots.push(root);
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  const commits = Array.from({ length: count }, (_, index) => {
    writeFileSync(path.join(root, 'tracked.txt'), `${index + 1}\n`);
    git(root, ['add', 'tracked.txt']);
    git(root, ['commit', '--quiet', '-m', `commit ${index + 1}`]);
    return git(root, ['rev-parse', 'HEAD']);
  });
  git(root, ['update-ref', 'refs/remotes/origin/main', commits.at(-1)!]);
  return { root, commits };
};

describe('release number', () => {
  it('numbers a commit on main by the commits it contains, so each move of main raises it', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();

    expect(commits.map((commit) => releaseNumber({ repositoryRoot: root, commit }))).toEqual([
      '1',
      '2',
      '3',
    ]);
  });

  it('refuses a commit that is not on origin/main or is not a full SHA', () => {
    const { root, commits, offMain } = threeMainCommitsAndOneCommitMainNeverReached();

    expect(() => releaseNumber({ repositoryRoot: root, commit: offMain })).toThrow(
      `release commit ${offMain} is not on origin/main`,
    );
    expect(() => releaseNumber({ repositoryRoot: root, commit: commits[2]!.slice(0, 12) })).toThrow(
      'the release commit must be a full 40-character lowercase commit SHA',
    );
  });
});

describe('nightly plan', () => {
  it('publishes the first nightly of a commit under its release number', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();

    expect(planNightly({ repositoryRoot: root, commit: commits[2]! })).toEqual({
      publish: true,
      commit: commits[2],
      beta: '3',
      tag: 'nightly-0.1.0-beta.3',
      previous: undefined,
      reason: `main moved to ${commits[2]}`,
    });
  });

  it('starts the release notes at the highest-numbered nightly, though beta.10 sorts before beta.9 by name', () => {
    const { root, commits } = mainHistory(11);
    git(root, ['tag', 'nightly-0.1.0-beta.9', commits[8]!]);
    git(root, ['tag', 'nightly-0.1.0-beta.10', commits[9]!]);

    expect(planNightly({ repositoryRoot: root, commit: commits[10]! })).toMatchObject({
      tag: 'nightly-0.1.0-beta.11',
      previous: 'nightly-0.1.0-beta.10',
    });
  });

  it('starts the release notes at the newest nightly prerelease the commit contains, ignoring stable tags and tags off main', () => {
    const { root, commits, offMain } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.1', commits[0]!]);
    git(root, ['tag', 'nightly-0.1.0-beta.2', commits[1]!]);
    git(root, ['tag', 'v0.1.0-beta.2', commits[1]!]);
    git(root, ['tag', 'nightly-0.1.0-beta.4', offMain]);

    expect(planNightly({ repositoryRoot: root, commit: commits[2]! })).toMatchObject({
      publish: true,
      tag: 'nightly-0.1.0-beta.3',
      previous: 'nightly-0.1.0-beta.2',
    });
  });

  it('publishes nothing when a nightly prerelease already marks the commit', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.3', commits[2]!]);

    expect(planNightly({ repositoryRoot: root, commit: commits[2]! })).toMatchObject({
      publish: false,
      tag: 'nightly-0.1.0-beta.3',
    });
  });

  it('publishes again once main moves past the last nightly', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.2', commits[1]!]);

    expect(planNightly({ repositoryRoot: root, commit: commits[2]! })).toMatchObject({
      publish: true,
      tag: 'nightly-0.1.0-beta.3',
    });
  });

  it('fails when the nightly tag for this number already marks another commit', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.3', commits[0]!]);

    expect(() => planNightly({ repositoryRoot: root, commit: commits[2]! })).toThrow(
      `nightly-0.1.0-beta.3 already marks ${commits[0]}, not ${commits[2]}; main's history was rewritten`,
    );
  });
});

describe('stable plan', () => {
  it('promotes a tagged commit that a nightly prerelease of the same number built', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.2', commits[1]!]);
    git(root, ['tag', '-a', '-m', 'stable', 'v0.1.0-beta.2', commits[1]!]);

    expect(planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.2' })).toEqual({
      publish: true,
      commit: commits[1],
      beta: '2',
      tag: 'v0.1.0-beta.2',
      previous: undefined,
      nightly: 'nightly-0.1.0-beta.2',
    });
  });

  it('starts the release notes at the highest-numbered earlier stable release, not at a nightly prerelease', () => {
    const { root, commits } = mainHistory(11);
    for (const [index, commit] of commits.entries()) {
      git(root, ['tag', `nightly-0.1.0-beta.${index + 1}`, commit]);
    }
    git(root, ['tag', 'v0.1.0-beta.9', commits[8]!]);
    git(root, ['tag', 'v0.1.0-beta.10', commits[9]!]);
    git(root, ['tag', 'v0.1.0-beta.11', commits[10]!]);

    expect(planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.11' })).toMatchObject({
      tag: 'v0.1.0-beta.11',
      previous: 'v0.1.0-beta.10',
    });
  });

  it('skips an earlier stable tag that the stable plan would refuse, so its pull requests stay in the next notes', () => {
    const { root, commits } = mainHistory(4);
    git(root, ['tag', 'nightly-0.1.0-beta.1', commits[0]!]);
    git(root, ['tag', 'nightly-0.1.0-beta.4', commits[3]!]);
    git(root, ['tag', 'v0.1.0-beta.1', commits[0]!]);
    git(root, ['tag', 'v0.1.0-beta.2', commits[1]!]);
    git(root, ['tag', 'v0.1.0-beta.9', commits[2]!]);
    git(root, ['tag', 'v0.1.0-beta.4', commits[3]!]);

    expect(planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.4' })).toMatchObject({
      previous: 'v0.1.0-beta.1',
    });
  });

  it('refuses a commit that no nightly prerelease built', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'v0.1.0-beta.2', commits[1]!]);

    expect(() => planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.2' })).toThrow(
      `commit ${commits[1]} has no nightly prerelease nightly-0.1.0-beta.2; a stable release promotes only a commit that passed a nightly build`,
    );
  });

  it('refuses a tag whose number is not the commit release number', () => {
    const { root, commits } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'nightly-0.1.0-beta.2', commits[1]!]);
    git(root, ['tag', 'v0.1.0-beta.7', commits[1]!]);

    expect(() => planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.7' })).toThrow(
      `v0.1.0-beta.7 names commit ${commits[1]}, whose release number is 2; tag it v0.1.0-beta.2`,
    );
  });

  it('refuses a tag on a commit that is not on main', () => {
    const { root, offMain } = threeMainCommitsAndOneCommitMainNeverReached();
    git(root, ['tag', 'v0.1.0-beta.4', offMain]);

    expect(() => planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.4' })).toThrow(
      `release commit ${offMain} is not on origin/main`,
    );
  });

  it('refuses a branch ref', () => {
    const { root } = threeMainCommitsAndOneCommitMainNeverReached();

    expect(() => planStable({ repositoryRoot: root, ref: 'refs/heads/main' })).toThrow(
      'run the stable release from a v0.1.0-beta.<n> tag, not from refs/heads/main',
    );
  });

  it.each(['v1.0.0', 'v0.1.0-beta.02', 'v0.1.0-beta.2-rc', 'nightly-0.1.0-beta.2'])(
    'refuses the tag %s, which is not a stable release tag',
    (tag) => {
      const { root } = threeMainCommitsAndOneCommitMainNeverReached();

      expect(() => planStable({ repositoryRoot: root, ref: `refs/tags/${tag}` })).toThrow(
        `${tag} is not a stable release tag; stable tags read v0.1.0-beta.<n>`,
      );
    },
  );

  it('refuses a tag that this checkout does not hold', () => {
    const { root } = threeMainCommitsAndOneCommitMainNeverReached();

    expect(() => planStable({ repositoryRoot: root, ref: 'refs/tags/v0.1.0-beta.3' })).toThrow(
      'tag v0.1.0-beta.3 names no commit in this checkout',
    );
  });
});
