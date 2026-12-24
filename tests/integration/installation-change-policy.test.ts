import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { ruleFiles, ruleOwners } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'installation-change-policy(recorded-change)';
const setting = 'installation-change-policy/recorded-change';
const recorder = 'interfaces/cli/src/integration/installation-changes.ts';

function lintSource(source: string, name = 'module.ts') {
  const result = lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: { [name]: source },
  });
  return { ...result, hits: result.output.split(rule).length - 1 };
}

const host =
  'declare const host: { run: (program: string, words: readonly string[]) => Promise<void>; chown: (file: string) => void };';

const changes = [
  ['a file rename', "import { renameSync } from 'node:fs';\nrenameSync('a', 'b');"],
  ['a renamed removal', "import { rmSync as clear } from 'fs';\nclear('a');"],
  ['a removal from fs/promises', "import { rm } from 'node:fs/promises';\nawait rm('a');"],
  ['a made directory', "import { mkdirSync } from 'node:fs';\nmkdirSync('a');"],
  ['a changed mode', "import { chmodSync } from 'node:fs';\nchmodSync('a', 0o600);"],
  ['a file system namespace', "import * as fs from 'node:fs';\nfs.rmSync('a');"],
  ['the default file system import', "import fs from 'node:fs';\nfs.rmSync('a');"],
  ['a dynamic file system import', "export const fs = import('node:' + 'fs');"],
  ['a re-exported write', "export { rmSync } from 'node:fs';"],
  ['a re-export of the whole module', "export * from 'node:fs';"],
  [
    'a replaced state file',
    "import { replaceStateFileSync } from '@stendar/control/resources/state-file';\nexport const write = replaceStateFileSync;",
  ],
  [
    'an opened daemon log',
    "import { openDaemonLog } from '@stendar/client-protocol/installation';\nopenDaemonLog('a');",
  ],
  ['an enabled service', `${host}\nawait host.run('systemctl', ['enable', 'stendar']);`],
  ['a started service', `${host}\nawait host.run('systemctl', ['start', 'stendar']);`],
  ['a new account', `${host}\nawait host.run('useradd', ['stendar']);`],
  [
    'a system command whose words the rule cannot read',
    `${host}\nexport const ask = (words: readonly string[]) => host.run('systemctl', words);`,
  ],
  [
    'a program that the rule cannot read',
    `${host}\nexport const ask = (program: string) => host.run(program, ['--version']);`,
  ],
  ['a changed owner', `${host}\nhost.chown('a');`],
  [
    'a signal to a child',
    "import type { ChildProcess } from 'node:child_process';\nexport const end = (child: ChildProcess) => child.kill('SIGTERM');",
  ],
  [
    'a signal function passed as a value',
    "import type { ChildProcess } from 'node:child_process';\nexport const end = (child: ChildProcess) => [child.kill];",
  ],
] as const;

describe('integration: commands change the installation only through the module that records it', () => {
  it.each(changes)('rejects %s in a command and names that module', (_name, source) => {
    const result = lintSource(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain(recorder);
  });

  it('accepts reads, type imports and questions to the system', () => {
    const result = lintSource(
      [
        "import { existsSync, lstatSync, readFileSync } from 'node:fs';",
        "import { readdir } from 'node:fs/promises';",
        "import type { StateFileSystem } from '@stendar/control/resources/state-file';",
        "import type { rmSync as Remove } from 'node:fs';",
        host,
        "export const facts = [existsSync('a'), lstatSync('a'), readFileSync('a')];",
        "export const names = () => readdir('a');",
        'export type Files = StateFileSystem | typeof Remove;',
        "export const state = () => host.run('systemctl', ['is-active', 'stendar']);",
        "export const version = () => host.run('systemctl', ['--version']);",
        "export const account = () => host.run('getent', ['passwd', 'stendar']);",
        "export const sealing = () => host.run('systemd-creds', ['has-tpm2']);",
        '',
      ].join('\n'),
    );
    expect(result.status, result.output).toBe(0);
  });

  it('covers every source file of the command line program', () => {
    expect(ruleFiles(setting)).toEqual(['interfaces/cli/src/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}']);
  });
});

describe('integration: the installation-change-policy owners list', () => {
  const owners = ruleOwners(setting);

  it('lists the module that records the changes, and no command module', () => {
    const paths = owners.map(({ path }) => path);
    expect(paths).toContain(recorder);
    for (const command of [
      'ceremony',
      'curated',
      'daemon-launch',
      'daemon-occupied',
      'release-install',
      'system-install',
    ]) {
      expect(paths).not.toContain(`interfaces/cli/src/integration/${command}.ts`);
    }
  });

  it.each(owners.map(({ path }) => [path] as const))(
    '%s exists and still changes files',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(readFileSync(absolute, 'utf8'), basename(path));
      expect(result.hits, `${path} no longer needs its place in the owners`).toBeGreaterThan(0);
    },
  );
});
