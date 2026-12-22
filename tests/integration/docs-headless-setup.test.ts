import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDocsPage } from './docs-pages.ts';

const blocks = [
  ...readDocsPage('guides/headless-server.md').matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gmu),
].map(([, indent = '', body = '']) => body.replaceAll(new RegExp(`^${indent}`, 'gmu'), ''));

const blank = /^[a-z_]+=$/u;
const quoted = String.raw`"(?:[\w./@-]|\$\{[a-z_]+:\?\})+"`;
const programStep = new RegExp(
  String.raw`^(?:sudo|stendar) (?:[\w./=-]+|${quoted})(?: (?:[\w./=-]+|${quoted}))*$`,
  'u',
);

const steps = (block: string): readonly string[] =>
  block
    .split('\n')
    .map((line) => line.trim().replace(/ &&$/u, ''))
    .filter((line) => line !== '');

const isKnownStep = (step: string): boolean => blank.test(step) || programStep.test(step);

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const run = (
  shell: string,
  block: string,
  options: {
    readonly failingStep?: number;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) => {
  expect(
    steps(block).filter((step) => !isKnownStep(step.replace(/^([a-z_]+=)[\w.-]+$/u, '$1'))),
  ).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), 'stendar-headless-'));
  scratchRoots.push(root);
  const calls = join(root, 'calls');
  writeFileSync(calls, '');
  const program = (name: string, lines: readonly string[]) => {
    writeFileSync(join(root, name), ['#!/bin/sh', ...lines, ''].join('\n'));
    chmodSync(join(root, name), 0o755);
  };
  for (const name of ['sudo', 'stendar']) {
    program(name, [
      `printf '%s\\n' "${name} $*" >> '${calls}'`,
      'count=0',
      `while read -r _; do count=$((count + 1)); done < '${calls}'`,
      `[ "$count" != '${String(options.failingStep ?? 0)}' ]`,
    ]);
  }
  const result = spawnSync(`/bin/${shell}`, ['-c', block], {
    encoding: 'utf8',
    cwd: root,
    env: { ...options.env, HOME: root, PATH: root },
  });
  return {
    status: result.status,
    stderr: result.stderr,
    calls: readFileSync(calls, 'utf8').split('\n').slice(0, -1),
  };
};

const filledIn = (block: string, values: Readonly<Record<string, string>>): string =>
  Object.entries(values).reduce(
    (text, [name, value]) => text.replace(new RegExp(`^${name}=$`, 'mu'), `${name}=${value}`),
    block,
  );

interface DocumentedBlock {
  readonly title: string;
  readonly values: Readonly<Record<string, string>>;
  readonly calls: readonly string[];
}

const documented: readonly DocumentedBlock[] = [
  {
    title: 'install and set up',
    values: { version: '1.2.3' },
    calls: ['sudo ./stendar-1.2.3/bin/stendar install --system', 'sudo stendar setup --system'],
  },
  {
    title: 'add your own account to the group',
    values: { your_account: 'person' },
    calls: ['sudo usermod -aG stendar-clients person'],
  },
  {
    title: 'create an agent account and set up its client',
    values: { agent_account: 'agent-one' },
    calls: [
      'sudo useradd --create-home --shell /bin/bash agent-one',
      'sudo stendar mcp setup claude-code --for-user agent-one',
    ],
  },
  {
    title: 'set up a client for an account that already exists',
    values: { agent_account: 'agent-two', client: 'codex' },
    calls: ['sudo stendar mcp setup codex --for-user agent-two'],
  },
  {
    title: 'set up a client over SSH',
    values: { agent_account: 'agent-two', server: 'vps.example.com' },
    calls: [
      'sudo stendar mcp setup claude-code --for-user agent-two --watched --ssh agent-two@vps.example.com',
    ],
  },
  {
    title: 'connect Telegram',
    values: {},
    calls: ['stendar messaging telegram connect'],
  },
  {
    title: 'turn on Telegram approvals',
    values: { cap: '25' },
    calls: ['stendar messaging telegram decisions --mode approve-and-reject --cap 25'],
  },
  {
    title: 'uninstall the old build with the new release',
    values: { version: '1.2.4' },
    calls: ['sudo ./stendar-1.2.4/bin/stendar uninstall --system'],
  },
  {
    title: 'uninstall',
    values: {},
    calls: ['sudo stendar uninstall --system'],
  },
];

const moveBlock = blocks.find((block) => block.includes('mv ')) ?? '';
const plainBlocks = blocks.filter((block) => block !== moveBlock);
const cases = documented.map((expected, index) => ({
  ...expected,
  block: plainBlocks[index] ?? '',
}));
const withBlanks = cases.flatMap((given) =>
  Object.keys(given.values).map((name) => ({ ...given, name })),
);
const everyName = [...new Set(withBlanks.map(({ name }) => name))];
const leftover = Object.fromEntries(everyName.map((name) => [name, 'leftover']));

it('lists what every shell block of the headless server guide does', () => {
  expect(moveBlock).not.toBe('');
  expect(plainBlocks).toHaveLength(documented.length);
});

describe.each(['bash', 'sh'])('the headless server blocks in %s', (shell) => {
  it.each(withBlanks)(
    'run nothing to $title until $name has a value of its own',
    ({ block, name, values }) => {
      const others = Object.fromEntries(Object.entries(values).filter(([other]) => other !== name));
      const result = run(shell, filledIn(block, others), { env: leftover });

      expect(result.calls).toEqual([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(name);
    },
  );

  it.each(cases)(
    '$title with the given values, whatever the shell still holds',
    ({ block, values, calls }) => {
      const result = run(shell, filledIn(block, values), { env: leftover });

      expect(result.calls).toEqual(calls);
      expect(result.status).toBe(0);
    },
  );

  it.each(cases)('stop at the first step that fails to $title', ({ block, values, calls }) => {
    const result = run(shell, filledIn(block, values), { failingStep: 1 });

    expect(result.calls).toEqual(calls.slice(0, 1));
    expect(result.status).not.toBe(0);
  });

  it('keep the account of one block out of the next one', () => {
    const [created, existing] = [cases[2], cases[3]];
    const pasted = `${filledIn(created?.block ?? '', created?.values ?? {})}${existing?.block ?? ''}`;

    expect(run(shell, pasted).calls).toEqual(created?.calls);
  });
});

const keptData = [
  '/etc/stendar',
  '/var/lib/stendar',
  '/etc/credstore.encrypted/stendar.unlock-key',
] as const;
const unit = '/etc/systemd/system/stendar.service';
const moveLine =
  /^(?:sudo sh -euc '|'|if (?:\[ -[eL] [^\s;]+ \](?: \|\| )?)+; then|fi|echo "[\w ,.]+" >&2|exit 1|old=old-\$\(date -u \+%Y%m%dT%H%M%SZ\)|for kept in [\w ./-]+; do|mv -Tv "\$kept" "\$kept-\$old"|done)$/u;

const server = (shell: string) => {
  expect(steps(moveBlock).filter((line) => !moveLine.test(line))).toEqual([]);
  expect(new Set(moveBlock.match(/(?<![\w.])\/[\w./-]+/gu))).toEqual(new Set([...keptData, unit]));
  const root = mkdtempSync(join(tmpdir(), 'stendar-headless-'));
  scratchRoots.push(root);
  const programs = join(root, 'programs');
  for (const directory of [
    programs,
    ...['etc/credstore.encrypted', 'etc/systemd/system', 'var/lib'].map((name) => join(root, name)),
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  const program = (name: string, lines: readonly string[]) => {
    writeFileSync(join(programs, name), ['#!/bin/sh', ...lines, ''].join('\n'));
    chmodSync(join(programs, name), 0o755);
  };
  symlinkSync(`/bin/${shell}`, join(programs, 'sh'));
  program('sudo', ['exec "$@"']);
  const plant = (path: string, contents: string) => {
    if (path.endsWith('unlock-key')) writeFileSync(join(root, path), contents);
    else {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, 'marker'), contents);
    }
  };
  const contentsOf = (path: string): string =>
    readFileSync(
      path.includes('unlock-key') ? join(root, path) : join(root, path, 'marker'),
      'utf8',
    );
  return {
    plant,
    remove: (path: string) => {
      rmSync(join(root, path), { recursive: true });
    },
    linkToMissingDisk: (path: string) => {
      symlinkSync('/missing-disk', join(root, path));
    },
    linkTarget: (path: string) => readlinkSync(join(root, path)),
    installUnit: () => {
      writeFileSync(join(root, unit), 'unit');
    },
    move: (options: {
      readonly time?: string;
      readonly refuse?: string;
      readonly stopAfter?: string;
    }) => {
      program('date', [options.time === undefined ? 'exit 1' : `echo ${options.time}`]);
      program('mv', [
        `[ "$#" = 3 ] && [ "$1" = -Tv ] || exit 64`,
        `case "$2:$3" in '${root}'/*:'${root}'/*) ;; *) exit 64 ;; esac`,
        `if [ "$2" = '${root}${options.refuse ?? ' none'}' ]; then echo "mv: refused $2" >&2; exit 1; fi`,
        `if [ -e "$3" ]; then echo "mv: $3 exists" >&2; exit 1; fi`,
        `/bin/mv "$2" "$3" || exit 1`,
        `[ "$2" != '${root}${options.stopAfter ?? ' none'}' ]`,
      ]);
      const script = moveBlock
        .replaceAll('/etc/', `${root}/etc/`)
        .replaceAll('/var/', `${root}/var/`);
      return spawnSync(`/bin/${shell}`, ['-c', script], {
        encoding: 'utf8',
        cwd: root,
        env: { PATH: programs, HOME: root, ...leftover, old: 'leftover', kept: 'leftover' },
      });
    },
    files: (): Readonly<Record<string, string>> =>
      Object.fromEntries(
        ['/etc', '/var/lib', '/etc/credstore.encrypted'].flatMap((directory) =>
          readdirSync(join(root, directory))
            .filter((name) => name.startsWith('stendar'))
            .map((name) => [`${directory}/${name}`, contentsOf(`${directory}/${name}`)]),
        ),
      ),
  };
};

const [first, second] = ['20260102T030405Z', '20260102T040506Z'];
const oldBuild = Object.fromEntries(keptData.map((path) => [path, `old build ${path}`]));
const movedAt = (time: string, paths: readonly string[] = keptData) =>
  Object.fromEntries(paths.map((path) => [`${path}-old-${time}`, `old build ${path}`]));

describe.each(['bash', 'sh'])('moving the old data of the headless server aside in %s', (shell) => {
  const withOldBuild = () => {
    const host = server(shell);
    for (const [path, contents] of Object.entries(oldBuild)) host.plant(path, contents);
    return host;
  };

  it('keeps every file under one new time, and changes nothing when run again', () => {
    const host = withOldBuild();

    expect(host.move({ time: first }).status).toBe(0);
    expect(host.files()).toEqual(movedAt(first));
    expect(host.move({ time: second }).status).toBe(0);
    expect(host.files()).toEqual(movedAt(first));
  });

  it('succeeds without a sealed key, which a passphrase start does not have', () => {
    const host = withOldBuild();
    const [config, state, key] = keptData;
    host.remove(key);

    expect(host.move({ time: first }).status).toBe(0);
    expect(host.files()).toEqual(movedAt(first, [config, state]));
  });

  it('moves a data directory that is a link, even when its disk is away', () => {
    const host = withOldBuild();
    const [, state] = keptData;
    host.remove(state);
    host.linkToMissingDisk(state);

    expect(host.move({ time: first }).status).toBe(0);
    expect(host.linkTarget(`${state}-old-${first}`)).toBe('/missing-disk');
  });

  it.each(keptData.map((path, index) => ({ path, index })))(
    'stops when $path cannot move, and moves the rest when run again',
    ({ path, index }) => {
      const host = withOldBuild();
      const stopped = host.move({ time: first, refuse: path });

      expect(stopped.status).not.toBe(0);
      expect(stopped.stderr).toContain('refused');
      expect(host.files()).toEqual({
        ...movedAt(first, keptData.slice(0, index)),
        ...Object.fromEntries(keptData.slice(index).map((left) => [left, oldBuild[left]])),
      });

      expect(host.move({ time: second }).status).toBe(0);
      expect(host.files()).toEqual({
        ...movedAt(first, keptData.slice(0, index)),
        ...movedAt(second, keptData.slice(index)),
      });
    },
  );

  it.each(keptData.map((path, index) => ({ path, index })))(
    'finishes a run that ended right after it moved $path',
    ({ path, index }) => {
      const host = withOldBuild();

      expect(host.move({ time: first, stopAfter: path }).status).not.toBe(0);
      expect(host.move({ time: second }).status).toBe(0);
      expect(host.files()).toEqual({
        ...movedAt(first, keptData.slice(0, index + 1)),
        ...movedAt(second, keptData.slice(index + 1)),
      });
    },
  );

  it('keeps what an earlier build left beside the new names', () => {
    const host = withOldBuild();
    host.move({ time: first });
    for (const path of keptData) host.plant(path, `next build ${path}`);

    expect(host.move({ time: second }).status).toBe(0);
    expect(host.files()).toEqual({
      ...movedAt(first),
      ...Object.fromEntries(
        keptData.map((path) => [`${path}-old-${second}`, `next build ${path}`]),
      ),
    });
  });

  it('moves nothing while Stendar is installed, such as after the new build is in place', () => {
    const host = withOldBuild();
    host.installUnit();
    const refused = host.move({ time: first });

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('still installed');
    expect(host.files()).toEqual(oldBuild);
  });

  it('moves nothing when it cannot read the time', () => {
    const host = withOldBuild();

    expect(host.move({}).status).not.toBe(0);
    expect(host.files()).toEqual(oldBuild);
  });
});
