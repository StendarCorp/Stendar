import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readDocsPage } from './docs-pages.ts';

const page = readDocsPage('guides/headless-server.md');

const sectionBlocks = (heading: string): readonly string[] => {
  const section = page.slice(page.indexOf(`\n## ${heading}\n`) + 1).split('\n## ')[0] ?? '';
  return [...section.matchAll(/^```sh\n([\s\S]*?)^```$/gmu)].map(([, body = '']) => body);
};

const [installBlock = ''] = sectionBlocks('Install and set up');
const accountBlocks = sectionBlocks('Give each agent its own account');
const [newAccountBlock = '', existingAccountBlock = ''] = accountBlocks;
const [sshBlock = ''] = sectionBlocks('Approve from a computer you watch, over SSH');

const documented = [
  {
    title: 'install and set up',
    block: installBlock,
    values: { version: '1.2.3' },
    calls: [
      ['./stendar-1.2.3/bin/stendar', 'install', '--system'],
      ['stendar', 'setup', '--system'],
    ],
  },
  {
    title: 'create an agent account and set up its client',
    block: newAccountBlock,
    values: { agent_account: 'agent-one' },
    calls: [
      ['useradd', '--create-home', '--shell', '/bin/bash', 'agent-one'],
      ['stendar', 'mcp', 'setup', 'claude-code', '--for-user', 'agent-one'],
    ],
  },
  {
    title: 'set up a client for an account that already exists',
    block: existingAccountBlock,
    values: { agent_account: 'agent-two', client: 'codex' },
    calls: [['stendar', 'mcp', 'setup', 'codex', '--for-user', 'agent-two']],
  },
  {
    block: sshBlock,
    calls: [
      [
        'stendar',
        'mcp',
        'setup',
        'claude-code',
        '--for-user',
        'agent-three',
        '--watched',
        '--ssh',
        'agent-three@server.example',
      ],
    ],
    title: 'set up a watched client over SSH',
    values: { agent_account: 'agent-three', host: 'server.example' },
  },
] as const;

const blanks = documented.flatMap((given) =>
  Object.keys(given.values).map((name) => ({ ...given, name })),
);
const leftover = Object.fromEntries(blanks.map(({ name }) => [name, 'leftover']));

const assignment = /^[a-z_]+=[\w.-]*$/u;
const quoted = String.raw`"(?:[\w./@-]|\$\{[a-z_]+:\?\})+"`;
const sudoStep = new RegExp(
  String.raw`^sudo (?:[\w./=-]+|${quoted})(?: (?:[\w./=-]+|${quoted}))*$`,
  'u',
);

const steps = (block: string): readonly string[] =>
  block
    .split('\n')
    .map((line) => line.trim().replace(/ &&$/u, ''))
    .filter((line) => line !== '');

const filledIn = (block: string, values: Readonly<Record<string, string>>): string =>
  Object.entries(values).reduce(
    (text, [name, value]) =>
      text.replace(new RegExp(`^ *${name}=(?= &&$|$)`, 'mu'), `${name}=${value}`),
    block,
  );

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const run = (shell: string, block: string, failingStep = 0, readOnly?: string) => {
  expect(steps(block).filter((step) => !assignment.test(step) && !sudoStep.test(step))).toEqual([]);
  const root = mkdtempSync(join(tmpdir(), "stendar-headless-'-"));
  scratchRoots.push(root);
  const calls = join(root, 'calls');
  writeFileSync(calls, '');
  writeFileSync(
    join(root, 'sudo'),
    [
      '#!/bin/sh',
      `printf '%s\\000' "$@" >> calls`,
      `printf '\\n' >> calls`,
      'count=0',
      'while read -r _; do count=$((count + 1)); done < calls',
      `[ "$count" != '${String(failingStep)}' ]`,
      '',
    ].join('\n'),
  );
  chmodSync(join(root, 'sudo'), 0o755);
  const script = readOnly ? `readonly ${readOnly}\n${block}` : block;
  const result = spawnSync(`/bin/${shell}`, ['-c', script], {
    encoding: 'utf8',
    cwd: root,
    env: { ...leftover, HOME: root, PATH: root },
  });
  return {
    status: result.status,
    stderr: result.stderr,
    calls: readFileSync(calls, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => line.split('\0').slice(0, -1)),
  };
};

describe.each(['bash', 'sh'])('the headless server setup steps in %s', (shell) => {
  it.each(blanks)(
    'run nothing to $title until $name has a value of its own',
    ({ block, values, name }) => {
      const others = Object.fromEntries(Object.entries(values).filter(([other]) => other !== name));
      const result = run(shell, filledIn(block, others));

      expect(result.calls).toEqual([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(name);
    },
  );

  it.each(blanks)(
    'stop before trying to $title when $name is read-only',
    ({ block, values, name }) => {
      const result = run(shell, filledIn(block, values), 0, name);

      expect(result.calls).toEqual([]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(name);
    },
  );

  it.each(documented)('$title with the given values', ({ block, values, calls }) => {
    const result = run(shell, filledIn(block, values));

    expect(result.calls).toEqual(calls);
    expect(result.status).toBe(0);
  });

  it.each(documented)('stop at the first step that fails to $title', ({ block, values, calls }) => {
    const result = run(shell, filledIn(block, values), 1);

    expect(result.calls).toEqual(calls.slice(0, 1));
    expect(result.status).not.toBe(0);
  });

  it('keep the account of one block out of the next one', () => {
    const created = documented[1];
    const pasted = `${filledIn(created.block, created.values)}${existingAccountBlock}`;

    expect(run(shell, pasted).calls).toEqual(created.calls);
  });
});
