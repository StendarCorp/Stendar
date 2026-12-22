import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { posixCommand, posixWords } from '@stendar/control/contracts/shell-words';
import { afterEach, describe, expect, it } from 'vitest';

import { setupAgainFor } from '../src/integration/ceremony.js';
import { advisedCommands, documentTexts, sourceTexts } from './advised-commands.js';
import { treeSnapshot } from './file-tree.js';

const repository = fileURLToPath(new URL('../../..', import.meta.url));
const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));
const shells = ['bash', 'sh'] as const;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scratch = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-pasted-'));
  roots.push(root);
  const [programs, home, work] = ['programs', 'home', 'work folder'].map((name) => {
    const directory = path.join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    return directory;
  });
  if (programs === undefined || home === undefined || work === undefined) throw new Error(root);
  return { root, programs, home, work };
};

type Scratch = ReturnType<typeof scratch>;

const program = (directory: string, name: string, body: string): void => {
  const file = path.join(directory, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

const pasted = (shell: string, line: string, { home, programs, work }: Scratch) =>
  spawnSync(shell, ['-c', line], {
    cwd: work,
    encoding: 'utf8',
    env: {
      HOME: home,
      PATH: `${programs}:/usr/bin:/bin`,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(home, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(home, 'state'),
    },
  });

const plantFilesNamedInside = (line: string, work: string): void => {
  for (const name of new Set(line.match(/[A-Za-z][A-Za-z_-]*/gu))) {
    writeFileSync(path.join(work, name), 'already here');
  }
};

const advisedLines = (): readonly string[] => {
  const sources = globSync('{ai,apps,control,features,interfaces}/**/src/**/*.ts', {
    cwd: repository,
    exclude: (name) => name === 'node_modules' || name === 'dist',
  }).flatMap((file) => sourceTexts(file, readFileSync(path.join(repository, file), 'utf8')));
  const documents = globSync('{docs/src/content/docs/**/*.md,README.md,interfaces/cli/README.md}', {
    cwd: repository,
  }).flatMap((file) => documentTexts(readFileSync(path.join(repository, file), 'utf8')));
  return [
    ...new Set(
      [...sources, ...documents]
        .flatMap(({ text, shell }) => advisedCommands(text, shell))
        .filter(({ kind, written }) => kind !== 'bare' && !/[\u0001`]/u.test(written))
        .map(({ written }) => written),
    ),
  ];
};

describe('an advised command pasted without an edit', () => {
  it.each(shells)(
    'reaches stendar in %s with every word and leaves the folder alone, even beside files named like its words',
    (shell) => {
      const lines = advisedLines();
      const place = scratch();
      program(place.programs, 'stendar', 'printf "%s\\0" "$@"');

      const changed = lines.filter((line) => {
        const work = path.join(place.work, String(lines.indexOf(line)));
        mkdirSync(work);
        plantFilesNamedInside(line, work);
        const before = treeSnapshot(work);
        const ran = pasted(shell, line, { ...place, work });
        const after = treeSnapshot(work);
        const split = posixWords(line);
        const received = ran.stdout.split('\0').slice(0, -1);
        const reached =
          split.kind === 'unsupported' || isDeepStrictEqual(received, split.words.slice(1));
        return !reached || !isDeepStrictEqual(after, before);
      });

      expect(lines.length).toBeGreaterThan(100);
      expect(changed).toEqual([]);
    },
    60_000,
  );
});

describe.each(shells)('the built CLI, given an advised command unedited in %s', (shell) => {
  const place = () => {
    const made = scratch();
    program(made.programs, 'stendar', `exec ${posixCommand([process.execPath, builtCli])} "$@"`);
    return made;
  };

  it.each([
    [
      setupAgainFor('user', {
        route: 'global',
        recoveryCodes: 'decline',
        unlockSource: undefined,
        secretFd: 3,
        unlockSecretFd: 4,
        automation: true,
      }).setup,
      '--unlock-secret-fd',
    ],
    ['stendar connections fulfill REQUEST_ID --key-name KEY_NAME --key-fd KEY_FD', '--key-fd'],
    ['stendar doctor --secret-fd FD', '--secret-fd'],
    ['stendar credential revoke CREDENTIAL_ID --secret-fd FD', '--secret-fd'],
    ['stendar support-bundle ./support-bundle.json --secret-fd FD', '--secret-fd'],
    [
      'stendar recover --receipt --human owner --attempt attempt-1 --client-key-fd CLIENT_KEY_FD',
      '--client-key-fd',
    ],
    ['stendar owner select --code-fd CODE_FD', '--code-fd'],
    ['stendar owner select --state-proof --code-fd CODE_FD', '--code-fd must be'],
    ['stendar mcp setup CLIENT', 'CLIENT'],
    ['stendar mcp remote add NAME', 'NAME'],
    [
      'stendar mcp remote add grok-bot --allowed-host stendar-host.TAILNET_NAME.ts.net',
      '--allowed-host',
    ],
    ['stendar emergency resume --scope SCOPE', '--scope'],
  ])('refuses %s, names %s and writes nothing', (line, named) => {
    const made = place();
    plantFilesNamedInside(line, made.work);
    const before = treeSnapshot(made.root);

    const ran = pasted(shell, line, made);

    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain(named);
    expect(treeSnapshot(made.root)).toEqual(before);
  });

  it.each([
    ['stendar support-bundle ./support-bundle.json', 'support-bundle.json'],
    [
      posixCommand(['stendar', 'support-bundle', './my support bundle.json']),
      'my support bundle.json',
    ],
  ])('runs %s once, then refuses to replace the file it wrote', (line, file) => {
    const made = place();

    const first = pasted(shell, line, made);
    const written = treeSnapshot(made.work);
    const second = pasted(shell, line, made);

    expect(first.status).toBe(0);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(new RegExp(`^${file}: \\{`, 'u'));
    expect(second.status).toBe(2);
    expect(treeSnapshot(made.work)).toEqual(written);
  });
});
