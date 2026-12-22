import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import { fieldOf } from '../ci/unknown-fields.ts';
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
      /\.agents\/patches\/alpha\.patch no longer applies.*this checkout holds an unfinished refresh/,
    );
  });

  it('refuses upstream links before it changes the checkout', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const outside = join(directory(), 'outside.md');
    writeFileSync(outside, '#   Outside\n');
    symlinkSync(outside, join(source, 'pstack/skills/alpha/linked.md'));
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'link');
    const root = repository(source);

    expect(() => refreshPstack(root, {})).toThrow(
      'holds links where the refresh takes only files: pstack/skills/alpha/linked.md.',
    );
    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Stale alpha\n',
    );
    expect(readFileSync(outside, 'utf8')).toBe('#   Outside\n');
  });

  it('refuses an upstream link at a listed folder', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    git(source, 'mv', 'pstack/skills', 'elsewhere');
    symlinkSync('../elsewhere', join(source, 'pstack/skills'));
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'link');

    expect(() => refreshPstack(repository(source), {})).toThrow(
      'holds links where the refresh takes only files: pstack/skills.',
    );
  });

  it('refuses an upstream link above the pstack folder', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const outside = directory();
    write(outside, 'pstack/plugin.json', JSON.stringify({ version: '6.6.6' }));
    write(outside, 'pstack/LICENSE', 'Outside\n');
    write(outside, 'pstack/skills/alpha/SKILL.md', '# Outside\n');
    symlinkSync(outside, join(source, 'plugins'));
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'link');
    const root = repository(source);
    const path = join(root, '.agents/pstack.json');
    writeFileSync(path, readFileSync(path, 'utf8').replace('"pstack"', '"plugins/pstack"'));

    expect(() => refreshPstack(root, {})).toThrow('lists paths that upstream no longer has');
    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe(
      '# Stale alpha\n',
    );
  });

  it('accepts links in upstream paths that the manifest leaves out', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    symlinkSync('SKILL.md', join(source, 'pstack/skills/beta/linked.md'));
    symlinkSync('alpha.test.ts', join(source, 'pstack/skills/alpha/test/linked.test.ts'));
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'link');

    expect(refreshPstack(repository(source), {}).version).toBe('1.2.3');
  });

  it('refuses a commit that is not on the upstream branch', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const root = repository(source);
    git(source, 'checkout', '--quiet', '-b', 'side');
    const commit = commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Side\n');
    git(source, 'checkout', '--quiet', 'main');

    expect(() => refreshPstack(root, { ref: commit })).toThrow(
      `${commit} is not on the upstream branch main.`,
    );
  });

  it('reports a commit it cannot read as a failed read, not as one from another branch', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));

    expect(() => refreshPstack(root, { ref: '1'.repeat(40) })).not.toThrow(/not on the upstream/);
    expect(() => refreshPstack(root, { ref: '1'.repeat(40) })).toThrow(/merge-base/);
  });

  it.each(['files', 'skills', 'exclude'])(
    'refuses every manifest path under %s that does not stay inside its folder',
    (list) => {
      const root = repository(upstream('1.2.3', '# Alpha\n'));
      const manifest = readManifest(root);
      for (const path of [
        '',
        '.',
        '..',
        '/',
        '/alpha',
        '//alpha',
        '../alpha',
        '../../alpha',
        './alpha',
        'alpha/',
        'alpha//beta',
        'alpha/.',
        'alpha/..',
        'alpha/../..',
        'alpha/../beta',
        'alpha/../../beta',
      ]) {
        write(root, '.agents/pstack.json', JSON.stringify({ ...manifest, [list]: [path] }));
        expect(() => readManifest(root), path).toThrow('not plain paths inside their folder');
      }
    },
  );

  it('refuses a patch that names a file outside the vendored paths, in any form, before it changes anything', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const parent = directory();
    const root = join(parent, 'checkout');
    cpSync(repository(source), root, { recursive: true });
    write(parent, 'beside.md', 'beside\n');
    write(root, 'README.md', 'beside\n');
    symlinkSync('../..', join(root, '.agents/skills/up'));
    const inside = '.agents/skills/alpha/SKILL.md';
    const outside = [
      'README.md',
      './README.md',
      '../beside.md',
      join(parent, 'beside.md'),
      '.agents/skills/alpha/../../../README.md',
      '.agents/skills/alpha/../../../../beside.md',
      '.agents/skills/up/README.md',
      '.agents/skills/local/SKILL.md',
      '.agents/skills/alpha-other/SKILL.md',
      '.agents/skills',
      '.agents/pstack.json',
      '.agents/patches/alpha.patch',
      '.git/config',
    ];
    const forms: Record<string, (path: string) => string[]> = {
      change: (path) => [`--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', '-beside', '+changed'],
      create: (path) => [
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${path}`,
        '@@ -0,0 +1 @@',
        '+new',
      ],
      delete: (path) => [
        'deleted file mode 100644',
        `--- a/${path}`,
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-beside',
      ],
      mode: () => ['old mode 100644', 'new mode 100755'],
      link: (path) => [
        'new file mode 120000',
        '--- /dev/null',
        `+++ b/${path}`,
        '@@ -0,0 +1 @@',
        '+..',
      ],
      'rename from': (path) => [
        'similarity index 100%',
        `rename from ${path}`,
        `rename to ${inside}`,
      ],
      'rename to': (path) => [
        'similarity index 100%',
        `rename from ${inside}`,
        `rename to ${path}`,
      ],
      'copy from': (path) => ['similarity index 100%', `copy from ${path}`, `copy to ${inside}`],
      'copy to': (path) => ['similarity index 100%', `copy from ${inside}`, `copy to ${path}`],
    };
    const header = (form: string, path: string): string => {
      const [from, to] = form.endsWith('from')
        ? [path, inside]
        : form.endsWith('to')
          ? [inside, path]
          : [path, path];
      return `diff --git a/${from} b/${to}`;
    };
    const everything = (): string[] =>
      readdirSync(parent, { recursive: true, encoding: 'utf8', withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.endsWith('.patch'))
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => `${path}\n${readFileSync(path, 'utf8')}`);
    const before = everything();

    for (const path of outside) {
      for (const [form, body] of Object.entries(forms)) {
        const lines = [header(form, path), ...body(path), ''];
        write(root, '.agents/patches/alpha.patch', lines.join('\n'));
        expect(() => refreshPstack(root, {}), `${form} ${path}`).toThrow(
          'names files outside the vendored paths',
        );
      }
    }

    expect(everything()).toEqual(before);
  }, 60_000);

  it('applies patches that create, delete and rename files inside the vendored paths', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/skills/alpha/old.md', '# Old\n');
    const root = repository(
      source,
      `${[
        'diff --git a/.agents/skills/alpha/old.md b/.agents/skills/alpha/new name.md',
        'similarity index 100%',
        'rename from .agents/skills/alpha/old.md',
        'rename to .agents/skills/alpha/new name.md',
        'diff --git a/.agents/LICENSE b/.agents/LICENSE',
        'deleted file mode 100644',
        '--- a/.agents/LICENSE',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-MIT',
        'diff --git a/.agents/skills/alpha/added.md b/.agents/skills/alpha/added.md',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/.agents/skills/alpha/added.md',
        '@@ -0,0 +1 @@',
        '+# Added',
      ].join('\n')}\n`,
    );

    refreshPstack(root, {});

    expect(readdirSync(join(root, '.agents/skills/alpha')).sort()).toEqual([
      'SKILL.md',
      'added.md',
      'new name.md',
    ]);
    expect(existsSync(join(root, '.agents/LICENSE'))).toBe(false);
  });

  it.each(['.agents', '.agents/skills', '.agents/skills/alpha', '.agents/patches'])(
    'writes nothing when %s is a link',
    (path) => {
      const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
      const outside = join(directory(), 'outside');
      renameSync(join(root, path), outside);
      symlinkSync(outside, join(root, path));
      const alpha = join(root, '.agents/skills/alpha/SKILL.md');

      expect(() => refreshPstack(root, {})).toThrow(`these are links: ${path}.`);
      expect(readFileSync(alpha, 'utf8')).toBe('# Stale alpha\n');
    },
  );

  it('never writes through a link that an earlier patch made', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n'));
    const create = (path: string, mode: string, line: string, end: string): string =>
      `diff --git a/${path} b/${path}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n${end}`;
    write(
      root,
      '.agents/patches/a.patch',
      create('.agents/skills/alpha/up', '120000', '../../..', '\\ No newline at end of file\n'),
    );
    write(
      root,
      '.agents/patches/b.patch',
      create('.agents/skills/alpha/up/escaped.md', '100644', 'escaped', ''),
    );

    expect(() => refreshPstack(root, {})).toThrow(/b\.patch no longer applies/);
    expect(existsSync(join(root, 'escaped.md'))).toBe(false);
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

describe('the merge check on the vendored pstack', () => {
  const upstreamText = '# Alpha\n\nIndent with tabs.\n';
  const alpha = '.agents/skills/alpha/SKILL.md';
  const wordingEdit = stendarEdit
    .replace('Indent with tabs.', 'Indent the way the repository formatter does.')
    .replace('+Indent the way the repository formatter does.', '+Indent as the formatter does.');

  function commit(root: string): string {
    git(root, 'add', '--all');
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'change');
    return git(root, 'rev-parse', 'HEAD');
  }

  function vendored(source = upstream('1.2.3', upstreamText)): string {
    const root = repository(source, stendarEdit);
    write(root, '.agents/patches/wording.patch', wordingEdit);
    write(root, 'README.md', '# Project\n');
    git(root, 'init', '--quiet', '--initial-branch=main');
    refreshPstack(root, {});
    commit(root);
    return root;
  }

  function check(root: string, ...args: string[]) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('refresh-pstack.ts', import.meta.url)), '--verify', ...args],
      { cwd: root, encoding: 'utf8', env: withoutRepositoryEnvironment(process.env) },
    );
    return { status, output: `${stdout}${stderr}` };
  }

  it('passes a finished refresh, also after upstream moved on', () => {
    const source = upstream('1.2.3', upstreamText);
    const root = vendored(source);
    commitUpstream(source, 'pstack/skills/alpha/SKILL.md', '# Alpha, revised\n');

    expect(readFileSync(join(root, alpha), 'utf8')).toContain('Indent as the formatter does.');
    expect(check(root)).toMatchObject({ status: 0 });
    expect(git(root, 'status', '--porcelain')).toBe('');
  });

  it('fails a commit of the tree that a refresh left when a later patch no longer applied', () => {
    const root = vendored();
    write(root, '.agents/patches/wording.patch', wordingEdit.replace('# Alpha', '# Gone'));
    expect(() => refreshPstack(root, {})).toThrow(/wording\.patch no longer applies/);
    expect(readFileSync(join(root, alpha), 'utf8')).toContain('repository formatter');
    write(root, '.agents/patches/wording.patch', wordingEdit);
    commit(root);

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain(alpha);
  });

  it('fails while a patch does not apply', () => {
    const root = vendored();
    write(root, '.agents/patches/wording.patch', wordingEdit.replace('# Alpha', '# Gone'));
    commit(root);

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain('.agents/patches/wording.patch no longer applies');
  });

  it.each([
    ['an edit that no patch records', alpha, '# Alpha\n\nEdited by hand.\n'],
    ['a file that upstream does not have', '.agents/skills/alpha/extra.md', '# Extra\n'],
  ])('fails on %s', (_case, path, content) => {
    const root = vendored();
    write(root, path, content);
    commit(root);

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain(path);
  });

  it('fails when an ignore rule kept an upstream file out of the commit', () => {
    const source = upstream('1.2.3', upstreamText);
    commitUpstream(source, 'pstack/skills/alpha/dist/tool.md', '# Tool\n');
    const root = repository(source, stendarEdit);
    write(root, '.gitignore', 'dist/\n');
    git(root, 'init', '--quiet', '--initial-branch=main');
    refreshPstack(root, {});
    commit(root);
    rmSync(join(root, '.agents/skills/alpha/dist'), { recursive: true });

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain('.agents/skills/alpha/dist/tool.md');
  });

  it('fails a patch that reaches outside the skills, also when its change is committed with it', () => {
    const root = vendored();
    write(root, 'README.md', '# Changed by a patch\n');
    write(root, '.agents/patches/zz-outside.patch', `${git(root, 'diff', '--', 'README.md')}\n`);
    commit(root);

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain('zz-outside.patch names files outside the vendored paths: README.md');
  });

  it('refuses to run over uncommitted work', () => {
    const root = vendored();
    write(root, alpha, '# Unsaved\n');

    const { status, output } = check(root);

    expect(status).toBe(1);
    expect(output).toContain('commit or remove these files first');
    expect(readFileSync(join(root, alpha), 'utf8')).toBe('# Unsaved\n');
  });

  it('runs when anything that decides the vendored files changed since the base', () => {
    const root = vendored();
    const base = git(root, 'rev-parse', 'HEAD');
    const inputs = [
      alpha,
      '.agents/pstack.json',
      '.agents/patches/alpha.patch',
      '.editorconfig',
      '.gitattributes',
      '.github/workflows/ci.yml',
      '.gitignore',
      '.oxfmtrc.json',
      'pnpm-workspace.yaml',
      'scripts/security/git-environment.ts',
      'scripts/skills/refresh-pstack.ts',
    ];

    const skipped = inputs.filter((path) => {
      const present = existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '';
      write(root, path, `${present}\n`);
      commit(root);
      const { output } = check(root, '--since', base, '--repository', '/no/such/upstream');
      git(root, 'reset', '--quiet', '--hard', base);
      return !output.includes('/no/such/upstream');
    });

    expect(skipped).toEqual([]);
  }, 20_000);

  it('skips the refresh only when nothing that decides the vendored files changed', () => {
    const root = vendored();
    write(root, alpha, '# Edited by hand\n');
    const base = commit(root);
    write(root, 'README.md', '# Another project\n');
    commit(root);

    expect(check(root, '--since', base)).toMatchObject({ status: 0 });
    expect(check(root, '--since', `${base}~1`)).toMatchObject({ status: 1 });
  });

  it('never passes for want of a base commit', () => {
    const root = vendored();
    write(root, alpha, '# Edited by hand\n');
    commit(root);

    expect(check(root)).toMatchObject({ status: 1 });
    expect(check(root, '--since')).toMatchObject({ status: 1 });
    expect(check(root, '--since', '')).toMatchObject({ status: 1 });
    expect(check(root, '--since', '1'.repeat(40))).toMatchObject({ status: 1 });
  });

  it('runs on every pull request and merge group, with no filter, condition or tolerated failure', () => {
    const workflow: unknown = load(
      readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'),
    );
    const job = fieldOf(fieldOf(workflow, 'jobs'), 'pull-request-static');
    const steps: unknown = fieldOf(job, 'steps');
    const required = fieldOf(fieldOf(workflow, 'jobs'), 'pull-request-checks');

    expect(fieldOf(fieldOf(workflow, 'on'), 'pull_request')).toEqual({
      types: matching.arrayContaining(['opened', 'synchronize', 'reopened']),
    });
    expect(fieldOf(fieldOf(workflow, 'on'), 'merge_group')).toEqual({
      types: ['checks_requested'],
      branches: ['main'],
    });
    expect(job).toMatchObject({
      name: 'Pull request static checks',
      if: "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
    });
    expect(required).toMatchObject({
      name: 'Pull request checks',
      needs: matching.arrayContaining(['pull-request-static']),
    });
    expect(job).not.toHaveProperty('needs');
    expect(job).not.toHaveProperty('continue-on-error');
    expect(steps).toContainEqual({
      name: 'Refresh the vendored pstack again and check that nothing changes',
      run: 'node scripts/skills/refresh-pstack.ts --verify --since "$TURBO_SCM_BASE"',
    });
  });
});
