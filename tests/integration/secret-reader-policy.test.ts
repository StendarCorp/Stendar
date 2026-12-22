import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'input-policy(secret-through-reader)';

function lintFiles(files: string[]) {
  const result = spawnSync('corepack', ['pnpm', 'lint', ...files], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function lintFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: { 'command.ts': source },
  });
}

describe('integration: CLI secrets read only through the shared secret reader', () => {
  it.each([
    [
      'a read of stdin by descriptor number',
      "import { readSync } from 'node:fs'; export const read = (buffer: Buffer) => readSync(0, buffer);",
    ],
    [
      'a read of a secret descriptor option',
      "import { readSync } from 'node:fs'; export const read = (secretFd: number, buffer: Buffer) => readSync(secretFd, buffer);",
    ],
    [
      'a dynamic import of the secret reader module',
      'export const reader = () => import(`../secret-input.js`);',
    ],
    [
      'a namespaced stat of a key descriptor option',
      "import * as fs from 'node:fs'; export const kind = (options: { keyFd: number }) => fs.fstatSync(options.keyFd);",
    ],
    [
      'a destructured descriptor read',
      "import fs from 'node:fs'; const { readSync } = fs; export const read = (codeFd: number, buffer: Buffer) => readSync(codeFd, buffer);",
    ],
    [
      'a whole-file read of a descriptor',
      "import { readFileSync } from 'node:fs'; export const secret = () => readFileSync(0);",
    ],
    [
      'a stream over a secret descriptor',
      "import { createReadStream } from 'node:fs'; export const stream = (secretFd: number) => createReadStream('', { fd: secretFd });",
    ],
    [
      'a descriptor read of a wrapped channel',
      "import { readSync } from 'node:fs'; export const read = (channel: { fd: number }, buffer: Buffer) => readSync(channel.fd, buffer);",
    ],
    [
      'a renamed descriptor read import',
      "import { readSync as pull } from 'node:fs'; export { pull };",
    ],
    [
      'an aliased descriptor read member',
      "import fs from 'node:fs'; export const pull = fs.readSync;",
    ],
    [
      'a renamed destructured descriptor read',
      "import fs from 'node:fs'; export const { readSync: pull } = fs;",
    ],
    [
      'a socket over a pipe descriptor',
      "import { Socket } from 'node:net'; export const pipe = (secretFd: number) => new Socket({ fd: secretFd });",
    ],
    [
      'a template /dev/fd path',
      'export const path = (secretFd: number) => `/dev/fd/${String(secretFd)}`;',
    ],
    [
      'a read of /dev/stdin',
      "import { readFileSync } from 'node:fs'; export const secret = () => readFileSync('/dev/stdin');",
    ],
    ['a read of a /dev/fd path', "export const path = '/dev/fd/3';"],
    [
      'an import of a low-level secret primitive',
      "import { readBounded } from '../secret-input.js'; export { readBounded };",
    ],
    [
      'a namespace import of the secret reader module',
      "import * as input from '../secret-input.js'; export const reader = input;",
    ],
  ])('rejects %s in a command module', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('names the shared secret reader and refuses suppression as the fix', () => {
    const result = lintFixture(
      "import { readSync } from 'node:fs'; export const read = (secretFd: number, buffer: Buffer) => readSync(secretFd, buffer);",
    );
    expect(result.output).toContain('readCommandSecret');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it.each(['claimCallerDescriptors', 'claimHandedOverDescriptors', 'readOpenedFile'])(
    'refuses %s from the shared descriptor module in a command module',
    (name) => {
      const result = lintFixture(
        `import { ${name} } from '@stendar/control/resources/caller-descriptors'; export { ${name} };`,
      );
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(rule);
      expect(result.output).toContain(
        `an import of ${name} from @stendar/control/resources/caller-descriptors`,
      );
    },
  );

  it('accepts the reader module and the importers its configuration names', () => {
    const result = lintFiles([
      'interfaces/cli/src/integration/secret-input.ts',
      'interfaces/cli/src/integration/curated-connections.ts',
      'interfaces/cli/src/integration/curated-support.ts',
      'interfaces/cli/src/integration/mcp-setup.ts',
      'interfaces/cli/src/integration/register.ts',
    ]);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts the shared reader and the descriptor port in a command module', () => {
    const result = lintFixture(`
      import { readCommandSecret } from '../secret-input.js';
      export { readCommandSecret };
      export const viaPort = (
        runtime: { readFileDescriptor(input: { fd: number; limit: number }): Buffer },
        secretFd: number,
      ) => runtime.readFileDescriptor({ fd: secretFd, limit: 64 });
    `);
    expect(result.status, result.output).toBe(0);
  });
});
