import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkInternalReferences,
  findDeadLinks,
  findInternalReferences,
  findPatchDeadLinks,
  trackedPaths,
} from './internal-references.ts';
import { withoutRepositoryEnvironment } from './git-environment.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const CHECKER = fileURLToPath(new URL('./internal-references.ts', import.meta.url));

const privateIssueLink = ['https://github.com/StendarCorp', 'Marketing/issues/12'].join('/');
const publicIssueLink = 'https://github.com/stendarcorp/stendar/issues/12';
const bareIssue = ['#', '12'].join('');

const findings = (file: string, source: string) => findInternalReferences({ file, source });
const skill = '.agents/skills/a/SKILL.md';
const lines = (text: string[]) => `${text.join('\n')}\n`;
const added = (line: number, patch = 'a.patch') =>
  `${skill}:${line}, added by .agents/patches/${patch}`;
const scratchEnv = {
  ...withoutRepositoryEnvironment(process.env),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function makePatch(before: Record<string, string>, after: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-make-patch-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8', env: scratchEnv });
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), text);
    }
  };
  try {
    git('init', '--quiet');
    write(before);
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', 'before');
    for (const path of Object.keys(before)) rmSync(join(directory, path));
    write(after);
    git('add', '--all');
    return git('diff', '--cached', '-M');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function check(patches: Record<string, string>, repository: Record<string, string>) {
  return findPatchDeadLinks({
    patches: Object.entries(patches).map(([name, source]) => ({
      file: `.agents/patches/${name}`,
      source,
    })),
    files: Object.keys(repository),
    readSource: (path: string) => repository[path],
  });
}
const deadMessage = (at: string, target: string) =>
  `${at}: "${target}" links to a path that is not in the repository; link to a tracked file or drop the link.`;

function repositoryWith(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), 'internal-references-'));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root, env: scratchEnv }).status).toBe(0);
  expect(spawnSync('git', ['add', '.'], { cwd: root, env: scratchEnv }).status).toBe(0);
  return root;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('internal reference check', () => {
  function issues(files: Record<string, string>) {
    return checkInternalReferences({
      files: Object.keys(files),
      readSource: (file) => files[file],
    });
  }

  it('resolves links in procedures, including duplicate headings', () => {
    expect(
      issues({
        'AGENTS.md': '[Submit](CONTRIBUTING.md#propose-a-change)\n',
        'CONTRIBUTING.md': '# Propose a change\n',
        'SECURITY.md': '## Secrets & tokens\n## Secrets & tokens\n',
        'docs/guide.md': '[Safety](../SECURITY.md#retired)\n',
        '.claude/agents/inspect.md':
          'Read [“Secrets & tokens”](../../SECURITY.md#secrets--tokens-1) in SECURITY.md.\n',
        '.agents/skills/sample/playbooks/start.md': '[Ship](shipping.md#maintainer-delivery)\n',
        '.agents/skills/sample/playbooks/shipping.md': '## Shipping\n',
      }),
    ).toEqual([
      'docs/guide.md:1: missing Markdown section in ../SECURITY.md#retired',
      '.agents/skills/sample/playbooks/start.md:1: missing Markdown section in shipping.md#maintainer-delivery',
    ]);
  });

  it.each(['"Retired"', '“Retired”', "'Retired'", '‘Retired’'])(
    'requires a checked link for the quoted section %s',
    (section) => {
      expect(
        issues({
          'AGENTS.md': [
            'Read `SECURITY.md` under ' + section + '.',
            'Read the ' + section + ' section in root CONTRIBUTING.md.',
          ].join('\n\n'),
        }),
      ).toEqual([
        'AGENTS.md:1: use a Markdown link for the quoted policy section',
        'AGENTS.md:3: use a Markdown link for the quoted policy section',
      ]);
    },
  );

  it('checks static section references in script messages and ignores comments and test fixtures', () => {
    const broken = 'Follow `AGENTS.md` "Old policy"';
    expect(
      issues({
        'SECURITY.md': '## Secure coding',
        'AGENTS.md': '# Stendar',
        'docs/guide.md': '# Start',
        'scripts/ci/rules.ts': [
          '// AGENTS.md#comment',
          "const valid = 'See SECURITY.md#secure-coding and ../../docs/guide.md#start.';",
          "const broken = 'See SECURITY.md#old.';",
          'throw new Error(`Invalid: ${path}. ' + broken.replaceAll('`', '\\`') + '.`);',
          "const external = 'See https://example.org/AGENTS.md#remote';",
        ].join('\n'),
        'scripts/ci/rules.test.ts': 'const fixture = ' + JSON.stringify(broken),
        'scripts/ci/fixtures/rules.ts': 'const fixture = ' + JSON.stringify(broken),
      }),
    ).toEqual([
      'scripts/ci/rules.ts:3: missing Markdown section in SECURITY.md#old',
      'scripts/ci/rules.ts:4: use a Markdown link for the quoted policy section',
    ]);
  });

  it.each(["'Old policy'", '‘Old policy’', '"Old policy"', '“Old policy”'])(
    'checks %s in diagnostics shipped by a workspace package',
    (section) => {
      expect(
        issues({
          'AGENTS.md': '# Stendar',
          'tooling/example/src/diagnostic.mjs':
            'throw Error(' + JSON.stringify('AGENTS.md ' + section) + ')',
          'tooling/example/tests/fixture.mjs':
            'throw Error(' + JSON.stringify('AGENTS.md ' + section) + ')',
        }),
      ).toEqual([
        'tooling/example/src/diagnostic.mjs:1: use a Markdown link for the quoted policy section',
      ]);
    },
  );

  it('validates complete script anchors and reports their source line', () => {
    expect(
      issues({
        'docs/guide.md': '## Résumé\n\n<a id="section.one"></a>\n',
        'scripts/report.ts': [
          'const usage = `See docs/guide.md#résumé and docs/guide.md#section.one.',
          'See docs/guide.md#résumé-obsolete.`;',
          'const dynamic = `docs/guide.md#prefix-${mode}`;',
          'const suffix = `${base}/docs/other.md#provider-owned`;',
        ].join('\n'),
      }),
    ).toEqual(['scripts/report.ts:2: missing Markdown section in docs/guide.md#résumé-obsolete']);
  });

  it('resolves explicit HTML ids and named anchors in linked Markdown', () => {
    const files: Record<string, string> = {
      'README.md': [
        '<a name="install-the-alpha"></a>',
        '<p id="setup&amp;review">Set up</p>',
        '<p name="other-name">Text</p>',
        '<!-- <a id="in-comment"></a> -->',
        '',
        '```html',
        '<a name="in-example"></a>',
        '```',
      ].join('\n'),
      'docs/guide.md': [
        '[Install](../README.md#install-the-alpha)',
        '[Review](../README.md#setup%26review)',
        '[Not a named anchor](../README.md#other-name)',
        '[Comment](../README.md#in-comment)',
        '[Example](../README.md#in-example)',
      ].join('\n'),
    };
    expect(
      checkInternalReferences({ files: Object.keys(files), readSource: (file) => files[file] }),
    ).toEqual([
      'docs/guide.md:3: missing Markdown section in ../README.md#other-name',
      'docs/guide.md:4: missing Markdown section in ../README.md#in-comment',
      'docs/guide.md:5: missing Markdown section in ../README.md#in-example',
    ]);
  });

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

  it('refuses a tracked file saved as UTF-16 instead of skipping the references in it', () => {
    const root = repositoryWith({
      'docs/guide.md': Buffer.from(`\ufeffSee ${privateIssueLink}\n`, 'utf16le'),
    });
    try {
      const result = spawnSync(process.execPath, [CHECKER, root], {
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 1,
        stderr:
          'docs/guide.md: this tracked file is not UTF-8 text, so it was not checked. Fix: save the file as UTF-8 text with no NUL characters, or commit an image as a PNG that holds only picture chunks.\n',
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
        files: ['docs/a.md', '.agents/patches/a.patch'],
        readSource: (path: string) => {
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
            code: 'EACCES',
          });
        },
      }),
    ).toEqual([
      'docs/a.md: this tracked file could not be read (EACCES), so it was not checked. Make it a readable regular file, then run the check again.',
      '.agents/patches/a.patch: this tracked file could not be read (EACCES), so it was not checked. Make it a readable regular file, then run the check again.',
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

  it('reports only the read failure when a file that a vendored patch changes cannot be read', () => {
    const vendored = '.agents/skills/arena/SKILL.md';
    const after = { [vendored]: lines(['two']) };
    const repository: Record<string, string> = {
      '.agents/patches/a.patch': makePatch({ [vendored]: lines(['one']) }, after),
    };
    expect(
      checkInternalReferences({
        files: [vendored, '.agents/patches/a.patch'],
        readSource: (path: string) => {
          if (path in repository) return repository[path];
          throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
            code: 'EACCES',
          });
        },
      }),
    ).toEqual([
      `${vendored}: this tracked file could not be read (EACCES), so it was not checked. Make it a readable regular file, then run the check again.`,
    ]);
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
      '.agents/docs/issue-tracker.md',
    ]);
    const dead = (file: string, source: string) => findDeadLinks({ file, source, tracked });
    const message = deadMessage;

    expect(
      dead(
        'AGENTS.md',
        'Read [setup](./docs/guide/setup.md#start), [guides](docs/guide/), [filters](<./.agents/docs/issue-tracker.md>), [odd](docs/guide/x(1).md) and [pct](docs/guide/100%.md).',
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

  it('reports the dead links a vendored-skill patch adds, at their lines in the patched file', () => {
    const tracker = '.agents/docs/issue-tracker.md';
    const patched = [
      '[filters](../../docs/issue-tracker.md) and [gone](../../../notes/gone.md)',
      '',
      '- context [kept](../../../notes/context.md)',
      '',
      '    - deeper [x](../../../notes/x.md)',
      '',
      '[ref]:',
      '  ../../../notes/ref.md',
    ];
    const before = {
      [skill]: lines(['Old text.', '', '- context [kept](../../../notes/context.md)']),
    };
    const after = { [skill]: lines(patched) };

    expect(check({ 'a.patch': makePatch(before, after) }, { ...after, [tracker]: '' })).toEqual([
      deadMessage(added(1), '../../../notes/gone.md'),
      deadMessage(added(5), '../../../notes/x.md'),
      deadMessage(added(7), '../../../notes/ref.md'),
    ]);
  });

  it('reads added lines in the context of the whole file, wherever git apply placed them', () => {
    const fenced = makePatch(
      { [skill]: lines(['```', '```', '', '[ref]:', '  ./notes/old.md']) },
      { [skill]: lines(['```', '[a](./notes/a.md)', '```', '', '[ref]:', '  ./notes/ref.md']) },
    );
    expect(
      check(
        { 'a.patch': fenced },
        { [skill]: lines(['```', '[a](./notes/a.md)', '```', '', '[ref]:', '  ./notes/ref.md']) },
      ),
    ).toEqual([deadMessage(added(6), './notes/ref.md')]);

    const offset = makePatch(
      { [skill]: lines(['one', 'two', 'three', 'kept', 'tail']) },
      { [skill]: lines(['one', 'two', 'three', 'kept', '[a](./notes/a.md)', 'tail']) },
    );
    expect(
      check(
        { 'a.patch': offset },
        {
          [skill]: lines([
            'new upstream',
            'lines',
            'one',
            'two',
            'three',
            'kept',
            '[a](./notes/a.md)',
            'tail',
          ]),
        },
      ),
    ).toEqual([deadMessage(added(7), './notes/a.md')]);
  });

  it('reads patches that create, delete or rename a vendored file', () => {
    const other = '.agents/skills/a/OTHER.md';
    const body = ['one', 'two', 'three', '[up](./notes/up.md)'];

    expect(
      check(
        { 'a.patch': makePatch({}, { [skill]: lines(['[a](./notes/a.md)']) }) },
        {
          [skill]: lines(['[a](./notes/a.md)']),
        },
      ),
    ).toEqual([deadMessage(added(1), './notes/a.md')]);
    expect(check({ 'a.patch': makePatch({ [other]: lines(body) }, {}) }, {})).toEqual([]);
    expect(
      check(
        { 'a.patch': makePatch({ [other]: lines(body) }, { [skill]: lines(body) }) },
        {
          [skill]: lines(body),
        },
      ),
    ).toEqual([]);
    const edited = [...body, '[new](./notes/new.md)'];
    expect(
      check(
        { 'a.patch': makePatch({ [other]: lines(body) }, { [skill]: lines(edited) }) },
        {
          [skill]: lines(edited),
        },
      ),
    ).toEqual([deadMessage(added(5), './notes/new.md')]);
  });

  it('reports an added copy of a dead link at the added line, not at the upstream one', () => {
    const before = ['intro', 'text', '[x](./notes/missing.md)'];
    const after = ['[x](./notes/missing.md)', ...before];

    expect(
      check(
        { 'a.patch': makePatch({ [skill]: lines(before) }, { [skill]: lines(after) }) },
        {
          [skill]: lines(after),
        },
      ),
    ).toEqual([deadMessage(added(1), './notes/missing.md')]);
  });

  it('undoes patches in reverse order, so two patches can change one file', () => {
    const upstream = ['one', 'two', 'three', 'four'];
    const first = ['one', '[a](./notes/a.md)', 'three', 'four'];
    const second = ['one', '[a](./notes/a.md)', '[b](./notes/b.md)', 'four'];

    expect(
      check(
        {
          'a.patch': makePatch({ [skill]: lines(upstream) }, { [skill]: lines(first) }),
          'b.patch': makePatch({ [skill]: lines(first) }, { [skill]: lines(second) }),
        },
        { [skill]: lines(second) },
      ),
    ).toEqual([
      deadMessage(added(2, 'a.patch'), './notes/a.md'),
      deadMessage(added(3, 'b.patch'), './notes/b.md'),
    ]);
  });

  it('refuses a patch that does not undo against the tracked files, with git reason', () => {
    const patch = makePatch({ [skill]: lines(['one']) }, { [skill]: lines(['two']) });

    expect(check({ 'a.patch': patch }, { [skill]: lines(['other']) })).toEqual([
      matching.stringMatching(
        /^\.agents\/patches\/a\.patch: does not apply in reverse to the tracked files under \.agents\/ \(error: .+\); rewrite the patch against them\.$/u,
      ),
    ]);
    expect(check({ 'a.patch': 'not a patch\n' }, { [skill]: lines(['one']) })).toEqual([
      matching.stringMatching(/^\.agents\/patches\/a\.patch: does not apply in reverse/u),
    ]);
  });

  it('reports a link that a patch breaks without touching its line', () => {
    const moved = '.agents/skills/a/deep/X.md';
    const target = '.agents/skills/a/T.md';
    expect(
      check(
        {
          'a.patch': makePatch(
            { '.agents/skills/a/X.md': lines(['[t](./T.md)']), [target]: '' },
            { [moved]: lines(['[t](./T.md)']), [target]: '' },
          ),
        },
        { [moved]: lines(['[t](./T.md)']), [target]: '' },
      ),
    ).toEqual([deadMessage(`${moved}:1, broken by .agents/patches/a.patch`, './T.md')]);
    expect(
      check(
        {
          'a.patch': makePatch(
            { [skill]: lines(['[t](./T.md)']), [target]: '' },
            { [skill]: lines(['[t](./T.md)']) },
          ),
        },
        { [skill]: lines(['[t](./T.md)']) },
      ),
    ).toEqual([deadMessage(`${skill}:1, broken by .agents/patches/a.patch`, './T.md')]);
    const fenced = ['intro', '```', '[a](./notes/a.md)', '```'];
    const opened = ['intro', '', '[a](./notes/a.md)', '```'];
    expect(
      check(
        { 'a.patch': makePatch({ [skill]: lines(fenced) }, { [skill]: lines(opened) }) },
        { [skill]: lines(opened) },
      ),
    ).toEqual([deadMessage(`${skill}:3, broken by .agents/patches/a.patch`, './notes/a.md')]);
  });

  it('names the later patch that breaks a link an earlier patch left working', () => {
    const target = '.agents/skills/a/T.md';
    const link = ['one', 'two', 'three', '[t](./T.md)'];
    const after = { [skill]: lines(link) };
    expect(
      check(
        {
          'a.patch': makePatch(
            { [skill]: lines(link), [target]: 'x\n' },
            { [skill]: lines(link), [target]: 'y\n' },
          ),
          'b.patch': makePatch({ [skill]: lines(link), [target]: 'y\n' }, after),
        },
        after,
      ),
    ).toEqual([deadMessage(`${skill}:4, broken by .agents/patches/b.patch`, './T.md')]);
  });

  it('names the patch whose change made the link dead, following the file through renames', () => {
    const target = '.agents/skills/a/T.md';
    const other = '.agents/skills/a/OTHER.md';
    const renamed = '.agents/skills/a/Y.md';
    const body = lines(['one', 'two', 'three', '[t](./T.md)']);
    const broken = (file: string, line: number, patch: string) =>
      deadMessage(`${file}:${line}, broken by .agents/patches/${patch}`, './T.md');

    expect(
      check(
        {
          'a.patch': makePatch({ [skill]: body, [target]: 'x\n' }, { [skill]: body }),
          'b.patch': makePatch({ [other]: 'one\n' }, { [other]: 'two\n' }),
        },
        { [skill]: body, [other]: 'two\n' },
      ),
    ).toEqual([broken(skill, 4, 'a.patch')]);
    expect(
      check(
        {
          'a.patch': makePatch({ [skill]: body, [target]: 'x\n' }, { [skill]: body }),
          'b.patch': makePatch({ [skill]: body }, { [renamed]: body }),
        },
        { [renamed]: body },
      ),
    ).toEqual([broken(renamed, 4, 'a.patch')]);
    expect(
      check(
        {
          'a.patch': makePatch({ [skill]: lines(['one']) }, { [skill]: body, [target]: 'x\n' }),
          'b.patch': makePatch({ [skill]: body, [target]: 'x\n' }, { [skill]: body }),
        },
        { [skill]: body },
      ),
    ).toEqual([broken(skill, 4, 'b.patch')]);
  });

  it('compares a link with its own upstream line, not with a copy elsewhere in the file', () => {
    const fenced = ['[a](./notes/a.md)', '', 'text', '```', '[a](./notes/a.md)', '```'];
    const opened = ['[a](./notes/a.md)', '', 'text', '', '[a](./notes/a.md)', ''];
    expect(
      check(
        { 'a.patch': makePatch({ [skill]: lines(fenced) }, { [skill]: lines(opened) }) },
        { [skill]: lines(opened) },
      ),
    ).toEqual([deadMessage(`${skill}:5, broken by .agents/patches/a.patch`, './notes/a.md')]);

    const other = '.agents/skills/a/OTHER.md';
    const plain = ['[a](./notes/a.md)', '', 'text', '', '```', '[a](./notes/a.md)', '```'];
    const unfenced = ['[a](./notes/a.md)', '', 'text', '', '', '[a](./notes/a.md)', ''];
    expect(
      check(
        {
          'a.patch': makePatch({ [other]: 'one\n' }, { [other]: 'two\n' }),
          'b.patch': makePatch({ [skill]: lines(plain) }, { [skill]: lines(unfenced) }),
        },
        { [skill]: lines(unfenced), [other]: 'two\n' },
      ),
    ).toEqual([deadMessage(`${skill}:6, broken by .agents/patches/b.patch`, './notes/a.md')]);

    const carriage = 'one\rtwo\n[gone](./notes/gone.md)\n';
    expect(
      check(
        {
          'a.patch': makePatch({ [skill]: 'one\rtwo\nthree\n' }, { [skill]: carriage }),
        },
        { [skill]: carriage },
      ),
    ).toEqual([deadMessage(added(2), './notes/gone.md')]);

    const html = '<div>\r<a href="./notes/h.md">\n</div>\n';
    const addedHtml = '<div>\r<a href="./notes/h.md">\n<a href="./notes/h.md">\n</div>\n';
    expect(
      check(
        { 'a.patch': makePatch({ [skill]: html }, { [skill]: addedHtml }) },
        { [skill]: addedHtml },
      ),
    ).toEqual([deadMessage(added(2), './notes/h.md')]);

    const before = '.agents/skills/a/\u00e9.md';
    const after = '.agents/skills/a/deep/\u00e9.md';
    const text = lines(['one', 'two', '[gone](./notes/gone.md)']);
    expect(
      check({ 'a.patch': makePatch({ [before]: text }, { [after]: text }) }, { [after]: text }),
    ).toEqual([]);
  });

  it('keeps every git command inside its scratch repository', () => {
    const sentinel = mkdtempSync(join(tmpdir(), 'stendar-sentinel-'));
    try {
      writeFileSync(join(sentinel, 'keep.txt'), 'keep\n');
      const git = (...args: string[]) =>
        spawnSync('git', args, { cwd: sentinel, encoding: 'utf8', env: scratchEnv });
      expect(git('init', '--quiet').status).toBe(0);
      expect(git('add', 'keep.txt').status).toBe(0);
      const before = { [skill]: lines(['one']) };
      const after = { [skill]: lines(['[a](./notes/a.md)']) };
      const patch = makePatch(before, after);
      vi.stubEnv('GIT_DIR', join(sentinel, '.git'));
      vi.stubEnv('GIT_INDEX_FILE', join(sentinel, '.git', 'index'));
      vi.stubEnv('GIT_WORK_TREE', sentinel);
      vi.stubEnv('GIT_ATTR_SOURCE', 'HEAD');
      vi.stubEnv('GIT_NAMESPACE', 'other');
      expect(check({ 'a.patch': patch }, after)).toEqual([deadMessage(added(1), './notes/a.md')]);
      vi.unstubAllEnvs();
      expect(git('ls-files').stdout).toBe('keep.txt\n');
      expect(git('status', '--porcelain').stdout).toBe('A  keep.txt\n');
    } finally {
      rmSync(sentinel, { recursive: true, force: true });
    }
  });

  it('checks the patches directly under the vendored patch folder, as refresh applies them', () => {
    const vendored = '.agents/skills/arena/SKILL.md';
    const after = { [vendored]: lines(['[a](./notes/a.md)']) };
    const patch = makePatch({ [vendored]: lines(['one']) }, after);
    const run = (repository: Record<string, string>) =>
      checkInternalReferences({
        files: Object.keys(repository),
        readSource: (path: string) => repository[path],
      });

    expect(run({ ...after, '.agents/patches/a.patch': patch })).toEqual([
      deadMessage(`${vendored}:1, added by .agents/patches/a.patch`, './notes/a.md'),
    ]);
    expect(run({ ...after, 'patches/library.patch': patch })).toEqual([]);
    expect(run({ ...after, '.agents/patches/old/a.patch': patch })).toEqual([]);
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
