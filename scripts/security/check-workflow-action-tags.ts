import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fieldOf } from '../ci/unknown-fields.ts';

const manifestPath = 'scripts/security/workflow-actions.json';
const shaPattern = /^[a-f0-9]{40}$/;
const actionPattern = /^(?<repo>[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)(?:\/[^/\p{C}\p{Z}]+)*$/u;
const versionPattern = /^v\d[^\p{C}\p{Z}]*$/u;

type Pin = {
  readonly action: string;
  readonly repo: string;
  readonly version: string;
  readonly sha: string;
};
type Target = { readonly type: 'tag' | 'commit'; readonly sha: string };
type GitHub = {
  readonly token: string;
  readonly fetchResponse: typeof fetch;
  readonly signal: AbortSignal;
};
type Lookup =
  | { readonly kind: 'commit'; readonly sha: string }
  | { readonly kind: 'failure'; readonly detail: string; readonly sha?: string };

class CheckFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckFailure';
  }
}
class LookupFailure extends CheckFailure {}

function shaValue(value: unknown): value is string {
  return typeof value === 'string' && shaPattern.test(value);
}

function readPins(cwd: string): Pin[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(cwd, manifestPath), 'utf8'));
  } catch {
    throw new CheckFailure(`Could not read or parse ${manifestPath}.`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new CheckFailure(`${manifestPath} must map workflow actions to version and SHA entries.`);
  }
  const entries: [string, unknown][] = Object.entries(manifest);
  if (entries.length === 0) throw new CheckFailure(`${manifestPath} has no action entries.`);

  return entries.map(([action, entry], index) => {
    const repo = actionPattern.exec(action)?.groups?.repo?.toLowerCase();
    const version = fieldOf(entry, 'version');
    const sha = fieldOf(entry, 'sha');
    if (
      repo === undefined ||
      /\/\.{1,2}$/.test(repo) ||
      typeof version !== 'string' ||
      !versionPattern.test(version) ||
      !shaValue(sha)
    ) {
      throw new CheckFailure(
        `${manifestPath} entry ${index + 1} needs an action name, version tag and full commit SHA.`,
      );
    }
    return { action, repo, version, sha };
  });
}

function touchesWorkflowPins({
  cwd,
  base,
  head,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
}): boolean {
  if (base === '' && head === '') return true;
  if (!shaValue(base) || !shaValue(head))
    throw new CheckFailure('The workflow pin check needs two full commit SHAs for a comparison.');
  try {
    return (
      execFileSync(
        'git',
        [
          'diff',
          '--name-only',
          '--no-renames',
          '-z',
          `${base}...${head}`,
          '--',
          '.github/workflows/',
          manifestPath,
        ],
        {
          cwd,
          encoding: 'utf8',
          env: { PATH: process.env.PATH },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ) !== ''
    );
  } catch {
    throw new CheckFailure('Could not compare changed workflow and manifest paths.');
  }
}

async function readGitObject(
  github: GitHub,
  {
    repo,
    path,
    objectLabel,
  }: { readonly repo: string; readonly path: string; readonly objectLabel: string },
): Promise<unknown> {
  let response: Response;
  try {
    response = await github.fetchResponse(`https://api.github.com/repos/${repo}/git/${path}`, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${github.token}`,
        'x-github-api-version': '2026-03-10',
      },
      redirect: 'error',
      signal: github.signal,
    });
  } catch {
    throw new LookupFailure(
      `GitHub API error reading ${objectLabel}. The request failed or timed out.`,
    );
  }
  if (response.status === 404)
    throw new LookupFailure(`${objectLabel} not found or inaccessible (HTTP 404).`);
  if (response.status !== 200)
    throw new LookupFailure(`GitHub API error reading ${objectLabel} (HTTP ${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new LookupFailure(`GitHub API error reading ${objectLabel}. Expected JSON.`);
  }
}

function tagTarget(response: unknown): Target {
  const object = fieldOf(response, 'object');
  const type = fieldOf(object, 'type');
  const sha = fieldOf(object, 'sha');
  if ((type !== 'tag' && type !== 'commit') || !shaValue(sha)) {
    throw new LookupFailure('GitHub API error. Expected a tag or commit target with a full SHA.');
  }
  return { type, sha };
}

async function resolveCommit(
  github: GitHub,
  { repo, version }: Pick<Pin, 'repo' | 'version'>,
): Promise<Lookup> {
  let commitSha: string | undefined;
  try {
    const ref = await readGitObject(github, {
      repo,
      path: `ref/tags/${encodeURIComponent(version)}`,
      objectLabel: 'version tag',
    });
    if (fieldOf(ref, 'ref') !== `refs/tags/${version}`) {
      throw new LookupFailure(
        'GitHub API error. The response did not name the requested version tag.',
      );
    }
    let target = tagTarget(ref);
    const visited = new Set<string>();
    while (target.type === 'tag') {
      if (visited.has(target.sha)) {
        throw new LookupFailure('GitHub API error. The annotated tag chain contains a cycle.');
      }
      visited.add(target.sha);
      const tag = await readGitObject(github, {
        repo,
        path: `tags/${target.sha}`,
        objectLabel: 'annotated tag',
      });
      if (fieldOf(tag, 'sha') !== target.sha) {
        throw new LookupFailure(
          'GitHub API error. The response did not identify the requested annotated tag.',
        );
      }
      target = tagTarget(tag);
    }
    commitSha = target.sha;
    const commit = await readGitObject(github, {
      repo,
      path: `commits/${commitSha}`,
      objectLabel: 'commit',
    });
    if (fieldOf(commit, 'sha') !== commitSha) {
      throw new LookupFailure(
        'GitHub API error. The response did not identify the requested commit.',
      );
    }
    return { kind: 'commit', sha: commitSha };
  } catch (error) {
    if (!(error instanceof LookupFailure)) throw error;
    return commitSha === undefined
      ? { kind: 'failure', detail: error.message }
      : { kind: 'failure', detail: error.message, sha: commitSha };
  }
}

export async function checkWorkflowActionTags({
  cwd,
  event,
  base = '',
  head = '',
  token,
  fetchResponse = fetch,
}: {
  readonly cwd: string;
  readonly event: string;
  readonly base?: string | undefined;
  readonly head?: string | undefined;
  readonly token?: string | undefined;
  readonly fetchResponse?: typeof fetch;
}): Promise<
  | { readonly kind: 'skipped' }
  | { readonly kind: 'checked'; readonly count: number; readonly failures: readonly string[] }
> {
  if (event !== 'pull_request' && event !== 'merge_group' && event !== 'push')
    return { kind: 'skipped' };
  if (!touchesWorkflowPins({ cwd, base, head })) return { kind: 'skipped' };
  if (!token)
    throw new CheckFailure('The workflow pin check requires the built-in workflow token.');

  const pins = readPins(cwd);
  const github = { token, fetchResponse, signal: AbortSignal.timeout(45_000) };
  const lookups = new Map<string, Lookup>();
  const failures: string[] = [];
  for (const pin of pins) {
    const key = `${pin.repo}@${pin.version}`;
    const lookup = lookups.get(key) ?? (await resolveCommit(github, pin));
    lookups.set(key, lookup);
    if (lookup.kind === 'failure') {
      failures.push(
        `${pin.action} ${pin.version}: ${lookup.detail} Expected ${pin.sha}, upstream ${lookup.sha ?? 'unavailable'}.`,
      );
    } else if (lookup.sha !== pin.sha) {
      failures.push(
        `${pin.action} ${pin.version}: pin mismatch. Expected ${pin.sha}, upstream ${lookup.sha}.`,
      );
    }
  }
  return { kind: 'checked', count: pins.length, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await checkWorkflowActionTags({
      cwd: process.cwd(),
      event: process.env.GITHUB_EVENT_NAME ?? '',
      base: process.env.TURBO_SCM_BASE,
      head: process.env.TURBO_SCM_HEAD,
      token: process.env.WORKFLOW_ACTIONS_TOKEN,
    });
    if (result.kind === 'skipped')
      process.stdout.write('Workflow action tag check skipped for this event or change.\n');
    else if (result.failures.length) {
      process.stderr.write(`${result.failures.join('\n')}\n`);
      process.exitCode = 1;
    } else
      process.stdout.write(
        `Checked ${result.count} workflow action pins against upstream version tags.\n`,
      );
  } catch (error) {
    process.stderr.write(
      error instanceof CheckFailure ? `${error.message}\n` : 'Workflow action tag check failed.\n',
    );
    process.exitCode = 1;
  }
}
