import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDocsPage } from './docs-pages.ts';

const page = readDocsPage('guides/headless-server.md');

const blockWith = (command: string): string => {
  const blocks = [...page.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map(([, body = '']) => body);
  const found = blocks.filter((body) => body.includes(command));
  expect(found).toHaveLength(1);
  return found[0] ?? '';
};

const blank = /^[a-z_]+=$/u;
const sudoStep =
  /^sudo (?:[\w./=-]+|"(?:[\w./-]|\$\{[a-z_]+:\?\})+")(?: (?:[\w./=-]+|"(?:[\w./-]|\$\{[a-z_]+:\?\})+"))*$/u;

const steps = (block: string): readonly string[] =>
  block
    .split('\n')
    .map((line) => line.trim().replace(/ &&$/u, ''))
    .filter((line) => line !== '');

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const run = (
  shell: string,
  block: string,
  options: {
    readonly values?: Readonly<Record<string, string>>;
    readonly failingStep?: number;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
) => {
  expect(steps(block).filter((step) => !blank.test(step) && !sudoStep.test(step))).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), 'stendar-headless-'));
  scratchRoots.push(root);
  const calls = join(root, 'calls');
  writeFileSync(calls, '');
  writeFileSync(
    join(root, 'sudo'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${calls}'`,
      'count=0',
      `while read -r _; do count=$((count + 1)); done < '${calls}'`,
      `[ "$count" != '${String(options.failingStep ?? 0)}' ]`,
      '',
    ].join('\n'),
  );
  chmodSync(join(root, 'sudo'), 0o755);
  const script = Object.entries(options.values ?? {}).reduce(
    (text, [name, value]) => text.replace(new RegExp(`^${name}=$`, 'mu'), `${name}=${value}`),
    block,
  );
  const result = spawnSync(`/bin/${shell}`, ['-c', script], {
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

const documented = [
  {
    title: 'install and set up',
    block: blockWith(' install --system'),
    name: 'version',
    value: '1.2.3',
    calls: ['./stendar-1.2.3/bin/stendar install --system', 'stendar setup --system'],
  },
  {
    title: 'add your own account to the group',
    block: blockWith('usermod'),
    name: 'your_account',
    value: 'person',
    calls: ['usermod -aG stendar-clients person'],
  },
  {
    title: 'create an agent account and set it up',
    block: blockWith('useradd'),
    name: 'agent_account',
    value: 'agent-one',
    calls: [
      'useradd --create-home --shell /bin/bash agent-one',
      'stendar mcp setup claude-code --for-user agent-one',
    ],
  },
] as const;

describe.each(['bash', 'sh'])('the headless server steps in %s', (shell) => {
  it.each(documented)('run nothing to $title until $name has a value', ({ block, name, value }) => {
    const result = run(shell, block, { env: { [name]: value } });

    expect(result.calls).toEqual([]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
  });

  it.each(documented)('$title with the given $name', ({ block, name, value, calls }) => {
    const result = run(shell, block, { values: { [name]: value } });

    expect(result.calls).toEqual(calls);
    expect(result.status).toBe(0);
  });

  it.each(documented)(
    'stop at the first step that fails to $title',
    ({ block, name, value, calls }) => {
      const result = run(shell, block, { values: { [name]: value }, failingStep: 1 });

      expect(result.calls).toEqual(calls.slice(0, 1));
      expect(result.status).not.toBe(0);
    },
  );
});
