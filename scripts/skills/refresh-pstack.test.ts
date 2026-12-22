import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type CopySyncOptions,
  type RmOptions,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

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

const disk = vi.hoisted(() => {
  const willing = (_path: string): boolean => false;
  return { willing, refusesWrite: willing, refusesRemoval: willing };
});

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const refuse = (path: string): never => {
    throw new Error(`EIO: the disk refused ${path}`);
  };
  return {
    ...real,
    cpSync: (from: string, to: string, options?: CopySyncOptions) =>
      disk.refusesWrite(to) ? refuse(to) : real.cpSync(from, to, options),
    renameSync: (from: string, to: string) =>
      disk.refusesWrite(to) ? refuse(to) : real.renameSync(from, to),
    rmSync: (path: string, options?: RmOptions) =>
      disk.refusesRemoval(path) ? refuse(path) : real.rmSync(path, options),
  };
});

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

function entries(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { encoding: 'utf8', recursive: true })
      .sort()
      .map((path) => {
        const at = join(root, path);
        const entry = lstatSync(at);
        const holds = entry.isSymbolicLink()
          ? `link to ${readlinkSync(at)}`
          : entry.isDirectory()
            ? 'folder'
            : readFileSync(at, 'utf8');
        return [path, `${entry.ino} ${entry.mode.toString(8)} ${holds}`];
      }),
  );
}

function inside(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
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
  disk.refusesWrite = disk.willing;
  disk.refusesRemoval = disk.willing;
  vi.restoreAllMocks();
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

  it('reapplies the Stendar patches in a checkout that is a Git repository', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    git(root, 'init', '--quiet');

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
    );
  });

  it('reapplies the Stendar patches in a checkout given by a relative path', () => {
    const deeperThanHere = 'nested/'.repeat(process.cwd().split('/').length);
    const root = join(directory(), deeperThanHere, 'checkout');
    const temporary = join(directory(), deeperThanHere);
    mkdirSync(temporary, { recursive: true });
    cpSync(repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit), root, {
      recursive: true,
    });
    vi.stubEnv('TMPDIR', temporary);

    expect(() => refreshPstack(relative(process.cwd(), root), {})).not.toThrow();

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
    const before = entries(root);

    expect(() => refreshPstack(root, {})).toThrow(
      /\.agents\/patches\/wording\.patch no longer applies/,
    );
    expect(entries(root)).toEqual(before);
  });

  it('leaves files and folders as they were when an upstream file cannot be written', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/guide/start.md', '# Start\n');
    commitUpstream(source, 'pstack/docs/setup.md', '# Setup\n');
    const root = repository(source);
    const files = ['LICENSE', 'guide/start.md', 'docs/setup.md'];
    write(root, '.agents/pstack.json', `${JSON.stringify({ ...readManifest(root), files })}\n`);
    write(root, '.agents/docs', 'a file where the refresh needs a folder\n');
    mkdirSync(join(root, '.agents/skills/alpha/empty'));
    const before = entries(root);

    expect(() => refreshPstack(root, {})).toThrow(/ENOTDIR/);
    expect(entries(root)).toEqual(before);
  });

  it.each<[string, (root: string, source: string, outside: string) => void, string]>([
    [
      'a folder in the checkout',
      (root, _source, outside) => {
        rmSync(join(root, '.agents/skills'), { recursive: true });
        symlinkSync(outside, join(root, '.agents/skills'));
      },
      '.agents/skills',
    ],
    [
      'the whole .agents folder',
      (root, _source, outside) => {
        cpSync(join(root, '.agents'), outside, { recursive: true });
        rmSync(join(root, '.agents'), { recursive: true });
        symlinkSync(outside, join(root, '.agents'));
      },
      '.agents',
    ],
    [
      'an upstream skill folder',
      (_root, source, outside) => {
        rmSync(join(source, 'pstack/skills/alpha'), { recursive: true });
        symlinkSync(join(outside, 'alpha'), join(source, 'pstack/skills/alpha'));
        git(source, 'add', '.');
        git(source, 'commit', '--quiet', '-m', 'link');
      },
      '.agents/skills/alpha',
    ],
    [
      'an upstream folder that holds another listed path',
      (root, source, outside) => {
        symlinkSync(outside, join(source, 'pstack/docs'));
        git(source, 'add', '.');
        git(source, 'commit', '--quiet', '-m', 'link');
        const files = ['docs', 'docs/notes.md'];
        write(root, '.agents/pstack.json', `${JSON.stringify({ ...readManifest(root), files })}\n`);
      },
      '.agents/docs',
    ],
    [
      'a file that a Stendar patch adds',
      (root, _source, outside) => {
        write(
          root,
          '.agents/patches/link.patch',
          [
            'diff --git a/.agents/skills/alpha/notes.md b/.agents/skills/alpha/notes.md',
            'new file mode 120000',
            '--- /dev/null',
            '+++ b/.agents/skills/alpha/notes.md',
            '@@ -0,0 +1 @@',
            `+${outside}/notes.md`,
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      },
      '.agents/skills/alpha/notes.md',
    ],
  ])('stops without touching the link or its target when %s is a link', (_name, link, path) => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);
    const outside = directory();
    write(outside, 'alpha/SKILL.md', 'Someone else  keeps this\n');
    write(outside, 'notes.md', 'Someone else  keeps this too\n');
    link(root, source, outside);
    const before = [entries(root), entries(outside)];

    expect.soft(() => refreshPstack(root, {})).toThrow(`these paths are links: ${path}.`);
    expect([entries(root), entries(outside)]).toEqual(before);
  });

  it('stops without touching a file outside .agents that a manifest path leads to', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/README.md', '# Upstream\n');
    const root = repository(source);
    const paths = { subdirectory: 'pstack/skills/alpha', files: ['../../README.md'], skills: [] };
    write(root, '.agents/pstack.json', `${JSON.stringify({ ...readManifest(root), ...paths })}\n`);
    write(root, 'README.md', '# Stendar\n');
    const before = entries(root);

    expect.soft(() => refreshPstack(root, {})).toThrow(/lead out of \.agents: .*README\.md/);
    expect(entries(root)).toEqual(before);
  });

  it.each([
    ['a skill it does not manage', '.agents/skills/local/SKILL.md', '.agents.previous'],
    ['a skill it manages', '.agents/skills/alpha/SKILL.md', '.agents.previous'],
    ['the manifest', '.agents/pstack.json', '.agents.refresh-'],
  ])('keeps an edit made to %s while it runs', (_name, path, moment) => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const edited = `${readFileSync(join(root, path), 'utf8')}\n`;
    let edits = 0;
    disk.refusesWrite = (target) => {
      if (target.startsWith(join(root, moment)) && edits++ === 0) write(root, path, edited);
      return false;
    };

    expect.soft(() => refreshPstack(root, {})).toThrow(`changed while the refresh ran: ${path}.`);
    expect(readFileSync(join(root, path), 'utf8')).toBe(edited);
    expect(readdirSync(root)).toEqual(['.agents']);
  });

  it('moves the original folder back when the new one cannot be moved in', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const before = entries(root);
    let refusals = 0;
    disk.refusesWrite = (path) => inside(join(root, '.agents'), path) && refusals++ === 0;

    expect(() => refreshPstack(root, {})).toThrow(/the disk refused/);
    expect(entries(root)).toEqual(before);
  });

  it('keeps the original folder and names it when it cannot be moved back', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const before = entries(join(root, '.agents'));
    disk.refusesWrite = (path) => inside(join(root, '.agents'), path);

    expect(() => refreshPstack(root, {})).toThrow(/original is complete in .*\.agents\.previous/);
    expect(readdirSync(root)).toEqual(['.agents.previous']);
    expect(entries(join(root, '.agents.previous'))).toEqual(before);
  });

  it('refuses to start while the original folder of an earlier refresh is still there', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    write(root, '.agents.previous/LICENSE', 'Original licence\n');
    const before = entries(root);

    expect(() => refreshPstack(root, {})).toThrow(/\.agents\.previous is left from an earlier/);
    expect(entries(root)).toEqual(before);
  });

  it('succeeds and names the leftovers when only the cleanup fails', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    vi.stubEnv('TMPDIR', directory());
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    disk.refusesRemoval = (path) => !path.includes('/.agents/');

    expect(() => refreshPstack(root, {})).not.toThrow();

    expect(readManifest(root).version).toBe('1.2.3');
    expect(stderr.mock.calls.flat().join('')).toContain(
      `${join(root, '.agents.previous')} is no longer needed but could not be removed.`,
    );
  });

  it('still names the patch to rewrite when the cleanup of a failed refresh fails too', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with spaces.\n'), stendarEdit);
    vi.stubEnv('TMPDIR', directory());
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    disk.refusesRemoval = (path) => !path.includes('/.agents/');

    expect(() => refreshPstack(root, {})).toThrow(/alpha\.patch no longer applies/);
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
