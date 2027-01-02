import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WebRequest } from '../../control/src/resources/web-request.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';
import { checkWorkflowActionTags } from './check-workflow-action-tags.ts';

const action = 'example/sample/restore';
const version = 'v1.2.3';
const commitSha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const tagSha = 'c'.repeat(40);
const manifestPath = 'scripts/security/workflow-actions.json';
const gitApi = 'https://api.github.com/repos/example/sample/git';
const refUrl = `${gitApi}/ref/tags/v1.2.3`;
const tagUrl = `${gitApi}/tags/${tagSha}`;
const commitUrl = `${gitApi}/commits/${commitSha}`;
const token = 'fixture';

function versionRef(object: unknown) {
  return { ref: 'refs/tags/v1.2.3', object };
}

function upstream(replies: Readonly<Record<string, () => Response>>) {
  const requests: string[] = [];
  const fetchResponse: WebRequest = async (input, { headers, redirects }) => {
    const { href } = new URL(input);
    expect(redirects ?? 0).toBe(0);
    expect(headers?.authorization).toBe(`Bearer ${token}`);
    requests.push(href);
    const reply = replies[href];
    if (!reply) throw new Error('Unexpected URL');
    return reply();
  };
  return { requests, fetchResponse };
}

function lightweightTag() {
  return Response.json(versionRef({ type: 'commit', sha: commitSha }));
}

function confirmedCommit() {
  return Response.json({ sha: commitSha });
}

describe('workflow action tag check', () => {
  let cwd: string;

  function write(path: string, content: string) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }

  function writeManifest(manifest: unknown) {
    write(manifestPath, JSON.stringify(manifest));
  }

  function changed(path: string) {
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: isolatedChildEnvironment(),
      }).trim();
    const commit = (...parents: string[]) =>
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit-tree',
        git('write-tree'),
        ...parents,
        '-m',
        'fixture',
      );
    git('init', '--quiet');
    git('add', manifestPath);
    const base = commit();
    if (path === manifestPath) writeManifest({ [action]: { version, sha: otherSha } });
    else write(path, 'changed\n');
    git('add', path);
    return { base, head: commit('-p', base) };
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'workflow-action-tags-'));
    writeManifest({ [action]: { version, sha: commitSha } });
  });

  afterEach(() => rmSync(cwd, { force: true, recursive: true }));

  it('accepts a matching pin on a main push with no commit range', async () => {
    const { fetchResponse, requests } = upstream({
      [refUrl]: lightweightTag,
      [commitUrl]: confirmedCommit,
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({ kind: 'checked', count: 1, failures: [] });
    expect(requests).toEqual([refUrl, commitUrl]);
  });

  it('rejects a mismatched pin and reports the action, version and both SHA values', async () => {
    const { fetchResponse } = upstream({ [refUrl]: lightweightTag, [commitUrl]: confirmedCommit });
    writeManifest({ [action]: { version, sha: otherSha } });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({
      kind: 'checked',
      count: 1,
      failures: [
        `${action} ${version}: pin mismatch. Expected ${otherSha}, upstream ${commitSha}.`,
      ],
    });
  });

  it('follows an annotated tag to its commit in the same repository', async () => {
    const tags = Array.from({ length: 9 }, (_, index) => (index + 1).toString(16).repeat(40));
    const replies = Object.fromEntries(
      tags.map((sha, index) => [
        `${gitApi}/tags/${sha}`,
        () => {
          const nextTag = tags[index + 1];
          return Response.json({
            sha,
            object:
              nextTag === undefined
                ? { type: 'commit', sha: commitSha }
                : { type: 'tag', sha: nextTag },
          });
        },
      ]),
    );
    const { fetchResponse, requests } = upstream({
      [refUrl]: () =>
        Response.json(versionRef({ type: 'tag', sha: tags[0], url: 'https://unused.invalid/' })),
      ...replies,
      [commitUrl]: confirmedCommit,
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({ kind: 'checked', count: 1, failures: [] });
    expect(requests).toEqual([refUrl, ...tags.map((sha) => `${gitApi}/tags/${sha}`), commitUrl]);
  });

  it('reuses a repository and version lookup but checks both manifest entries', async () => {
    const { fetchResponse, requests } = upstream({
      [refUrl]: lightweightTag,
      [commitUrl]: confirmedCommit,
    });
    writeManifest({
      [action]: { version, sha: commitSha },
      'Example/Sample/save+backup': { version, sha: otherSha },
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({
      kind: 'checked',
      count: 2,
      failures: [matching.stringContaining('Example/Sample/save+backup')],
    });
    expect(requests).toEqual([refUrl, commitUrl]);
  });

  it('keeps lookups separate for different versions or repositories', async () => {
    const secondRepo = 'https://api.github.com/repos/example/another/git';
    const checkedRef = (ref: string, sha: string) =>
      Response.json({ ref: `refs/tags/${ref}`, object: { type: 'commit', sha } });
    const { fetchResponse, requests } = upstream({
      [refUrl]: lightweightTag,
      [commitUrl]: confirmedCommit,
      [`${gitApi}/ref/tags/v2`]: () => checkedRef('v2', otherSha),
      [`${gitApi}/commits/${otherSha}`]: () => Response.json({ sha: otherSha }),
      [`${secondRepo}/ref/tags/v1.2.3`]: () => checkedRef(version, otherSha),
      [`${secondRepo}/commits/${otherSha}`]: () => Response.json({ sha: otherSha }),
    });
    writeManifest({
      [action]: { version, sha: commitSha },
      'example/sample/save': { version: 'v2', sha: otherSha },
      'example/another': { version, sha: otherSha },
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({ kind: 'checked', count: 3, failures: [] });
    expect(requests).toHaveLength(6);
  });

  it.each([
    [
      'missing version tag',
      () => new Response(null, { status: 404 }),
      confirmedCommit,
      'version tag not found',
    ],
    [
      'missing commit',
      lightweightTag,
      () => new Response(null, { status: 404 }),
      'commit not found',
    ],
    [
      'rate limit',
      () => new Response(null, { status: 429 }),
      confirmedCommit,
      'GitHub API error reading version tag (HTTP 429)',
    ],
    [
      'unreadable JSON',
      () => new Response('no JSON'),
      confirmedCommit,
      'GitHub API error reading version tag. Expected JSON',
    ],
    [
      'non-exact reference',
      () =>
        Response.json({
          ref: 'refs/tags/v1.2.3-extra',
          object: { type: 'commit', sha: commitSha },
        }),
      confirmedCommit,
      'The response did not name the requested version tag',
    ],
    [
      'unexpected commit',
      lightweightTag,
      () => Response.json({ sha: otherSha }),
      'The response did not identify the requested commit',
    ],
    [
      'malformed tag target',
      () => Response.json(versionRef({ type: 'commit', sha: 'short' })),
      confirmedCommit,
      'Expected a tag or commit target with a full SHA',
    ],
  ])('fails closed for a %s', async (_case, refReply, commitReply, diagnostic) => {
    const { fetchResponse } = upstream({ [refUrl]: refReply, [commitUrl]: commitReply });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({
      kind: 'checked',
      count: 1,
      failures: [matching.stringContaining(diagnostic)],
    });
  });

  it.each([
    ['an unexpected annotated tag', otherSha, 'did not identify the requested annotated tag'],
    ['a cycle in annotated tags', tagSha, 'The annotated tag chain contains a cycle'],
  ])('fails closed for %s', async (_case, replySha, diagnostic) => {
    const { fetchResponse, requests } = upstream({
      [refUrl]: () => Response.json(versionRef({ type: 'tag', sha: tagSha })),
      [tagUrl]: () => Response.json({ sha: replySha, object: { type: 'tag', sha: tagSha } }),
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({
      kind: 'checked',
      count: 1,
      failures: [matching.stringContaining(diagnostic)],
    });
    expect(requests).toEqual([refUrl, tagUrl]);
  });

  it('reports a transport error without exposing the transport message', async () => {
    const { fetchResponse, requests } = upstream({
      [refUrl]: () => {
        throw new Error(`Unexpected transport details: Bearer ${token}`);
      },
    });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).resolves.toEqual({
      kind: 'checked',
      count: 1,
      failures: [
        `${action} ${version}: GitHub API error reading version tag. The request failed or timed out. Expected ${commitSha}, upstream unavailable.`,
      ],
    });
    expect(requests).toEqual([refUrl]);
  });

  it('rejects a manifest action that cannot name a GitHub repository', async () => {
    const { fetchResponse, requests } = upstream({});
    writeManifest({ 'example/..': { version, sha: commitSha } });

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).rejects.toThrow('entry 1 needs an action name, version tag and full commit SHA');
    expect(requests).toEqual([]);
  });

  it('rejects an unreadable manifest before looking up a tag', async () => {
    const { fetchResponse, requests } = upstream({});
    write(manifestPath, '{');

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).rejects.toThrow(`Could not read or parse ${manifestPath}`);
    expect(requests).toEqual([]);
  });

  it.each([
    ['a non-map manifest', null, 'must map workflow actions to version and SHA entries'],
    ['an empty manifest', {}, 'has no action entries'],
  ])('rejects %s before looking up a tag', async (_case, manifest, diagnostic) => {
    const { fetchResponse, requests } = upstream({});
    writeManifest(manifest);

    await expect(
      checkWorkflowActionTags({ cwd, event: 'push', token, fetchResponse }),
    ).rejects.toThrow(diagnostic);
    expect(requests).toEqual([]);
  });

  it('rejects an eligible event without the built-in token', async () => {
    const { fetchResponse, requests } = upstream({});

    await expect(checkWorkflowActionTags({ cwd, event: 'push', fetchResponse })).rejects.toThrow(
      'The workflow pin check requires the built-in workflow token',
    );
    expect(requests).toEqual([]);
  });

  it.each([
    ['pull_request', manifestPath],
    ['merge_group', '.github/workflows/with space.yml'],
  ])('checks a %s when %s changes', async (event, path) => {
    const { fetchResponse, requests } = upstream({
      [refUrl]: lightweightTag,
      [commitUrl]: confirmedCommit,
    });

    await expect(
      checkWorkflowActionTags({ cwd, event, ...changed(path), token, fetchResponse }),
    ).resolves.toMatchObject({ kind: 'checked', count: 1 });
    expect(requests).toEqual([refUrl, commitUrl]);
  });

  it('skips a merge group that changes an unrelated path', async () => {
    const { fetchResponse, requests } = upstream({});

    await expect(
      checkWorkflowActionTags({
        cwd,
        event: 'merge_group',
        ...changed('README.md'),
        token,
        fetchResponse,
      }),
    ).resolves.toEqual({ kind: 'skipped' });
    expect(requests).toEqual([]);
  });

  it('fails a pull request when Git cannot compare its commits', async () => {
    const { fetchResponse, requests } = upstream({});
    const { base } = changed('README.md');

    await expect(
      checkWorkflowActionTags({
        cwd,
        event: 'pull_request',
        base,
        head: '0'.repeat(40),
        token,
        fetchResponse,
      }),
    ).rejects.toThrow('Could not compare changed workflow and manifest paths');
    expect(requests).toEqual([]);
  });

  it('rejects a merge group with only one comparison commit', async () => {
    const { fetchResponse, requests } = upstream({});
    await expect(
      checkWorkflowActionTags({ cwd, event: 'merge_group', base: commitSha, token, fetchResponse }),
    ).rejects.toThrow('The workflow pin check needs two full commit SHAs for a comparison');
    expect(requests).toEqual([]);
  });

  it.each(['schedule', 'workflow_dispatch'])('never looks up tags on %s', async (event) => {
    const { fetchResponse, requests } = upstream({});

    await expect(checkWorkflowActionTags({ cwd, event, token, fetchResponse })).resolves.toEqual({
      kind: 'skipped',
    });
    expect(requests).toEqual([]);
  });
});
