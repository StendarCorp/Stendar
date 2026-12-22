import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDocsPage } from './docs-pages.ts';

const blocks = [
  ...readDocsPage('guides/headless-server.md').matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gmu),
].map(([, indent = '', body = '']) => body.replaceAll(new RegExp(`^${indent}`, 'gmu'), ''));

const now = '20260102T030405Z';
const timestamp = 'old=old-$(date -u +%Y%m%dT%H%M%SZ)';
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

const isKnownStep = (step: string): boolean =>
  blank.test(step) || step === timestamp || programStep.test(step);

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const run = (
  shell: string,
  block: string,
  options: {
    readonly failingStep?: number;
    readonly clockWorks?: boolean;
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
  program('date', [options.clockWorks === false ? 'exit 1' : `echo ${now}`]);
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
    values: { agent_account: 'agent-two' },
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
    title: 'uninstall the old build',
    values: {},
    calls: ['sudo stendar uninstall --system'],
  },
  {
    title: 'move the old data aside',
    values: {},
    calls: [
      `sudo mv -T /etc/stendar /etc/stendar-old-${now}`,
      `sudo mv -T /var/lib/stendar /var/lib/stendar-old-${now}`,
      `sudo mv -T /etc/credstore.encrypted/stendar.unlock-key /etc/credstore.encrypted/stendar.unlock-key-old-${now}`,
    ],
  },
  {
    title: 'uninstall',
    values: {},
    calls: ['sudo stendar uninstall --system'],
  },
];

const cases = documented.map((expected, index) => ({ ...expected, block: blocks[index] ?? '' }));
const withBlanks = cases.flatMap((given) =>
  Object.keys(given.values).map((name) => ({ ...given, name })),
);
const everyName = [...new Set(withBlanks.map(({ name }) => name)), 'old'];
const leftover = Object.fromEntries(everyName.map((name) => [name, 'leftover']));

it('lists what every shell block of the headless server guide does', () => {
  expect(blocks).toHaveLength(documented.length);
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

  it('move nothing when the suffix has no time in it', () => {
    const block = blocks.find((body) => body.includes(timestamp)) ?? '';
    const result = run(shell, block, { clockWorks: false, env: leftover });

    expect(result.calls).toEqual([]);
    expect(result.status).not.toBe(0);
  });
});
