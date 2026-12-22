import { execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

import {
  checkUpstream,
  findForbiddenNames,
  findForbiddenText,
  namesIn,
  readManifest,
  refreshInputs,
  refreshPstack,
} from './refresh-pstack.ts';

const scratch: string[] = [];

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'refresh-pstack-test-'));
  scratch.push(path);
  return path;
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: withoutRepositoryEnvironment(process.env),
    },
  ).trim();
}

function upstream(version: string, skillText: string): string {
  const root = directory();
  git(root, 'init', '--quiet', '--initial-branch=main');
  write(root, 'pstack/plugin.json', JSON.stringify({ version }));
  write(root, 'pstack/LICENSE', 'MIT\n');
  write(root, 'pstack/skills/alpha/SKILL.md', skillText);
  write(root, 'pstack/skills/alpha/test/alpha.test.ts', 'upstream test\n');
  write(root, 'pstack/skills/beta/SKILL.md', '# Beta\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'pstack');
  return root;
}

function commitUpstream(root: string, path: string, content: string): string {
  write(root, path, content);
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', `change ${path}`);
  return git(root, 'rev-parse', 'HEAD');
}

const formatterSettings = readFileSync(new URL('../../.oxfmtrc.json', import.meta.url), 'utf8');

function repository(
  source: string,
  patch?: string,
  forbiddenText?: object[],
  forbiddenNames?: string[],
): string {
  const root = directory();
  write(
    root,
    '.agents/pstack.json',
    `${JSON.stringify(
      {
        repository: source,
        ref: 'main',
        subdirectory: 'pstack',
        commit: git(source, 'rev-parse', 'HEAD'),
        version: '0.0.0',
        files: ['LICENSE'],
        exclude: ['skills/alpha/test'],
        skills: ['alpha'],
        ...(forbiddenText ? { forbiddenText } : {}),
        ...(forbiddenNames ? { forbiddenNames } : {}),
      },
      null,
      2,
    )}\n`,
  );
  write(root, '.agents/skills/alpha/SKILL.md', '# Stale alpha\n');
  write(root, '.agents/skills/local/SKILL.md', '# Local\n');
  write(root, '.oxfmtrc.json', formatterSettings);
  write(root, 'README.md', '# Repository\n');
  write(root, '.gitignore', '*.log\n');
  if (patch) write(root, '.agents/patches/alpha.patch', patch);
  git(root, 'init', '--quiet', '--initial-branch=main');
  git(root, 'config', 'user.name', 'Local Name');
  git(root, 'config', 'user.email', 'local@example.com');
  commit(root);
  return root;
}

function commit(root: string): string {
  git(root, 'add', '--all', '--force');
  git(root, 'commit', '--quiet', '--message', 'change');
  return git(root, 'rev-parse', 'HEAD');
}

function onBranch(root: string, branch: string | undefined, path: string): string {
  return git(root, 'show', `${branch ?? 'no branch'}:${path}`);
}

function merged(root: string): string {
  const { branch } = refreshPstack(root, {});
  git(root, 'merge', '--quiet', '--ff-only', branch ?? 'HEAD');
  git(root, 'branch', '--delete', branch ?? 'no branch');
  return root;
}

function run(
  root: string,
  args: readonly string[],
  { preload = '', temporary = directory() }: { preload?: string; temporary?: string } = {},
): { readonly status: number | null; readonly signal: string | null; readonly output: string } {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL('./refresh-pstack.ts', import.meta.url)),
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...withoutRepositoryEnvironment(process.env), TMPDIR: temporary },
    },
  );
  return {
    status: result.status,
    signal: result.signal,
    output: `${result.stdout}${result.stderr}`,
  };
}

const checkoutOf = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        !join(entry.parentPath, entry.name).startsWith(join(root, '.git')) ||
        entry.name === '.gitignore',
    )
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const { mode } = lstatSync(path);
      return `${path} ${mode} ${entry.isFile() ? readFileSync(path, 'utf8') : ''}`;
    })
    .sort();

const stateOf = (root: string): string[] => [
  ...checkoutOf(root),
  git(root, 'status', '--porcelain', '--ignored'),
  git(root, 'for-each-ref'),
  git(root, 'rev-parse', '--symbolic-full-name', 'HEAD'),
  git(root, 'worktree', 'list'),
];

function failure(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return 'it did not fail';
}

const stendarEdit = [
  'diff --git a/.agents/skills/alpha/SKILL.md b/.agents/skills/alpha/SKILL.md',
  '--- a/.agents/skills/alpha/SKILL.md',
  '+++ b/.agents/skills/alpha/SKILL.md',
  '@@ -1,3 +1,3 @@',
  ' # Alpha',
  ' ',
  '-Indent with tabs.',
  '+Indent the way the repository formatter does.',
  '',
].join('\n');

beforeEach(() => {
  vi.stubEnv('TMPDIR', directory());
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('pstack vendoring', () => {
  it('puts the listed upstream paths on a new branch and leaves excluded upstream files and unlisted skills out', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));

    const { branch } = refreshPstack(root, {});

    expect(onBranch(root, branch, '.agents/skills/alpha/SKILL.md')).toBe('# Alpha');
    expect(git(root, 'ls-tree', '-r', '--name-only', branch ?? '').split('\n')).toEqual([
      '.agents/LICENSE',
      '.agents/pstack.json',
      '.agents/skills/alpha/SKILL.md',
      '.agents/skills/local/SKILL.md',
      '.gitignore',
      '.oxfmtrc.json',
      'README.md',
    ]);
  });

  it('adds one commit on top of the last commit and changes nothing else in the checkout or its branches', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'), undefined);
    write(root, '.agents/skills/alpha/SKILL.md', 'unsaved work\n');
    write(root, '.agents/skills/alpha/draft.md', 'unsaved file\n');
    const before = checkoutOf(root);
    const refs = git(root, 'for-each-ref');

    const { branch } = refreshPstack(root, {});

    expect(checkoutOf(root)).toEqual(before);
    expect(git(root, 'log', '--format=%an %ae %s', `HEAD..${branch}`)).toBe(
      'Local Name local@example.com chore(skills): refresh pstack to 1.2.3',
    );
    expect(git(root, 'rev-parse', `${branch}^`)).toBe(git(root, 'rev-parse', 'HEAD'));
    git(root, 'branch', '--quiet', '--delete', '--force', branch ?? '');
    expect(git(root, 'for-each-ref')).toBe(refs);
  });

  it('adds no branch when the last commit already holds the refresh', () => {
    const root = merged(repository(upstream('1.2.3', '# Alpha\n')));
    const before = stateOf(root);

    expect(refreshPstack(root, {}).branch).toBeUndefined();

    expect(stateOf(root)).toEqual(before);
  });

  it('leaves a branch from an earlier refresh as it is and names it', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const { branch } = refreshPstack(root, {});
    write(root, 'README.md', '# Changed\n');
    git(root, 'commit', '--quiet', '--all', '--message', 'other work');
    const before = stateOf(root);

    expect(failure(() => refreshPstack(root, {}))).toContain(`${branch} could not be added`);

    expect(stateOf(root)).toEqual(before);
  });

  it('reapplies each Stendar patch to the fresh upstream text', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);

    const result = refreshPstack(root, {});

    expect(onBranch(root, result.branch, '.agents/skills/alpha/SKILL.md')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.',
    );
    expect(result.patches).toEqual(['.agents/patches/alpha.patch']);
  });

  it("leaves the caller's repository alone when git's location variables point at it", () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    const sentinel = directory();
    write(sentinel, 'keep.txt', 'keep\n');
    git(sentinel, 'init', '--quiet');
    git(sentinel, 'add', 'keep.txt');
    vi.stubEnv('GIT_DIR', join(sentinel, '.git'));
    vi.stubEnv('GIT_INDEX_FILE', join(sentinel, '.git', 'index'));
    vi.stubEnv('GIT_WORK_TREE', sentinel);

    const { branch } = refreshPstack(root, {});

    vi.unstubAllEnvs();
    expect(onBranch(root, branch, '.agents/skills/alpha/SKILL.md')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.',
    );
    expect(git(sentinel, 'ls-files')).toBe('keep.txt');
    expect(git(sentinel, 'status', '--porcelain')).toBe('A  keep.txt');
  });

  it('records the upstream commit and plugin version it vendored', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);

    const { branch } = refreshPstack(root, {});

    expect(JSON.parse(onBranch(root, branch, '.agents/pstack.json'))).toMatchObject({
      commit: git(source, 'rev-parse', 'HEAD'),
      version: '1.2.3',
    });
  });

  it('fails and names the patch when a Stendar patch no longer applies to the new upstream text', () => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with spaces.\n');
    const root = repository(source, stendarEdit);

    expect(() => refreshPstack(root, {})).toThrow(
      /\.agents\/patches\/alpha\.patch no longer applies/,
    );
  });

  it('fails and names the phrase and file when the patched text still holds a forbidden phrase', () => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n');
    const root = repository(source, undefined, [
      { paths: ['skills/alpha'], phrases: ['Indent with tabs.'] },
    ]);

    expect(() => refreshPstack(root, {})).toThrow(
      /"Indent with tabs\." in \.agents\/skills\/alpha\/SKILL\.md/,
    );
  });

  it('fails and names the file when the patched copy still names a forbidden agent tool', () => {
    const source = upstream('1.2.3', '# Alpha\n\nRun it in Cursor.\n');
    const root = repository(source, undefined, undefined, ['cursor']);

    expect(() => refreshPstack(root, {})).toThrow(
      'Upstream origin/main names another agent tool or its review bot: "cursor" in .agents/skills/alpha/SKILL.md.',
    );
  });

  it('accepts the refresh once a Stendar patch removes the forbidden phrase', () => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n');
    const root = repository(source, stendarEdit, [
      { paths: ['skills/alpha'], phrases: ['Indent with tabs.'] },
    ]);

    expect(refreshPstack(root, {}).patches).toEqual(['.agents/patches/alpha.patch']);
  });

  it('looks for each group of forbidden phrases in every file under the paths of that group, and only there', () => {
    const root = directory();
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({
        forbiddenText: [
          { paths: ['skills/alpha'], phrases: ['Indent with tabs.'] },
          { paths: ['skills/beta'], phrases: ['Use semicolons.'] },
        ],
      })}\n`,
    );
    write(root, '.agents/skills/alpha/SKILL.md', 'Indent with tabs.\nUse semicolons.\n');
    write(root, '.agents/skills/beta/SKILL.md', 'Indent with tabs.\nUse semicolons.\n');
    write(root, '.agents/skills/beta/scripts/render.ts', "const action = 'Use semicolons.';\n");

    expect(findForbiddenText(root)).toEqual([
      { file: '.agents/skills/alpha/SKILL.md', phrase: 'Indent with tabs.' },
      { file: '.agents/skills/beta/SKILL.md', phrase: 'Use semicolons.' },
      { file: '.agents/skills/beta/scripts/render.ts', phrase: 'Use semicolons.' },
    ]);
  });

  it('finds a forbidden phrase whatever its case or plural, but only as whole words', () => {
    const root = directory();
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({ forbiddenText: [{ paths: ['skills/alpha'], phrases: ['draft PR'] }] })}\n`,
    );
    write(root, '.agents/skills/alpha/SKILL.md', 'Open a Draft pr first.\n');
    write(root, '.agents/skills/alpha/notes.md', 'Write a draft proposal.\n');
    write(root, '.agents/skills/alpha/stack.md', 'Open both draft PRs.\n');

    expect(findForbiddenText(root)).toEqual([
      { file: '.agents/skills/alpha/SKILL.md', phrase: 'draft PR' },
      { file: '.agents/skills/alpha/stack.md', phrase: 'draft PR' },
    ]);
  });

  it('finds a forbidden name in any vendored file, in any case, but not as part of a longer word or a flag', () => {
    const root = directory();
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({
        repository: 'https://example.invalid/pstack.git',
        ref: 'main',
        subdirectory: 'pstack',
        commit: '0'.repeat(40),
        version: '0.0.0',
        files: ['docs'],
        exclude: [],
        skills: ['alpha', 'beta'],
        forbiddenNames: ['cursor', 'bugbot'],
      })}\n`,
    );
    write(root, '.agents/docs/setup.md', 'Install it under `~/.Cursor/plugins/`.\n');
    write(root, '.agents/skills/alpha/scripts/watch.ts', "const login = 'bugbot[bot]';\n");
    write(root, '.agents/skills/beta/scripts/page.ts', 'return page.endCursor ?? cursors;\n');
    write(root, '.agents/skills/gamma/SKILL.md', 'Cursor and Bugbot.\n');

    expect(findForbiddenNames(root)).toEqual([
      { file: '.agents/docs/setup.md', name: 'cursor' },
      { file: '.agents/skills/alpha/scripts/watch.ts', name: 'bugbot' },
    ]);
  });

  it("matches a forbidden name next to punctuation, such as a path, a possessive or a constant's prefix", () => {
    expect(
      namesIn("Cursor's loop, ~/.cursor/, CURSOR_ID and bugbot-triage.md", ['cursor', 'bugbot']),
    ).toEqual(['cursor', 'bugbot']);
    expect(
      namesIn('a cursory endCursor in isBugbots, read with --cursor', ['cursor', 'bugbot']),
    ).toEqual([]);
  });

  it('reports that upstream moved only after the pstack folder itself changed', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);

    commitUpstream(source, 'other-plugin/README.md', 'unrelated\n');
    expect(checkUpstream(root, {}).moved).toBe(false);

    const head = commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Alpha, revised\n');
    expect(checkUpstream(root, {})).toMatchObject({ moved: true, head });
  });

  it('names the later patch that no longer applies, keeps the half-patched files elsewhere and leaves the checkout and its branches as they were', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    write(
      root,
      '.agents/patches/later.patch',
      stendarEdit.replace('-Indent with tabs.', '-Text upstream never had.'),
    );
    commit(root);
    const before = stateOf(root);

    const message = failure(() => refreshPstack(root, {}));

    expect(stateOf(root)).toEqual(before);
    expect(message).toContain('.agents/patches/later.patch no longer applies');
    const kept = /The files as far as the refresh got are in (\S+)\. /u.exec(message)?.[1] ?? '';
    expect(readFileSync(join(kept, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
    );
  });

  it('leaves the checkout and its branches as they were when it is stopped before any of its steps', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    write(root, '.agents/skills/alpha/SKILL.md', 'unsaved work\n');
    const before = stateOf(root);
    const temporary = directory();
    const stopBefore = (step: number) => `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const { execFileSync } = childProcess;
      let steps = 0;
      childProcess.execFileSync = (...call) => {
        if (steps++ === ${step}) process.kill(process.pid, 'SIGKILL');
        return execFileSync(...call);
      };
      syncBuiltinESMExports();
    `;

    let stops = 0;
    let last = run(root, [], { preload: stopBefore(stops), temporary });
    while (last.signal === 'SIGKILL') {
      expect(stateOf(root), `stopped before step ${stops}`).toEqual(before);
      stops += 1;
      last = run(root, [], { preload: stopBefore(stops), temporary });
    }

    expect(stops).toBeGreaterThan(15);
    expect(last).toMatchObject({ status: 0 });
    const branch = /git merge (\S+)/u.exec(last.output)?.[1];
    expect(onBranch(root, branch, '.agents/skills/alpha/SKILL.md')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.',
    );
    git(root, 'branch', '--quiet', '--delete', '--force', branch ?? '');
    expect(stateOf(root)).toEqual(before);
  }, 120_000);

  it('uses the committed patch and says which uncommitted changes it leaves out', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    git(root, 'config', 'status.showUntrackedFiles', 'no');
    write(root, '.agents/patches/alpha.patch', 'half rewritten\n');
    write(root, '.agents/patches/new.patch', 'half written\n');
    write(root, '.agents/skills/alpha/run.log', 'ignored\n');
    write(root, '.agents/skills/local/SKILL.md', 'other work\n');

    const { status, output } = run(root, []);

    expect(status).toBe(0);
    expect(output).toContain(
      'it leaves out these uncommitted changes: .agents/patches/alpha.patch, .agents/patches/new.patch, .agents/skills/alpha/run.log\n',
    );
  });

  it('refreshes from the last commit while the manifest in the checkout cannot be read', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    write(root, '.agents/pstack.json', 'half written');

    expect(run(root, [])).toMatchObject({ status: 0 });
  });

  it.each([
    ['the manifest', '.agents/pstack.json'],
    ['a vendored folder', '.agents/skills/alpha'],
    ['a folder above the vendored ones', '.agents/skills'],
    ['the patches', '.agents/patches'],
    ['the formatter settings', '.oxfmtrc.json'],
  ])('refuses to read %s through a committed link', (_, path) => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    const target = join(directory(), 'kept');
    renameSync(join(root, path), target);
    symlinkSync(target, join(root, path));
    commit(root);
    const before = [stateOf(root), checkoutOf(dirname(target))];

    expect(failure(() => refreshPstack(root, {}))).toContain(`at ${path}`);

    expect([stateOf(root), checkoutOf(dirname(target))]).toEqual(before);
  });

  it.each([
    ['a listed skill', 'pstack/skills/alpha', 'pstack/skills/alpha'],
    ['a file in a listed skill', 'pstack/skills/alpha/SKILL.md', 'pstack/skills/alpha/SKILL.md'],
    ['a folder above the listed skills', 'pstack/skills', 'skills/alpha'],
  ])('refuses %s that is a link in upstream', (_, path, named) => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);
    const target = join(directory(), 'outside');
    renameSync(join(source, path), target);
    symlinkSync(target, join(source, path));
    commit(source);
    const before = [stateOf(root), checkoutOf(dirname(target))];

    expect(failure(() => refreshPstack(root, {}))).toContain(named);

    expect([stateOf(root), checkoutOf(dirname(target))]).toEqual(before);
  });

  it('accepts a link in an upstream folder that the manifest leaves out', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    symlinkSync('alpha.test.ts', join(source, 'pstack/skills/alpha/test/link.ts'));
    commit(source);

    expect(refreshPstack(repository(source), {}).branch).toBeDefined();
  });

  it('refuses a patch that changes a Stendar file the refresh does not manage', () => {
    const root = repository(
      upstream('1.2.3', '# Alpha\n'),
      stendarEdit
        .replaceAll('skills/alpha', 'skills/local')
        .replace('@@ -1,3 +1,3 @@', '@@ -1 +1 @@')
        .replace(' # Alpha\n \n', '')
        .replace('-Indent with tabs.', '-# Local'),
    );

    expect(failure(() => refreshPstack(root, {}))).toContain(
      'changes files that the refresh does not manage: .agents/skills/local/SKILL.md',
    );
  });

  it('fails and names a Stendar file beside the vendored ones that holds a phrase forbidden there', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'), undefined, [
      { paths: ['skills'], phrases: ['Indent with tabs.'] },
    ]);
    write(root, '.agents/skills/local/SKILL.md', 'Indent with tabs.\n');
    commit(root);

    expect(() => refreshPstack(root, {})).toThrow(
      '"Indent with tabs." in .agents/skills/local/SKILL.md',
    );
  });

  it.each([
    ['reports the first error when a temporary folder cannot be removed', stendarEdit, 1],
    ['succeeds and names a temporary folder that cannot be removed', undefined, 0],
  ])('%s', (_, patch, status) => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with spaces.\n'), patch);
    const preload = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { rmSync } = fs;
      fs.rmSync = (path, options) => {
        if (/pstack-(?:upstream|refresh)-[^/]*$/u.test(path)) throw new Error('the disk refused');
        return rmSync(path, options);
      };
      syncBuiltinESMExports();
    `;

    const result = run(root, [], { preload });

    expect(result.status).toBe(status);
    expect(result.output).toContain('Could not remove the temporary folder');
    expect(result.output).toContain(status === 0 ? 'Added the branch' : 'no longer applies');
    expect(result.output).not.toContain('the disk refused');
  });

  it('verifies a finished refresh without touching the checkout', () => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n');
    const root = merged(repository(source, stendarEdit));
    commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Alpha, revised\n');
    write(root, '.agents/skills/alpha/SKILL.md', 'unsaved work\n');
    const before = stateOf(root);

    expect(run(root, ['--verify'])).toMatchObject({ status: 0 });

    expect(stateOf(root)).toEqual(before);
  });

  it.each([
    ['an edit that no patch records', 'alpha/SKILL.md', '# Alpha\n\nIndent somehow.\n'],
    ['a refresh without its patch', 'alpha/SKILL.md', '# Alpha\n\nIndent with tabs.\n'],
    ['a file upstream does not have', 'alpha/extra ünï.md', 'extra\n'],
  ])('fails verification on %s and shows the difference', (_, path, content) => {
    const root = merged(
      repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit),
    );
    write(root, `.agents/skills/${path}`, content);
    commit(root);

    const { status, output } = run(root, ['--verify']);

    expect(status).toBe(1);
    expect(output).toContain('The vendored pstack differs from upstream');
    expect(output).toContain(`-${content.trim().split('\n').at(-1)}`);
  });

  it.each([
    ['is missing', true],
    ['is there', false],
  ])(
    'fails verification only when an upstream file that the ignore rules match %s',
    (_, missing) => {
      const source = upstream('1.2.3', '# Alpha\n');
      commitUpstream(source, 'pstack/skills/alpha/sample.log', 'sample\n');
      const root = merged(repository(source));
      if (missing) {
        git(root, 'rm', '--quiet', '.agents/skills/alpha/sample.log');
        commit(root);
      }

      expect(run(root, ['--verify']).status).toBe(missing ? 1 : 0);
    },
  );

  it('refuses a recorded commit that is not on the upstream branch', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = merged(repository(source));
    git(source, 'checkout', '--quiet', '-b', 'side');
    const side = commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Side\n');
    const manifest = readManifest(root);
    write(root, '.agents/skills/alpha/SKILL.md', '# Side\n');
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({ ...manifest, commit: side }, null, 2)}\n`,
    );
    commit(root);

    const { status, output } = run(root, ['--verify']);

    expect(status).toBe(1);
    expect(output).toContain(`${side} is not on the main branch`);
  });

  it('says that upstream could not be read, not that the files differ', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = merged(repository(source));
    rmSync(source, { recursive: true });

    const { status, output } = run(root, ['--verify']);

    expect(status).toBe(1);
    expect(output).toContain('Could not read the pstack upstream');
    expect(output).not.toContain('differs from upstream');
  });

  it.each([
    ['a vendored file', '.agents/skills/alpha/SKILL.md', 1],
    ['a patch', '.agents/patches/alpha.patch', 1],
    ['the formatter settings', '.oxfmtrc.json', 1],
    ['the formatter version', 'pnpm-workspace.yaml', 1],
    ['the refresh script', 'scripts/skills/refresh-pstack.ts', 1],
    ['a file the script imports', 'scripts/security/git-environment.ts', 1],
    ['a Stendar skill', '.agents/skills/local/SKILL.md', 0],
    ['the ignore rules', '.gitignore', 0],
  ])('reads upstream for a change to %s only when it decides the result', (_, path, status) => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = merged(repository(source));
    rmSync(source, { recursive: true });
    const base = git(root, 'rev-parse', 'HEAD');
    write(root, path, 'changed\n');
    commit(root);

    expect(run(root, ['--verify', '--since', base]).status).toBe(status);
  });

  it('reads upstream when a change drops a skill from the manifest', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = merged(repository(source));
    rmSync(source, { recursive: true });
    const base = git(root, 'rev-parse', 'HEAD');
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({ ...readManifest(root), skills: [] }, null, 2)}\n`,
    );
    commit(root);

    expect(run(root, ['--verify', '--since', base]).status).toBe(1);
  });

  it('fails verification when the formatter settings change what the refresh produces', () => {
    const root = merged(repository(upstream('1.2.3', "# Alpha\n\n```ts\nconst a = 'b';\n```\n")));
    write(root, '.oxfmtrc.json', '{ "singleQuote": false }\n');
    commit(root);

    expect(run(root, ['--verify']).status).toBe(1);
  });

  it.each([
    ['.gitignore', '.agents/skills\n'],
    ['.prettierignore', '.agents/skills\n'],
    ['.editorconfig', '[*]\nindent_style = tab\nend_of_line = crlf\nquote_type = double\n'],
    ['.agents/.oxfmtrc.json', '{ "proseWrap": "always", "printWidth": 20 }\n'],
    ['.agents/.editorconfig', '[*]\nindent_style = tab\nend_of_line = crlf\n'],
  ])(
    'produces the same files when %s, which is not a listed input, asks for others',
    (path, content) => {
      const root = merged(
        repository(
          upstream('1.2.3', '# Alpha\n\nOne line that a narrow page would have to wrap.\n'),
        ),
      );
      expect(refreshInputs(readManifest(root))).not.toContain(path);
      write(root, path, content);
      commit(root);

      expect(run(root, ['--verify'])).toMatchObject({ status: 0 });
    },
  );

  it('lists every repository file that the refresh script loads', () => {
    const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
    const loaded = run(repositoryRoot, ['--verify', '--since', 'HEAD'], {
      preload: `
        import { registerHooks } from 'node:module';
        registerHooks({
          load(url, context, next) {
            if (url.startsWith('file:')) process.stdout.write('loaded ' + url + '\\n');
            return next(url, context);
          },
        });
      `,
    })
      .output.split('\n')
      .filter((line) => line.startsWith('loaded '))
      .map((line) => fileURLToPath(line.slice('loaded '.length)).slice(repositoryRoot.length));

    expect(loaded).toContain('scripts/skills/refresh-pstack.ts');
    expect(refreshInputs(readManifest(repositoryRoot))).toEqual(matching.arrayContaining(loaded));
  });

  it('formats with the version that the listed workspace file pins', () => {
    const workspace = readFileSync(new URL('../../pnpm-workspace.yaml', import.meta.url), 'utf8');
    const installed: unknown = JSON.parse(
      readFileSync(createRequire(import.meta.url).resolve('oxfmt/package.json'), 'utf8'),
    );

    expect(installed).toMatchObject({ version: /^ {2}oxfmt: (\S+)$/mu.exec(workspace)?.[1] });
  });
});
