import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function lintFiles(files: string[]) {
  const result = spawnSync('corepack', ['pnpm', 'lint', ...files], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function lintFixture(source: string, root = 'interfaces/cli/src/integration') {
  return lintWorkspaceFixture({ parent: root, files: { 'command.ts': source } });
}

describe('integration: CLI terminal input only through the shared helpers', () => {
  it.each([
    ['a process.stdin read', "process.stdin.on('data', () => undefined);"],
    ['a process.stdin TTY probe', 'export const terminal = process.stdin.isTTY === true;'],
    ['a destructured process.stdin', 'export const { stdin } = process;'],
    ['a global process.stdin', 'export const input = globalThis.process.stdin;'],
    ['an aliased process', 'const host = process; export const input = host.stdin;'],
    ['a stdin import', "import { stdin } from 'node:process'; export { stdin };"],
    [
      'a process module import',
      "import host from 'node:process'; export const input = host.stdin;",
    ],
    [
      'a readline import',
      "import { createInterface } from 'node:readline'; export { createInterface };",
    ],
    ['a readline promises import', "export { createInterface } from 'readline/promises';"],
    ['a required readline', "export const lines = require('readline');"],
    ['a dynamic readline import', "export const lines = import('node:readline');"],
    [
      'a setRawMode call',
      'export const raw = (stream: { setRawMode(mode: boolean): void }) => stream.setRawMode(true);',
    ],
    [
      'a destructured setRawMode',
      'export const raw = (stream: { setRawMode(mode: boolean): void }) => { const { setRawMode } = stream; return setRawMode; };',
    ],
    ['a cast process', 'export const input = (process as NodeJS.Process).stdin;'],
    ['a non-null process', 'export const input = process!.stdin;'],
    ['a constant computed key', "const key = 'stdin'; export const input = process[key];"],
    [
      'a process destructured from the global object',
      'const { process: host } = globalThis; export const input = host.stdin;',
    ],
    ['a nested global destructure', 'export const { process: { stdin } } = globalThis;'],
    ['a re-exported stdin', "export { stdin } from 'node:process';"],
    ['an import-equals readline', "import lines = require('readline'); export { lines };"],
    ['a tty ReadStream import', "import { ReadStream } from 'node:tty'; export { ReadStream };"],
    ['a controlling terminal open', "export const path = '/dev/tty';"],
    [
      'a raw consent primitive import',
      "import { readRawTerminalLine } from '../secret-input.js'; export { readRawTerminalLine };",
    ],
    [
      'a process terminal import outside the composition root',
      "import { processSecretInput } from '../secret-input.js'; export { processSecretInput };",
    ],
  ])('rejects %s in a command module', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('input-policy(terminal-through-helper)');
  });

  it('rejects a terminal secret prompt that mints its own type-ahead ruling, and names the marker rule as the fix', () => {
    const result = lintFixture(
      "import { typedAheadRuling } from '../secret-input.js'; export const kept = typedAheadRuling('keep');",
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('input-policy(terminal-through-helper)');
    expect(result.output).toContain('readRuledCommandSecret');
    expect(result.output).toContain('login-passphrase.ts');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('asks for named imports when a command imports the whole terminal helper module', () => {
    const result = lintFixture(
      "import * as input from '../secret-input.js'; export const reader = input;",
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('Found a whole-module import');
    expect(result.output).not.toContain('raw terminal primitive');
  });

  it('names the consent helper and refuses suppression as the fix', () => {
    const result = lintFixture("process.stdin.on('data', () => undefined);");
    expect(result.output).toContain('askConsent or askProtectedLine');
    expect(result.output).toContain('consent-prompt.ts');
    expect(result.output).toContain('a suppression comment is not the fix');
  });

  it('accepts raw-mode reads in the shared terminal helper module and its named importers', () => {
    const result = lintFiles([
      'interfaces/cli/src/integration/secret-input.ts',
      'interfaces/cli/src/integration/consent-prompt.ts',
      'interfaces/cli/src/integration/login-passphrase.ts',
      'interfaces/cli/src/integration/register.ts',
    ]);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts type-only readline imports and the shared consent helper in a command module', () => {
    const result = lintFixture(`
      import type { Interface } from 'node:readline';
      import { askConsent } from '../consent-prompt.js';
      export type Lines = Interface;
      export { askConsent };
    `);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a local process binding and ordinary stdin fields in a command module', () => {
    const result = lintFixture(`
      export function wire(process: { stdin: unknown }) {
        return process.stdin;
      }
      export const runtime = { stdin: 'terminal' };
      export const input = runtime.stdin;
    `);
    expect(result.status, result.output).toBe(0);
  });

  it('leaves process.stdin to the MCP stdio transport outside the CLI', () => {
    const result = lintFixture("process.stdin.on('data', () => undefined);", 'ai/mcp/src');
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('input-policy(terminal-through-helper)');
  });
});

const releaseDeclared =
  "import type { Readable } from 'node:stream'; const pauseOnceNoReaderRemains = (stream: Readable): void => { stream.pause(); };";

describe('integration: CLI terminal reads let the command exit', () => {
  it.each([
    [
      'a removed readable listener',
      'a removed readable listener',
      "export const stop = (stream: Readable, listener: () => void) => { stream.off('readable', listener); };",
    ],
    [
      'a removed readable listener through removeListener',
      'a removed readable listener',
      "export const stop = (stream: Readable, listener: () => void) => { stream.removeListener('readable', listener); };",
    ],
    [
      'every listener removed at once',
      'a removed readable listener',
      'export const stop = (stream: Readable) => { stream.removeAllListeners(); };',
    ],
    [
      'a one-time readable listener',
      'a one-time readable listener',
      "export const next = (stream: Readable, listener: () => void) => { stream.once('readable', listener); };",
    ],
    [
      'a destructured listener removal',
      'a removed readable listener',
      "export const stop = (stream: Readable, listener: () => void) => { const off = stream.off.bind(stream); off('readable', listener); };",
    ],
    [
      'a stream iterator',
      'a stream iterator',
      'export const first = async (stream: Readable) => { const lines = stream.iterator({ destroyOnReturn: false }); await lines.return?.(); };',
    ],
    [
      'a for await loop',
      'a stream iterator',
      'export const first = async (stream: Readable) => { for await (const chunk of stream) return chunk; return undefined; };',
    ],
    [
      'a release called from another function',
      'a removed readable listener',
      "export const later = (stream: Readable) => { pauseOnceNoReaderRemains(stream); }; export const stop = (stream: Readable, listener: () => void) => { stream.off('readable', listener); };",
    ],
    [
      'a release called from a callback inside the function',
      'a removed readable listener',
      "export const stop = (stream: Readable, listener: () => void) => { stream.off('readable', listener); setTimeout(() => pauseOnceNoReaderRemains(stream)); };",
    ],
    [
      'a release called before the listener is removed',
      'a removed readable listener',
      "export const stop = (stream: Readable, listener: () => void) => { pauseOnceNoReaderRemains(stream); stream.off('readable', listener); };",
    ],
  ])('rejects %s without a release later in the same function', (_name, what, source) => {
    const result = lintFixture(`${releaseDeclared} ${source}`);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('input-policy(terminal-reads-released)');
    expect(result.output).toContain(`Found ${what} in a function`);
  });

  it('accepts a removed readable listener released later in the same function', () => {
    const result = lintFixture(`
      ${releaseDeclared}
      export const stop = (stream: Readable, listener: () => void) => {
        stream.off('readable', listener);
        stream.off('end', listener);
        pauseOnceNoReaderRemains(stream);
      };
    `);
    expect(result.status, result.output).toBe(0);
  });
});

function lintNamedFixture(name: string, source: string) {
  return lintWorkspaceFixture({ parent: 'control/src', files: { [name]: source } });
}

describe('integration: regular expressions in source use bounded counted repeats', () => {
  it.each([
    ['a literal', 'export const shape = /[A-Za-z0-9_-]{8,}/u;'],
    ['a constructed expression', "export const shape = new RegExp('[a-z]{30,}', 'u');"],
    ['a called constructor', "export const shape = RegExp('a{2,}');"],
    ['a repeat of an escaped backslash', 'export const shape = /x\\\\{3,}/u;'],
    ['a template literal pattern', 'export const shape = new RegExp(`[a-z]{8,}`, `u`);'],
    [
      'a string constant used as a pattern',
      "const source = '[a-z]{9,}'; export const shape = new RegExp(`^${source}$`, 'u');",
    ],
    [
      'a template with an expression',
      "const tail = 'b'; export const shape = new RegExp(`^x{10,}${tail}$`, 'u');",
    ],
    ['a raw template', 'export const shape = new RegExp(String.raw`\\d{12,}`);'],
    [
      'a template whose minimum count is interpolated',
      "const min = 20; export const shape = new RegExp(`[a-z]{${min},}`, 'u');",
    ],
    [
      'a concatenation whose minimum count is a variable',
      "const min = 20; export const shape = new RegExp('[a-z]{' + min + ',}', 'u');",
    ],
  ])('rejects an open-ended counted repeat in %s', (_name, source) => {
    const result = lintNamedFixture('shapes.ts', source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('input-policy(bounded-regex-repeat)');
    expect(result.output).toContain('a fixed count followed by a star');
  });

  it('accepts a fixed count followed by a star, a bounded range and literal braces', () => {
    const result = lintNamedFixture(
      'shapes.ts',
      'export const shapes = [/[a-z]{8}[a-z]*/u, /a{2,5}/u, /\\{3,\\}/u, /`{3}`*/u];',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('leaves open-ended repeats to test files', () => {
    const result = lintNamedFixture('shapes.test.ts', 'export const shape = /[a-z]{8,}/u;');
    expect(result.output).not.toContain('bounded-regex-repeat');
  });
});

describe('integration: secret input reads every buffered byte', () => {
  const lintSecretInput = (source: string) =>
    lintWorkspaceFixture({
      parent: 'interfaces/cli/src/integration',
      files: { 'secret-input.ts': `import type { Readable } from 'node:stream'; ${source}` },
    });

  it.each([
    ['no size', 'stream.read()'],
    ['an undefined size', 'stream.read(undefined)'],
    ['a void size', 'stream.read(void 0)'],
    ['a literal size', 'stream.read(16)'],
    ['the buffered length as its size', 'stream.read(stream.readableLength)'],
    ['a variable size', 'stream.read(limit)'],
  ])('rejects a read with %s outside the reader that wipes every chunk', (_size, read) => {
    const result = lintSecretInput(
      `export const take = (stream: Readable, limit: number): unknown => ${read};`,
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('input-policy(whole-buffer-reads)');
    expect(result.output).toContain('readEveryBufferedByte');
  });

  it('accepts a read with no size inside the reader that wipes every chunk', () => {
    const result = lintSecretInput(
      'export const readEveryBufferedByte = (stream: Readable): unknown => stream.read();',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a read of no bytes, which leaves every buffered chunk in place', () => {
    const result = lintSecretInput(
      'export const wake = (stream: Readable): unknown => stream.read(0);',
    );
    expect(result.status, result.output).toBe(0);
  });
});
