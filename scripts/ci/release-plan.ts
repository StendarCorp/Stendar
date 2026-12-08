import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const mainRef = 'refs/remotes/origin/main';
const stableTagPattern = /^v0\.1\.0-beta\.([1-9][0-9]{0,8})$/;
const nightlyTagPattern = /^nightly-0\.1\.0-beta\.([1-9][0-9]{0,8})$/;

export function releaseVersion(beta: string): string {
  if (!/^[1-9][0-9]{0,8}$/.test(beta)) {
    throw new Error(
      'the beta number must be a positive integer without leading zeros. Pass --beta with the next beta number, such as --beta 3.',
    );
  }
  return `0.1.0-beta.${beta}`;
}

export const nightlyTag = (beta: string): string => `nightly-${releaseVersion(beta)}`;
export const stableTag = (beta: string): string => `v${releaseVersion(beta)}`;

export type ReleaseChannel = 'nightly' | 'stable';

export const releaseChannels: readonly ReleaseChannel[] = ['nightly', 'stable'];

export const releaseTag = (channel: ReleaseChannel, beta: string): string =>
  channel === 'nightly' ? nightlyTag(beta) : stableTag(beta);

export const releaseTopLevel = (beta: string): string => `stendar-${releaseVersion(beta)}`;

export const releaseTarballName = (beta: string): string =>
  `${releaseTopLevel(beta)}-linux-x64.tar.gz`;

const git = (repositoryRoot: string, args: readonly string[]): string =>
  execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' }).trim();

const exitStatus = (cause: unknown): unknown =>
  typeof cause === 'object' && cause !== null && 'status' in cause ? cause.status : undefined;

const onMain = (repositoryRoot: string, commit: string): boolean => {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, mainRef], {
      cwd: repositoryRoot,
      stdio: 'ignore',
    });
    return true;
  } catch (cause) {
    if (exitStatus(cause) === 1) return false;
    throw cause;
  }
};

const tagCommit = (repositoryRoot: string, tag: string): string | undefined => {
  try {
    return git(repositoryRoot, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  } catch (cause) {
    if (exitStatus(cause) === 1) return undefined;
    throw cause;
  }
};

const previousRelease = ({
  repositoryRoot,
  commit,
  pattern,
  released,
}: CommitInput & {
  readonly pattern: RegExp;
  readonly released: (candidate: { readonly tag: string; readonly beta: string }) => boolean;
}): string | undefined =>
  git(repositoryRoot, ['tag', '--merged', commit])
    .split('\n')
    .flatMap((tag) => {
      const beta = pattern.exec(tag)?.[1];
      return beta === undefined ? [] : [{ tag, beta }];
    })
    .sort((left, right) => Number(right.beta) - Number(left.beta))
    .find(released)?.tag;

const promotedNightly = ({
  repositoryRoot,
  tag,
  beta,
}: {
  readonly repositoryRoot: string;
  readonly tag: string;
  readonly beta: string;
}): boolean => {
  const commit = tagCommit(repositoryRoot, tag);
  return (
    commit !== undefined &&
    git(repositoryRoot, ['rev-list', '--count', commit]) === beta &&
    tagCommit(repositoryRoot, nightlyTag(beta)) === commit
  );
};

interface CommitInput {
  readonly repositoryRoot: string;
  readonly commit: string;
}

export interface NightlyPlan {
  readonly publish: boolean;
  readonly commit: string;
  readonly beta: string;
  readonly tag: string;
  readonly previous: string | undefined;
  readonly reason: string;
}

export interface StablePlan {
  readonly publish: true;
  readonly commit: string;
  readonly beta: string;
  readonly tag: string;
  readonly previous: string | undefined;
  readonly nightly: string;
}

export function releaseNumber({ repositoryRoot, commit }: CommitInput): string {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(
      'the release commit must be a full 40-character lowercase commit SHA. Pass the SHA that git rev-parse prints, not a branch, tag or short SHA.',
    );
  }
  if (!onMain(repositoryRoot, commit)) {
    throw new Error(
      `release commit ${commit} is not on origin/main. Release a commit from main, and bring origin/main up to date if it is stale.`,
    );
  }
  return git(repositoryRoot, ['rev-list', '--count', commit]);
}

export function planNightly({ repositoryRoot, commit }: CommitInput): NightlyPlan {
  const beta = releaseNumber({ repositoryRoot, commit });
  const tag = nightlyTag(beta);
  const published = git(repositoryRoot, [
    'tag',
    '--points-at',
    commit,
    '--list',
    'nightly-*',
  ]).split('\n');
  if (published.includes(tag)) {
    return {
      publish: false,
      commit,
      beta,
      tag,
      previous: undefined,
      reason: `${tag} already marks ${commit}`,
    };
  }
  const taken = tagCommit(repositoryRoot, tag);
  if (taken !== undefined) {
    throw new Error(
      `${tag} already marks ${taken}, not ${commit}; main's history was rewritten. Restore main to the history the nightly tags mark before publishing again.`,
    );
  }
  const previous = previousRelease({
    repositoryRoot,
    commit,
    pattern: nightlyTagPattern,
    released: () => true,
  });
  return { publish: true, commit, beta, tag, previous, reason: `main moved to ${commit}` };
}

export function planStable({
  repositoryRoot,
  ref,
}: {
  readonly repositoryRoot: string;
  readonly ref: string;
}): StablePlan {
  if (!ref.startsWith('refs/tags/')) {
    throw new Error(`run the stable release from a v0.1.0-beta.<n> tag, not from ${ref}`);
  }
  const tag = ref.slice('refs/tags/'.length);
  const match = stableTagPattern.exec(tag);
  if (match === null) {
    throw new Error(`${tag} is not a stable release tag; stable tags read v0.1.0-beta.<n>`);
  }
  const commit = tagCommit(repositoryRoot, tag);
  if (commit === undefined)
    throw new Error(
      `tag ${tag} names no commit in this checkout. Push the tag, and check out the full history so the plan sees every tag.`,
    );
  const beta = releaseNumber({ repositoryRoot, commit });
  if (beta !== match[1]) {
    throw new Error(
      `${tag} names commit ${commit}, whose release number is ${beta}; tag it ${stableTag(beta)}`,
    );
  }
  const nightly = nightlyTag(beta);
  if (tagCommit(repositoryRoot, nightly) !== commit) {
    throw new Error(
      `commit ${commit} has no nightly prerelease ${nightly}; a stable release promotes only a commit that passed a nightly build`,
    );
  }
  const previous = previousRelease({
    repositoryRoot,
    commit,
    pattern: stableTagPattern,
    released: (candidate) =>
      candidate.tag !== tag && promotedNightly({ repositoryRoot, ...candidate }),
  });
  return { publish: true, commit, beta, tag, previous, nightly };
}

const writeOutputs = (plan: NightlyPlan | StablePlan): void => {
  const lines = Object.entries(plan)
    .filter(([key]) => key !== 'reason')
    .map(([key, value]) => `${key}=${value === undefined ? '' : String(value)}\n`)
    .join('');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  process.stdout.write(lines);
  if ('reason' in plan && plan.reason) process.stdout.write(`${plan.reason}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { commit: { type: 'string' }, ref: { type: 'string' } },
    strict: true,
  });
  const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
  const [channel] = positionals;
  if (channel === 'nightly' && values.commit !== undefined && positionals.length === 1) {
    writeOutputs(planNightly({ repositoryRoot, commit: values.commit }));
  } else if (channel === 'stable' && values.ref !== undefined && positionals.length === 1) {
    writeOutputs(planStable({ repositoryRoot, ref: values.ref }));
  } else {
    throw new TypeError(
      'usage: release-plan.ts nightly --commit <sha> | release-plan.ts stable --ref refs/tags/<tag>',
    );
  }
}
