import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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

function contents(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { encoding: 'utf8', recursive: true })
      .filter((path) => statSync(join(root, path)).isFile())
      .sort()
      .map((path) => [path, readFileSync(join(root, path), 'utf8')]),
  );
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
  return root;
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

  it('reapplies the Stendar patches when the temporary folder is inside another repository', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    const temporary = directory();
    git(temporary, 'init', '--quiet');
    vi.stubEnv('TMPDIR', temporary);

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
    );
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

  it('names the later patch that no longer applies and leaves the checkout as it was', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    write(
      root,
      '.agents/patches/wording.patch',
      stendarEdit.replace('-Indent with tabs.', '-Indent with spaces.'),
    );
    const before = contents(root);

    expect(() => refreshPstack(root, {})).toThrow(
      /\.agents\/patches\/wording\.patch no longer applies/,
    );
    expect(contents(root)).toEqual(before);
  });

  it('puts back the paths it already replaced when a later one cannot be written', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/docs/setup.md', '# Setup\n');
    const root = repository(source);
    write(
      root,
      '.agents/pstack.json',
      `${JSON.stringify({ ...readManifest(root), files: ['LICENSE', 'docs/setup.md'] })}\n`,
    );
    write(root, '.agents/LICENSE', 'Stale licence\n');
    write(root, '.agents/docs', 'a file where the refresh needs a folder\n');
    const before = contents(root);

    expect(() => refreshPstack(root, {})).toThrow(/ENOTDIR/);
    expect(contents(root)).toEqual(before);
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
});
