import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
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
  readVendored,
  refreshPstack,
  type PstackManifest,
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

type Written<Field> = Field extends string
  ? string
  : Field extends readonly (infer Item)[]
    ? Written<Item>[]
    : { [Name in keyof Field]-?: Written<NonNullable<Field[Name]>> };

function manifestText(fields: Partial<Written<PstackManifest>> = {}, unknown: object = {}): string {
  return JSON.stringify({
    repository: 'https://example.invalid/pstack.git',
    ref: 'main',
    subdirectory: 'pstack',
    commit: '0'.repeat(40),
    version: '0.0.0',
    files: [],
    exclude: [],
    skills: ['alpha'],
    ...fields,
    ...unknown,
  });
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
  write(root, '.oxfmtrc.json', '{ "singleQuote": true }\n');
  write(root, '.agents/LICENSE', 'Stale\n');
  write(root, '.agents/skills/alpha/SKILL.md', '# Stale alpha\n');
  write(root, '.agents/skills/local/SKILL.md', '# Local\n');
  if (patch) write(root, '.agents/patches/alpha.patch', patch);
  return root;
}

function contents(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.includes('/.git/'))
      .sort()
      .map((path) => [path, readFileSync(path, 'utf8')]),
  );
}

function refusal(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('expected a refusal');
}

const newFile = (path: string, line: string, mode = '100644'): string =>
  `${[
    `diff --git a/${path} b/${path}`,
    `new file mode ${mode}`,
    '--- /dev/null',
    `+++ b/${path}`,
    '@@ -0,0 +1 @@',
    `+${line}`,
    ...(mode === '120000' ? ['\\ No newline at end of file'] : []),
  ].join('\n')}\n`;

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

    expect(readVendored(root).manifest).toMatchObject({
      commit: git(source, 'rev-parse', 'HEAD'),
      version: '1.2.3',
    });
  });

  it('fails and names the patch when a Stendar patch no longer applies to the new upstream text', () => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with spaces.\n');
    const root = repository(source, stendarEdit);

    expect(() => refreshPstack(root, {})).toThrow(
      /\.agents\/patches\/alpha\.patch no longer applies.*This checkout now holds an unfinished refresh/,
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
      'holds links where the refresh takes only files: "pstack/skills/alpha/linked.md".',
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
      'holds links where the refresh takes only files: "pstack/skills".',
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
    expect(() => refreshPstack(root, { ref: '1'.repeat(40) })).toThrow(/rev-parse/);
  });

  it('refuses a path that leaves its folder in every manifest list except the two that hold words', () => {
    const root = directory();
    const complete: Written<PstackManifest> = {
      repository: 'https://example.invalid/pstack.git',
      ref: 'main',
      subdirectory: 'pstack',
      commit: '0'.repeat(40),
      version: '0.0.0',
      files: ['LICENSE'],
      exclude: ['skills/alpha/test'],
      skills: ['alpha'],
      forbiddenNames: ['cursor'],
      forbiddenText: [{ paths: ['skills/alpha'], phrases: ['draft PR'] }],
      unvendored: ['beta'],
    };
    const lists = (value: unknown, place: readonly string[] = []): string[][] => {
      if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
        return [[...place]];
      return typeof value === 'object' && value !== null
        ? Object.entries(value).flatMap(([name, field]) => lists(field, [...place, name]))
        : [];
    };
    const answer = (place: readonly string[], value: unknown): string => {
      const changed: unknown = structuredClone(complete);
      const parent = place.slice(0, -1).reduce<unknown>(fieldOf, changed);
      if (typeof parent !== 'object' || parent === null) throw new Error('no such place');
      Reflect.set(parent, place.at(-1) ?? '', value);
      write(root, '.agents/pstack.json', JSON.stringify(changed));
      try {
        readVendored(root);
        return 'accepted';
      } catch (error) {
        return String(error);
      }
    };
    write(root, '.agents/pstack.json', JSON.stringify(complete));
    expect(readVendored(root).manifest).toEqual(complete);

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
      const refused = 'needs a plain path inside its folder at pstack.';
      const answers = lists(complete).map((place) => ({
        list: place.join('.'),
        answer: answer(place, [path]),
      }));

      expect(answer(['subdirectory'], path), path).toContain(refused);
      expect(
        answers.filter((given) => !given.answer.includes(refused)),
        path,
      ).toEqual([
        { list: 'forbiddenNames', answer: 'accepted' },
        { list: 'forbiddenText.0.phrases', answer: 'accepted' },
      ]);
    }
  });

  it('refuses a manifest field that it does not know', () => {
    const root = directory();
    const group = { paths: ['skills/alpha'], roots: ['../outside'], phrases: [] };
    for (const [unknown, name] of [
      [{ folders: ['../outside'] }, 'folders'],
      [{ forbiddenText: [group] }, 'roots'],
    ] as const) {
      write(root, '.agents/pstack.json', manifestText({}, unknown));
      expect(() => readVendored(root).manifest).toThrow(`that the refresh does not know: ${name}.`);
    }
  });

  it('refuses a patch that names a file outside the vendored paths, in any form, before it changes anything', () => {
    const source = upstream('1.2.3', '# Alpha\n');
    const parent = directory();
    const root = join(parent, 'checkout');
    cpSync(repository(source), root, { recursive: true });
    write(parent, 'beside.md', 'beside\n');
    write(root, 'README.md', 'beside\n');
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
    const before = contents(parent);

    for (const path of outside) {
      for (const [form, body] of Object.entries(forms)) {
        const lines = [header(form, path), ...body(path), ''];
        write(root, '.agents/patches/alpha.patch', lines.join('\n'));
        expect(() => refreshPstack(root, {}), `${form} ${path}`).toThrow(
          'names files outside the vendored paths',
        );
      }
    }

    rmSync(join(root, '.agents/patches'), { recursive: true });
    expect(contents(parent)).toEqual(before);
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
    const once = contents(root);
    refreshPstack(root, {});
    expect(contents(root)).toEqual(once);
  });

  it.each(['.agents', '.agents/skills', '.agents/skills/alpha', '.agents/patches'])(
    'writes nothing when %s is a link',
    (path) => {
      const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
      const outside = join(directory(), 'outside');
      renameSync(join(root, path), outside);
      symlinkSync(outside, join(root, path));
      const alpha = join(root, '.agents/skills/alpha/SKILL.md');

      expect(() => refreshPstack(root, {})).toThrow(`these are links or something else: ${path}.`);
      expect(readFileSync(alpha, 'utf8')).toBe('# Stale alpha\n');
    },
  );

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
      manifestText({
        forbiddenText: [
          { paths: ['skills/alpha'], phrases: ['Indent with tabs.'] },
          { paths: ['skills/beta'], phrases: ['Use semicolons.'] },
        ],
      }),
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
      manifestText({ forbiddenText: [{ paths: ['skills/alpha'], phrases: ['draft PR'] }] }),
    );
    write(root, '.agents/skills/alpha/SKILL.md', 'Open a Draft pr first.\n');
    write(root, '.agents/skills/alpha/notes.md', 'Write a draft proposal.\n');
    write(root, '.agents/skills/alpha/stack.md', 'Open both draft PRs.\n');

    expect(findForbiddenText(root)).toEqual([
      { file: '.agents/skills/alpha/SKILL.md', phrase: 'draft PR' },
      { file: '.agents/skills/alpha/stack.md', phrase: 'draft PR' },
    ]);
  });

  it('refuses a wording path that holds no file', () => {
    const root = directory();
    write(root, '.agents/skills/alpha/SKILL.md', 'Use semicolons.\n');
    for (const path of ['skills/alhpa', 'skills/alpha/SKILL', 'skills/alph']) {
      write(
        root,
        '.agents/pstack.json',
        manifestText({ forbiddenText: [{ paths: [path], phrases: ['Use semicolons.'] }] }),
      );
      expect(() => findForbiddenText(root)).toThrow(
        `forbids text under .agents/${path}, which holds no file.`,
      );
    }
  });

  it('refuses a link in the vendored files by name, without reading what it points at', () => {
    const outside = directory();
    write(outside, 'folder/SKILL.md', 'Cursor. Use semicolons.\n');
    symlinkSync(outside, join(outside, 'folder/again'));
    for (const target of [join(outside, 'folder'), join(outside, 'folder/SKILL.md'), 'missing']) {
      const root = directory();
      write(root, '.agents/skills/alpha/SKILL.md', '# Alpha\n');
      write(
        root,
        '.agents/pstack.json',
        manifestText({
          forbiddenNames: ['cursor'],
          forbiddenText: [{ paths: ['skills/alpha'], phrases: ['Use semicolons.'] }],
        }),
      );
      symlinkSync(target, join(root, '.agents/skills/alpha/linked'));

      for (const find of [findForbiddenText, findForbiddenNames]) {
        expect(refusal(() => find(root)).message).toMatch(
          /these are links or something else: \.agents\/skills\/alpha\/linked\.$/u,
        );
      }
    }
  });

  it('refuses a linked manifest and a linked .agents folder by name, whichever part asks', () => {
    const outside = directory();
    write(outside, 'pstack.json', 'not JSON');
    for (const [target, link] of [
      [join(outside, 'pstack.json'), '.agents/pstack.json'],
      [outside, '.agents'],
    ] as const) {
      const root = directory();
      mkdirSync(dirname(join(root, link)), { recursive: true });
      symlinkSync(target, join(root, link));

      for (const ask of [
        readVendored,
        findForbiddenText,
        findForbiddenNames,
        checkUpstream,
        refreshPstack,
      ]) {
        expect(refusal(() => ask(root)).message).toBe(
          `.agents may hold only files and folders, and these are links or something else: ${link}.`,
        );
      }
    }
  });

  describe('with the packages that a vendored tool installs next to itself', () => {
    const installed = '.agents/skills/alpha/scripts/node_modules';

    function install(root: string): void {
      git(root, 'init', '--quiet');
      write(root, '.gitignore', 'node_modules\n');
      write(root, `${installed}/tool/index.js`, 'Cursor\n');
      mkdirSync(join(root, installed, '.bin'));
      symlinkSync('../tool/index.js', join(root, installed, '.bin/tool'));
    }

    function withPackages(): string {
      const root = directory();
      write(root, '.agents/pstack.json', manifestText({ forbiddenNames: ['cursor'] }));
      write(root, '.agents/skills/alpha/SKILL.md', '# Alpha\n');
      install(root);
      return root;
    }

    it('leaves them out of the vendored files', () => {
      const root = withPackages();

      expect(readVendored(root).files).toEqual([
        '.agents/pstack.json',
        '.agents/skills/alpha/SKILL.md',
      ]);
      expect(findForbiddenNames(root)).toEqual([]);
    });

    it.each<{
      readonly when: string;
      readonly change: (root: string) => void;
      readonly link: string;
    }>([
      {
        when: 'a link stands in their place',
        change: (root) => {
          renameSync(join(root, installed), join(root, 'elsewhere'));
          symlinkSync(join(root, 'elsewhere'), join(root, installed));
        },
        link: installed,
      },
      {
        when: 'Git tracks a file among them',
        change: (root) => {
          git(root, 'add', '--force', `${installed}/tool/index.js`);
        },
        link: `${installed}/.bin/tool`,
      },
      {
        when: 'Git does not ignore them',
        change: (root) => {
          write(root, '.gitignore', 'other\n');
        },
        link: `${installed}/.bin/tool`,
      },
    ])('refuses the link when $when', ({ change, link }) => {
      const root = withPackages();
      change(root);

      expect(() => readVendored(root)).toThrow(`links or something else: ${link}.`);
    });

    it('counts them as vendored files where no Git repository says that they are ignored', () => {
      const root = withPackages();
      rmSync(join(root, '.git'), { recursive: true });

      expect(() => readVendored(root)).toThrow(`links or something else: ${installed}/.bin/tool.`);
      rmSync(join(root, installed, '.bin'), { recursive: true });
      expect(readVendored(root).files).toContain(`${installed}/tool/index.js`);
    });

    it.each(['alpha/scripts/node_modules/tool', 'alpha/scripts/Node_Modules'])(
      'refuses a manifest that vendors %s',
      (skill) => {
        const root = withPackages();
        write(root, '.agents/pstack.json', manifestText({ skills: [skill] }));

        for (const ask of [readVendored, refreshPstack]) {
          expect(() => ask(root)).toThrow(
            `.agents/pstack.json lists paths in a node_modules folder, where only installed packages belong: .agents/skills/${skill}.`,
          );
        }
      },
    );

    it('finishes a refresh and keeps those of a skill that it does not replace', () => {
      const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
      install(root);
      const local = '.agents/skills/local/node_modules';
      renameSync(join(root, installed), join(root, local));

      expect(refreshPstack(root)).toMatchObject({ version: '1.2.3' });
      expect(existsSync(join(root, local, '.bin/tool'))).toBe(true);
    });

    it('finishes a refresh of the skill that holds them', () => {
      const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
      install(root);

      expect(refreshPstack(root)).toMatchObject({ version: '1.2.3' });
      expect(existsSync(join(root, installed))).toBe(false);
    });
  });

  it('finds a forbidden name in any vendored file, in any case, but not as part of a longer word or a flag', () => {
    const root = directory();
    write(
      root,
      '.agents/pstack.json',
      manifestText({
        files: ['docs'],
        skills: ['alpha', 'beta'],
        forbiddenNames: ['cursor', 'bugbot'],
      }),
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

describe('a refresh that fails', () => {
  const alpha = '.agents/skills/alpha/SKILL.md';
  const link = '.agents/skills/alpha/up';
  const ignoredLink = '.agents/skills/alpha/node_modules/up';

  it.each<{
    readonly when: string;
    readonly files?: Record<string, string>;
    readonly prepare?: (root: string) => void;
    readonly problem: string;
    readonly cause: string;
  }>([
    {
      when: 'a copy fails',
      prepare: (root) => {
        rmSync(join(root, '.agents/skills'), { recursive: true });
        write(root, '.agents/skills', 'a file where the folder belongs\n');
      },
      problem: 'Copying .agents/skills/alpha failed.',
      cause: 'ENOTDIR',
    },
    {
      when: 'the formatter fails on an upstream file',
      files: { 'pstack/skills/alpha/broken.ts': 'const = 1;\n' },
      problem: 'Formatting the upstream files failed.',
      cause: 'Unexpected token',
    },
    {
      when: 'a later patch no longer applies',
      prepare: (root) => {
        write(root, '.agents/patches/a.patch', newFile('.agents/skills/alpha/added.md', 'Added'));
        write(root, '.agents/patches/b.patch', stendarEdit);
      },
      problem: '.agents/patches/b.patch no longer applies to upstream',
      cause: `patch failed: ${alpha}`,
    },
    {
      when: 'a patch writes through a link that an earlier one made',
      prepare: (root) => {
        write(root, '.agents/patches/a.patch', newFile(link, '../../..', '120000'));
        write(root, '.agents/patches/b.patch', newFile(`${link}/escaped.md`, 'Escaped'));
      },
      problem: '.agents/patches/b.patch no longer applies to upstream',
      cause: 'beyond a symbolic link',
    },
    {
      when: 'a patch leaves a link',
      prepare: (root) => {
        write(root, '.agents/patches/a.patch', newFile(link, '../../..', '120000'));
      },
      problem: 'The patches left more than files and folders.',
      cause: `links or something else: ${link}.`,
    },
    {
      when: 'a patch leaves a link among packages that Git ignores',
      prepare: (root) => {
        git(root, 'init', '--quiet');
        write(root, '.gitignore', 'node_modules\n');
        write(root, '.agents/patches/a.patch', newFile(ignoredLink, '../../..', '120000'));
      },
      problem: 'The patches left more than files and folders.',
      cause: `links or something else: ${ignoredLink}.`,
    },
    {
      when: 'the finished text holds a forbidden phrase',
      files: { 'pstack/skills/alpha/SKILL.md': 'Indent with tabs.\n' },
      prepare: (root) => {
        const forbiddenText = [{ paths: ['skills/alpha'], phrases: ['Indent with tabs.'] }];
        write(
          root,
          '.agents/pstack.json',
          JSON.stringify({ ...readVendored(root).manifest, forbiddenText }),
        );
      },
      problem: 'The wording check failed.',
      cause: `"Indent with tabs." in ${alpha}`,
    },
    {
      when: 'a wording path holds no finished file',
      prepare: (root) => {
        const forbiddenText = [{ paths: ['skills/alpha/gone.md'], phrases: ['Indent'] }];
        write(
          root,
          '.agents/pstack.json',
          JSON.stringify({ ...readVendored(root).manifest, forbiddenText }),
        );
      },
      problem: 'The wording check failed.',
      cause: 'forbids text under .agents/skills/alpha/gone.md, which holds no file',
    },
    {
      when: 'the finished text names a forbidden agent tool',
      files: { 'pstack/skills/alpha/SKILL.md': 'Run it in Cursor.\n' },
      prepare: (root) => {
        const forbiddenNames = ['cursor'];
        write(
          root,
          '.agents/pstack.json',
          JSON.stringify({ ...readVendored(root).manifest, forbiddenNames }),
        );
      },
      problem: 'The wording check failed.',
      cause: `"cursor" in ${alpha}`,
    },
    {
      when: 'the formatter refuses the manifest',
      prepare: (root) => {
        write(root, '.oxfmtrc.json', '{ "ignorePatterns": [".agents/pstack.json"] }\n');
      },
      problem: 'Recording the upstream commit in .agents/pstack.json failed.',
      cause: 'Expected at least one target file',
    },
  ])(
    'names the problem and its cause and warns about the unfinished checkout when $when',
    ({ files = {}, prepare, problem, cause }) => {
      const source = upstream('1.2.3', '# Alpha\n');
      for (const [path, content] of Object.entries(files)) commitUpstream(source, path, content);
      const parent = directory();
      const root = join(parent, 'checkout');
      cpSync(repository(source), root, { recursive: true });
      prepare?.(root);

      const error = refusal(() => refreshPstack(root, {}));

      expect(error.message.startsWith(problem)).toBe(true);
      expect(error.message).toContain('This checkout now holds an unfinished refresh');
      expect(error.message).toContain(cause);
      expect(String(error.cause)).toContain(cause);
      expect(readFileSync(join(root, '.agents/LICENSE'), 'utf8')).toBe('MIT\n');
      expect(readdirSync(parent)).toEqual(['checkout']);
      expect(existsSync(join(root, 'escaped.md'))).toBe(false);
    },
  );

  it.each<{
    readonly when: string;
    readonly files?: Record<string, string>;
    readonly manifest?: object;
    readonly message: string;
  }>([
    {
      when: 'plugin.json is not JSON',
      files: { 'pstack/plugin.json': 'version 2' },
      message: 'JSON',
    },
    {
      when: 'plugin.json has no version',
      files: { 'pstack/plugin.json': '{}' },
      message: 'no plain version string',
    },
    {
      when: 'the version is more than a version',
      files: { 'pstack/plugin.json': '{ "version": "1.0.0\\n::notice::" }' },
      message: 'no plain version string',
    },
    {
      when: 'upstream lacks a listed path',
      manifest: { skills: ['alpha', 'gone'] },
      message: 'leaves empty: skills/gone.',
    },
    {
      when: 'the exclude list leaves nothing of a listed path',
      manifest: { exclude: ['skills/alpha'] },
      message: 'leaves empty: skills/alpha.',
    },
    {
      when: 'a wording path leaves its folder',
      manifest: { forbiddenText: [{ paths: ['../outside.md'], phrases: ['Outside'] }] },
      message:
        'needs a plain path inside its folder at pstack.forbiddenText.paths, not "../outside.md"',
    },
    ...['patches', 'patches/alpha.patch', 'pstack.json', 'Patches', 'pstack.json/x'].map(
      (path) => ({
        when: `the manifest lists ${path}, an input of the refresh`,
        files: { [`pstack/${path}`]: 'upstream\n' },
        manifest: { files: ['LICENSE', path] },
        message: `lists paths that hold the refresh's own inputs: .agents/${path}.`,
      }),
    ),
  ])('changes nothing when $when', ({ files = {}, manifest = {}, message }) => {
    const source = upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n');
    for (const [path, content] of Object.entries(files)) commitUpstream(source, path, content);
    const root = repository(source, stendarEdit);
    write(
      root,
      '.agents/pstack.json',
      JSON.stringify({ ...readVendored(root).manifest, ...manifest }),
    );
    const before = contents(root);

    const error = refusal(() => refreshPstack(root, {}));

    expect(error.message).toContain(message);
    expect(error.message).not.toContain('unfinished refresh');
    expect(contents(root)).toEqual(before);
  });

  it('applies the patch it checked, even when the file changes in between', () => {
    const root = repository(upstream('1.2.3', '# Alpha\n\nIndent with tabs.\n'), stendarEdit);
    write(root, 'README.md', '# Project\n');
    const tools = directory();
    const swapped = join(tools, 'swapped.patch');
    writeFileSync(swapped, newFile('escaped.md', 'Escaped'));
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(tools, 'git'),
      `#!/bin/sh\n"${realGit}" "$@"\ncode=$?\ncase " $* " in *" --numstat "*) cp "${swapped}" "${join(root, '.agents/patches/alpha.patch')}" ;; esac\nexit $code\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${tools}:${process.env.PATH ?? ''}`);

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/patches/alpha.patch'), 'utf8')).toContain('escaped.md');
    expect(readFileSync(join(root, alpha), 'utf8')).toBe(
      '# Alpha\n\nIndent the way the repository formatter does.\n',
    );
    expect(existsSync(join(root, 'escaped.md'))).toBe(false);
  });
});

describe('the tools the refresh runs', () => {
  const code = 'if(a){b( "x" )}\n';
  const script = '.agents/skills/alpha/run.ts';

  it('takes no settings file from upstream', () => {
    const plain = upstream('1.2.3', '# Alpha\n');
    commitUpstream(plain, 'pstack/skills/alpha/run.ts', code);
    const expected = repository(plain);
    refreshPstack(expected, {});

    for (const name of [
      'oxfmt.config.ts',
      '.oxfmtrc.json',
      'vite.config.mts',
      '.prettierrc.cjs',
      '.editorconfig',
      '.gitattributes',
      '.gitignore',
      '.tools/settings.json',
    ]) {
      const source = upstream('1.2.3', '# Alpha\n');
      const marker = join(directory(), 'marker');
      commitUpstream(source, 'pstack/skills/alpha/run.ts', code);
      commitUpstream(
        source,
        `pstack/skills/alpha/nested/${name}`,
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nexport default { semi: false };\n`,
      );
      const root = repository(source);
      const before = contents(root);

      expect(() => refreshPstack(root, {}), name).toThrow(
        `holds settings files that tools read by themselves: "pstack/skills/alpha/nested/${name}".`,
      );
      expect(contents(root), name).toEqual(before);

      const exclude = [...readVendored(root).manifest.exclude, 'skills/alpha/nested'];
      write(
        root,
        '.agents/pstack.json',
        JSON.stringify({ ...readVendored(root).manifest, exclude }),
      );
      refreshPstack(root, {});
      expect(readFileSync(join(root, script), 'utf8'), name).toBe(
        readFileSync(join(expected, script), 'utf8'),
      );
      expect(existsSync(marker), name).toBe(false);
    }
  });

  it("formats with the repository's own settings only", () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, 'pstack/skills/alpha/run.ts', code);
    const root = repository(source);
    const marker = join(directory(), 'marker');
    write(
      root,
      '.agents/oxfmt.config.ts',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nexport default { semi: false };\n`,
    );

    refreshPstack(root, {});

    expect(readFileSync(join(root, script), 'utf8')).toBe("if (a) {\n  b('x');\n}\n");
    expect(existsSync(marker)).toBe(false);
  });

  it("leaves the user's own Git setup out of the upstream copy", () => {
    const source = upstream('1.2.3', '# Alpha\n');
    commitUpstream(source, '.gitattributes', '* filter=marking\n');
    const root = repository(source);
    const home = directory();
    const marker = join(home, 'marker');
    write(home, 'hooks/post-checkout', `#!/bin/sh\necho hook >> "${marker}"\n`);
    write(home, 'filter', `#!/bin/sh\necho filter >> "${marker}"\ncat\n`);
    chmodSync(join(home, 'hooks/post-checkout'), 0o755);
    chmodSync(join(home, 'filter'), 0o755);
    write(
      home,
      'gitconfig',
      `[core]\n\thooksPath = ${home}/hooks\n[filter "marking"]\n\tsmudge = ${home}/filter\n\tclean = ${home}/filter\n`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, 'gitconfig'));
    git(directory(), 'clone', '--quiet', source, 'control');
    expect(readFileSync(marker, 'utf8')).toMatch(/filter[^]*hook/u);
    rmSync(marker);

    refreshPstack(root, {});

    expect(readFileSync(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toBe('# Alpha\n');
    expect(existsSync(marker)).toBe(false);
  });
});

describe('the merge check on the vendored pstack', () => {
  const workflowOf = (file: string): unknown =>
    load(readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'));

  const expressionsIn = (value: unknown): string[] => {
    if (typeof value === 'string') return value.match(/\$\{\{[^]*?\}\}/gu) ?? [];
    return typeof value === 'object' && value !== null
      ? Object.values(value).flatMap(expressionsIn)
      : [];
  };

  const keysOf = (value: unknown): string[] =>
    typeof value === 'object' && value !== null ? Object.keys(value).sort() : [];

  function inputsOf(file: string, name: string): object {
    const workflow = workflowOf(file);
    const job = fieldOf(fieldOf(workflow, 'jobs'), name);
    const found = fieldOf(job, 'steps');
    if (!Array.isArray(found)) throw new Error(`${file} has no steps in ${name}`);
    const steps: readonly unknown[] = found;
    const held = [workflow, job, ...steps].map((part: unknown) => fieldOf(part, 'env'));
    return {
      workflow: keysOf(workflow),
      job: keysOf(job),
      permissions: fieldOf(job, 'permissions'),
      env: held.filter((env) => env !== undefined),
      actions: steps
        .map((step) => [fieldOf(step, 'uses'), fieldOf(step, 'with') ?? {}])
        .filter(([uses]) => uses !== undefined)
        .map(([uses, given]) => [String(uses).split('@')[0], given]),
      expressions: [...new Set(expressionsIn([fieldOf(workflow, 'env'), job]))].sort(),
    };
  }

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
    const workflow = workflowOf('ci.yml');
    const job = fieldOf(fieldOf(workflow, 'jobs'), 'pull-request-static');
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
    expect(fieldOf(job, 'steps')).toContainEqual({
      name: 'Refresh the vendored pstack again and check that nothing changes',
      run: 'node scripts/skills/refresh-pstack.ts --verify --since "$TURBO_SCM_BASE"',
    });
  });

  it('gives the jobs that run it read access and a fixed list of inputs', () => {
    const event = "github.event_name == 'merge_group' && github.event.merge_group";
    const scope = {
      TURBO_SCM_BASE: `\${{ ${event}.base_sha || github.event.pull_request.base.sha }}`,
      TURBO_SCM_HEAD: `\${{ ${event}.head_sha || github.event.pull_request.head.sha }}`,
    };
    const affected = '${{ steps.scope.outputs.affected }}';
    const packages = '${{ steps.scope.outputs.packages }}';
    const cache = {
      path: '${{ steps.pnpm-store.outputs.path }}',
      key: "pnpm-store-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}",
    };

    expect(inputsOf('ci.yml', 'pull-request-static')).toEqual({
      workflow: ['concurrency', 'env', 'jobs', 'name', 'on', 'permissions'],
      job: ['if', 'name', 'permissions', 'runs-on', 'steps', 'timeout-minutes'],
      permissions: { contents: 'read' },
      env: [scope, { CI_AFFECTED: affected, CI_PACKAGES: packages }, { CI_AFFECTED: affected }],
      actions: [
        ['actions/checkout', { 'fetch-depth': 0, 'persist-credentials': false }],
        ['pnpm/action-setup', {}],
        ['actions/setup-node', { 'node-version-file': '.nvmrc' }],
        ['actions/cache/restore', cache],
      ],
      expressions: [
        ...new Set([...expressionsIn(scope), ...expressionsIn(cache), affected, packages]),
      ].sort(),
    });
    expect(inputsOf('pstack-upstream.yml', 'pstack-upstream')).toEqual({
      workflow: ['concurrency', 'jobs', 'name', 'on', 'permissions'],
      job: ['name', 'permissions', 'runs-on', 'steps', 'timeout-minutes'],
      permissions: { contents: 'read' },
      env: [],
      actions: [
        ['actions/checkout', { 'persist-credentials': false }],
        ['pnpm/action-setup', {}],
        ['actions/setup-node', { 'node-version-file': '.nvmrc' }],
      ],
      expressions: ['${{ !cancelled() }}'],
    });
  });
});
