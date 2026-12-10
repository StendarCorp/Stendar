import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  checkInternalReferences,
  findDeadLinks,
  findInternalReferences,
  trackedPaths,
} from './internal-references.ts';
import { withoutRepositoryEnvironment } from './git-environment.ts';

const CHECKER = fileURLToPath(new URL('./internal-references.ts', import.meta.url));

const privateIssueLink = ['https://github.com/StendarCorp', 'Marketing/issues/12'].join('/');
const publicIssueLink = 'https://github.com/stendarcorp/stendar/issues/12';
const bareIssue = ['#', '12'].join('');

const findings = (file: string, source: string) => findInternalReferences({ file, source });
const scratchEnv = {
  ...withoutRepositoryEnvironment(process.env),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

const deadMessage = (at: string, target: string) =>
  `${at}: "${target}" links to a path that is not in the repository; link to a tracked file or drop the link.`;

function repositoryWith(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'internal-references-'));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root, env: scratchEnv }).status).toBe(0);
  expect(spawnSync('git', ['add', '.'], { cwd: root, env: scratchEnv }).status).toBe(0);
  return root;
}

describe('internal reference check', () => {
  it('fails and names the file and line when a tracked file links to a private issue', () => {
    const root = repositoryWith({
      'docs/clean.md': '# Clean\n',
      'docs/guide.md': `# Guide\n\nSee [the issue](${privateIssueLink}).\n`,
    });
    try {
      const result = spawnSync(process.execPath, [CHECKER, root], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('docs/guide.md:3:');
      expect(result.stderr).not.toContain('docs/clean.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails and names a tracked file missing from the working tree', () => {
    const root = repositoryWith({ 'docs/gone.md': '# Gone\n', 'docs/clean.md': '# Clean\n' });
    try {
      rmSync(join(root, 'docs/gone.md'));
      const result = spawnSync(process.execPath, [CHECKER, root], { encoding: 'utf8' });
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 1,
        stderr:
          'docs/gone.md: this tracked file could not be read (ENOENT), so it was not checked. Restore it, or remove it from the index with git rm.\n',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still checks the readable files when one tracked file cannot be read', () => {
    const repository: Record<string, string> = {
      'docs/guide.md': `# Guide\n\nSee [the issue](${privateIssueLink}).\n`,
    };
    const failures = checkInternalReferences({
      files: ['docs/gone.md', 'docs/guide.md'],
      readSource: (path: string) => {
        if (path in repository) return repository[path];
        throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: 'ENOENT' });
      },
    });
    expect(failures.filter((failure) => failure.startsWith('docs/guide.md:3:'))).toHaveLength(1);
  });

  it('reports each tracked file it cannot read once, with the step that fits the error', () => {
    expect(
      checkInternalReferences({
        files: ['docs/a.md', 'src/a.ts'],
        readSource: (path: string) => {
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
            code: 'EACCES',
          });
        },
      }),
    ).toEqual([
      'docs/a.md: this tracked file could not be read (EACCES), so it was not checked. Make it a readable regular file, then run the check again.',
      'src/a.ts: this tracked file could not be read (EACCES), so it was not checked. Make it a readable regular file, then run the check again.',
    ]);
  });

  it('fails on a tracked path that the working tree holds as a folder', () => {
    const root = repositoryWith({ 'docs/page.md': '# Page\n' });
    try {
      rmSync(join(root, 'docs/page.md'));
      mkdirSync(join(root, 'docs/page.md'));
      const result = spawnSync(process.execPath, [CHECKER, root], { encoding: 'utf8' });
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 1,
        stderr: `docs/page.md: this tracked file could not be read (${join(root, 'docs/page.md')} is not a regular file or a symbolic link), so it was not checked. Make it a readable regular file, then run the check again.\n`,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes a repository whose tracked files hold no internal reference', () => {
    const root = repositoryWith({
      'README.md': `# Project\n\nSee [the issue](${publicIssueLink}).\n`,
    });
    try {
      const result = spawnSync(process.execPath, [CHECKER, root], { encoding: 'utf8' });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags private issue links and bare issue numbers in every tracked file', () => {
    const source = `See ${privateIssueLink} and ${bareIssue}.`;
    for (const file of ['docs/a.md', 'tools/a.md'])
      expect(findings(file, source)).toEqual([
        `${file}:1: "${privateIssueLink.slice('https://'.length, -'/12'.length)}" links to an issue, pull request, or discussion in a private organization repository, which public readers cannot open.`,
        `${file}:1: "${bareIssue}" cites an issue number from the private working repository, which GitHub would link to an unrelated public issue.`,
      ]);
    expect(findings('tools/a.ts', `${publicIssueLink} https://github.com/acme/lib/pull/3`)).toEqual(
      [],
    );
  });

  it('flags a markdown link to a path the repository does not track', () => {
    const tracked = trackedPaths([
      'AGENTS.md',
      'docs/guide/setup.md',
      'docs/guide/100%.md',
      'docs/guide/x(1).md',
      'CONTRIBUTING.md',
    ]);
    const dead = (file: string, source: string) => findDeadLinks({ file, source, tracked });
    const message = deadMessage;

    expect(
      dead(
        'AGENTS.md',
        'Read [setup](./docs/guide/setup.md#start), [guides](docs/guide/), [contributing](<./CONTRIBUTING.md>), [odd](docs/guide/x(1).md) and [pct](docs/guide/100%.md).',
      ),
    ).toEqual([]);
    expect(
      dead(
        'docs/guide/setup.md',
        'See [rules](../../AGENTS.md), [web](https://example.com), [here](#start) and [route](/getting-started/).',
      ),
    ).toEqual([]);
    expect(dead('AGENTS.md', 'Read [the plan](./notes/plan.md#goals).')).toEqual([
      message('AGENTS.md:1', './notes/plan.md#goals'),
    ]);
    expect(dead('AGENTS.md', 'Read [the plan](/notes/plan.md) and [rules](/AGENTS.md).')).toEqual([
      message('AGENTS.md:1', '/notes/plan.md'),
    ]);
    expect(dead('AGENTS.md', 'See [the plan][plan].\n\n[plan]: ./notes/plan.md')).toEqual([
      message('AGENTS.md:3', './notes/plan.md'),
    ]);
    expect(dead('.cursor/rules/a.mdc', '[gone](../../notes/x.md)')).toEqual([
      message('.cursor/rules/a.mdc:1', '../../notes/x.md'),
    ]);
    expect(dead('docs/a.mdx', '[gone](./notes/x.md)')).toEqual([
      message('docs/a.mdx:1', './notes/x.md'),
    ]);
    expect(dead('src/a.ts', '[gone](./notes/plan.md)')).toEqual([]);
  });

  it('ignores links inside code spans and fenced code', () => {
    const tracked = trackedPaths(['AGENTS.md']);
    expect(
      findDeadLinks({
        file: 'AGENTS.md',
        source: 'Write `[x](./notes/a.md)` like this.\n```md\n[x](./notes/b.md)\n```\n',
        tracked,
      }),
    ).toEqual([]);
  });

  it('checks HTML links, including tags that span lines', () => {
    const tracked = trackedPaths(['AGENTS.md', 'docs/logo.png']);
    const dead = (source: string) => findDeadLinks({ file: 'AGENTS.md', source, tracked });

    expect(
      dead(
        '<a href="./notes/a.md">a</a> <img alt="x" src=\'./notes/b.png\'> <img src="docs/logo.png">',
      ),
    ).toEqual([
      deadMessage('AGENTS.md:1', './notes/a.md'),
      deadMessage('AGENTS.md:1', './notes/b.png'),
    ]);
    expect(
      dead(
        '<img\n  alt="x"\n  src="./notes/c.png">\n\n<a title="a>b" href="./notes/d.md">d</a>\n\n<img srcset="docs/logo.png 1x, ./notes/e.png 2x">',
      ),
    ).toEqual([
      deadMessage('AGENTS.md:3', './notes/c.png'),
      deadMessage('AGENTS.md:5', './notes/d.md'),
      deadMessage('AGENTS.md:7', './notes/e.png'),
    ]);
    expect(dead('<a href="//cdn.example.com/x.js">x</a> <a href={target}>y</a>')).toEqual([]);
  });

  it('reads links inside lists, quotes and footnotes the way GitHub renders them', () => {
    const tracked = trackedPaths(['AGENTS.md']);
    const dead = (source: string) => findDeadLinks({ file: 'AGENTS.md', source, tracked });

    expect(dead('- item\n\n  more text\n\n    [a](./notes/a.md)')).toEqual([
      deadMessage('AGENTS.md:5', './notes/a.md'),
    ]);
    expect(dead('1. step\n\n   explain\n\n    [b](./notes/b.md)')).toEqual([
      deadMessage('AGENTS.md:5', './notes/b.md'),
    ]);
    expect(dead('Text.[^1]\n\n[^1]: first\n\n    see [c](./notes/c.md)')).toEqual([
      deadMessage('AGENTS.md:5', './notes/c.md'),
    ]);
    expect(dead('> [d]: ./notes/d.md\n\n- [e]: ./notes/e.md')).toEqual([
      deadMessage('AGENTS.md:1', './notes/d.md'),
      deadMessage('AGENTS.md:3', './notes/e.md'),
    ]);
    expect(dead('[plan]:\n  ./notes/plan.md')).toEqual([
      deadMessage('AGENTS.md:1', './notes/plan.md'),
    ]);
    expect(dead('Text.[^1]\n\n[^1]: Some text')).toEqual([]);
  });

  it('skips only real code: fences, indented blocks and code spans', () => {
    const tracked = trackedPaths(['AGENTS.md']);
    const dead = (source: string) => findDeadLinks({ file: 'AGENTS.md', source, tracked });

    expect(dead('```\n```js\n[x](./notes/a.md)\n```\n')).toEqual([]);
    expect(dead('Text.\n\n    [x](./notes/a.md)\n')).toEqual([]);
    expect(dead('```npm i``` then [y](./notes/y.md)\n\nmore [z](./notes/z.md)')).toEqual([
      deadMessage('AGENTS.md:1', './notes/y.md'),
      deadMessage('AGENTS.md:3', './notes/z.md'),
    ]);
  });

  it('numbers lines after a lone carriage return the same way for every finding', () => {
    const repository: Record<string, string> = {
      'docs/a.md': `one\rtwo\r\n[x](./gone.md) ${bareIssue}\n`,
    };
    expect(
      checkInternalReferences({
        files: Object.keys(repository),
        readSource: (path: string) => repository[path],
      }).map((finding) => finding.split(':', 2).join(':')),
    ).toEqual(['docs/a.md:3', 'docs/a.md:3']);
  });

  it('does not read colours, single digits, or character codes as issue numbers', () => {
    expect(
      findings(
        'docs/a.md',
        'color: #334155; PKCS #8; hypothesis #3; &#39; mermaid #34; [a](#section-12)',
      ),
    ).toEqual([]);
  });
});
