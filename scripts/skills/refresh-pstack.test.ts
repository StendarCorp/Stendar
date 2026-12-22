import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { withoutRepositoryEnvironment } from '../security/git-environment.ts';

import {
  checkUpstream,
  findForbiddenNames,
  findForbiddenText,
  namesIn,
  readManifest,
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
  if (patch) write(root, '.agents/patches/alpha.patch', patch);
  write(root, '.gitignore', '*.log\n');
  git(root, 'init', '--quiet', '--initial-branch=main');
  commit(root);
  return root;
}

function commit(root: string): string {
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '--message', 'change');
  return git(root, 'rev-parse', 'HEAD');
}

function refreshed(patch?: string): { readonly root: string; readonly source: string } {
  const source = upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n');
  const root = repository(source, patch);
  refreshPstack(root, {});
  commit(root);
  return { root, source };
}

function verify(root: string, ...args: string[]): { readonly status: number; output: string } {
  const run = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./refresh-pstack.ts', import.meta.url)), '--verify', ...args],
    { cwd: root, encoding: 'utf8', env: withoutRepositoryEnvironment(process.env) },
  );
  return { status: run.status ?? -1, output: `${run.stdout}${run.stderr}` };
}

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

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('pstack vendoring', () => {
  it('replaces the listed upstream paths and leaves excluded upstream files and unlisted skills out', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe('# Alpha\n');
    expect(readFileSync(join(root, '.agents/LICENSE'), 'utf8')).toBe('MIT\n');
    expect(existsSync(join(root, '.agents/skills/alpha/test/alpha.test.ts'))).toBe(false);
    expect(existsSync(join(root, '.agents/skills/beta'))).toBe(false);
  });

  it('keeps Stendar skills that the manifest does not list', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/local/SKILL.md'), 'utf8')).toBe('# Local\n');
  });

  it('reapplies each Stendar patch to the fresh upstream text', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);

    const result = refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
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

    refreshPstack(root, {});

    vi.unstubAllEnvs();
    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
    );
    expect(git(sentinel, 'ls-files')).toBe('keep.txt');
    expect(git(sentinel, 'status', '--porcelain')).toBe('A  keep.txt');
  });

  it('records the upstream commit and plugin version it vendored', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);

    refreshPstack(root, {});

    expect(readManifest(root)).toMatchObject({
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

  it.each([
    ['an edited vendored file', '.agents/skills/alpha/SKILL.md'],
    ['a new file in a vendored folder', '.agents/skills/alpha/draft.md'],
    ['an ignored file in a vendored folder', '.agents/skills/alpha/run.log'],
    ['an edited patch', '.agents/patches/alpha.patch'],
    ['a new patch', '.agents/patches/beta.patch'],
  ])('refuses to start over %s, names it and leaves it alone', (_, path) => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    write(root, path, 'unsaved work\n');

    expect(failure(() => refreshPstack(root, {}))).toContain(path);

    expect(readFileSync(join(root, path), 'utf8')).toBe('unsaved work\n');
    expect(readFileSync(join(root, '.agents/skills/local/SKILL.md'), 'utf8')).toBe('# Local\n');
    expect(existsSync(join(root, '.agents/LICENSE'))).toBe(false);
  });

  it('starts while a Stendar skill that the refresh does not touch has unsaved work', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    write(root, '.agents/skills/local/SKILL.md', 'unsaved work\n');

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/local/SKILL.md'), 'utf8')).toBe(
      'unsaved work\n',
    );
  });

  it.each([
    ['the manifest', '.agents/pstack.json', ''],
    ['a vendored folder', '.agents/skills/alpha', '/SKILL.md'],
    ['a folder above the vendored ones', '.agents/skills', '/alpha/SKILL.md'],
  ])('refuses to start when %s is a link and leaves what it points at alone', (_, path, file) => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const target = join(directory(), 'kept');
    renameSync(join(root, path), target);
    symlinkSync(target, join(root, path));
    commit(root);
    const kept = readFileSync(`${target}${file}`, 'utf8');

    expect(failure(() => refreshPstack(root, {}))).toContain(`${path} is a link`);

    expect(readFileSync(`${target}${file}`, 'utf8')).toBe(kept);
    expect(git(root, 'status', '--porcelain')).toBe('');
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

  it('gives commands that undo a refresh whose later patch fails and keep a rewritten patch and other work', () => {
    const { root, source } = refreshed(stendarEdit);
    write(
      root,
      '.agents/patches/later.patch',
      stendarEdit
        .replace('-Indent with tabs.', '-Text upstream never had.')
        .replaceAll('Indent the way', 'Write the way'),
    );
    commit(root);
    commitUpstream(source, 'pstack/skills/alpha/added.md', 'new upstream file\n');
    commitUpstream(source, 'pstack/skills/alpha/ignored.log', 'new ignored file\n');

    const message = failure(() => refreshPstack(root, {}));
    expect(message).toContain('.agents/patches/later.patch no longer applies');
    expect(git(root, 'status', '--porcelain')).not.toBe('');
    write(root, '.agents/patches/later.patch', 'rewritten patch\n');
    write(root, '.agents/skills/local/SKILL.md', 'unsaved work\n');
    const [, commands = 'exit 1'] = message.split('run:\n');
    execFileSync('sh', ['-ec', commands], {
      cwd: root,
      env: withoutRepositoryEnvironment(process.env),
    });

    expect(git(root, 'status', '--porcelain', '--ignored').split('\n')).toEqual([
      'M .agents/patches/later.patch',
      ' M .agents/skills/local/SKILL.md',
    ]);
  });

  it('verifies a finished refresh and leaves the checkout as it was', () => {
    const { root, source } = refreshed(stendarEdit);
    commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Alpha, revised\n');

    expect(verify(root)).toMatchObject({ status: 0 });
    expect(git(root, 'status', '--porcelain', '--ignored')).toBe('');
  });

  it.each([
    [
      'an edit that no patch records',
      '.agents/skills/alpha/SKILL.md',
      '# Alpha\n\nIndent somehow.\n',
    ],
    [
      'a refresh that stopped before its patch',
      '.agents/skills/alpha/SKILL.md',
      '# Alpha\n\nIndent with tabs.\n',
    ],
    ['a file upstream does not have', '.agents/skills/alpha/extra.md', 'extra\n'],
  ])('fails verification on %s and names the file', (_, path, content) => {
    const { root } = refreshed(stendarEdit);
    write(root, path, content);
    commit(root);

    const { status, output } = verify(root);

    expect(status).toBe(1);
    expect(output).toContain('The vendored pstack differs from upstream');
    expect(output).toContain(path);
  });

  it('fails verification on an upstream file that the ignore rules kept out of the commit', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/skills/alpha/sample.log', 'sample\n');
    const root = repository(source);
    refreshPstack(root, {});
    commit(root);
    rmSync(join(root, '.agents/skills/alpha/sample.log'));

    const { status, output } = verify(root);

    expect(status).toBe(1);
    expect(output).toContain('.agents/skills/alpha/sample.log');
  });

  it('refuses a recorded commit that is not on the upstream branch', () => {
    const { root, source } = refreshed();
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

    const { status, output } = verify(root);

    expect(status).toBe(1);
    expect(output).toContain(`${side} is not on the main branch`);
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('says that upstream could not be read, not that the files differ', () => {
    const { root, source } = refreshed();
    rmSync(source, { recursive: true });

    const { status, output } = verify(root);

    expect(status).toBe(1);
    expect(output).toContain('Could not read the pstack upstream');
    expect(output).not.toContain('differs from upstream');
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it.each([
    ['a vendored file', '.agents/skills/alpha/SKILL.md', 1],
    ['a patch', '.agents/patches/alpha.patch', 1],
    ['the refresh script', 'scripts/skills/refresh-pstack.ts', 1],
    ['a Stendar skill', '.agents/skills/local/SKILL.md', 0],
  ])('reads upstream for a change to %s only when it decides the result', (_, path, status) => {
    const { root, source } = refreshed();
    rmSync(source, { recursive: true });
    const base = git(root, 'rev-parse', 'HEAD');
    write(root, path, 'changed\n');
    commit(root);

    expect(verify(root, '--since', base).status).toBe(status);
  });

  it('reads upstream when a change drops a skill from the manifest', () => {
    const { root, source } = refreshed();
    rmSync(source, { recursive: true });
    const base = git(root, 'rev-parse', 'HEAD');
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({ ...readManifest(root), skills: [] }, null, 2)}\n`,
    );
    commit(root);

    expect(verify(root, '--since', base).status).toBe(1);
  });
});
