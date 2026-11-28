import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const helper = (name: string): string =>
  `import { ${name} } from '@stendar/control/contracts/shell-words';\n`;

function lintSource(rule: string, source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'shell-command-fixture-'));
  try {
    const file = join(directory, 'module.ts');
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    return {
      status: result.status,
      output,
      hits: output.split(`shell-command-policy(${rule})`).length - 1,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const rejected = [
  [
    'one-quoting-helper',
    'a POSIX quoting rule written by hand',
    "export const word = (value: string): string => `'${value.replaceAll(\"'\", \"'\\\\''\")}'`;\n",
  ],
  [
    'one-quoting-helper',
    'a PowerShell quoting rule written by hand',
    "export const word = (value: string): string =>\n  `'${value.replaceAll(/['\\u2018\\u2019]/gu, (quote) => `${quote}${quote}`)}'`;\n",
  ],
  [
    'one-quoting-helper',
    'quotes doubled with a split and a join',
    "export const word = (value: string): string => `'${value.split(\"'\").join(\"''\")}'`;\n",
  ],
  [
    'one-command-splitter',
    'a command split at each space',
    "export const args = (command: string): string[] => command.split(' ').slice(1);\n",
  ],
  [
    'one-command-splitter',
    'a command split at runs of blanks',
    'export const args = (command: string): string[] => command.trim().split(/\\s+/u);\n',
  ],
  [
    'one-command-splitter',
    'a package script split at each space',
    "export const args = (scripts: Record<string, string>): string[] => (scripts.test ?? '').split(' ');\n",
  ],
  [
    'no-command-concatenation',
    'a value placed in a command built from a template',
    'export const decideCommand = (id: string): string => `stendar proposals decide ${id}`;\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in a command built from joined words',
    "export const fulfill = (id: string): string => {\n  const command = ['stendar', 'connections', 'fulfill', id].join(' ');\n  return command;\n};\n",
  ],
  [
    'no-command-concatenation',
    'a value placed in a command built with a plus',
    "export const show = (id: string): string => {\n  const command = 'stendar requests show ' + id;\n  return command;\n};\n",
  ],
  [
    'no-command-concatenation',
    'a value placed in a command that a named function returns',
    'export function resumeCommand(scope: string): string {\n  return `stendar emergency resume --scope ${scope}`;\n}\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in a command property',
    'export const step = (id: string) => ({ command: `stendar actions show ${id}` });\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in one of a list of commands',
    'export const steps = (scope: string) => ({ commands: [`stendar emergency resume --scope ${scope}`] });\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in a command that a message advises after a colon',
    'export const revoke = (id: string): string => `Revoke it with: stendar credential revoke ${id}`;\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in a command that a message advises in a code span',
    'export const check = (id: string): string => `Run \\`stendar actions show ${id}\\` to see it.`;\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in a command that a message tells the reader to run',
    'export const again = (verb: string): string => `Run sudo stendar mcp remote ${verb} again.`;\n',
  ],
  [
    'no-command-concatenation',
    'a value placed in program words joined at blanks',
    "export const recover = (id: string): string => ['stendar', 'operation-recover', id].join(' ');\n",
  ],
] as const;

const accepted = [
  [
    'one-quoting-helper',
    'a quote written as an XML entity',
    "export const xml = (value: string): string => value.replaceAll(\"'\", '&apos;');\n",
  ],
  [
    'one-quoting-helper',
    'an expected command line that holds a quoted quote',
    "export const expected = \"stendar setup 'a'\\\\''b'\";\n",
  ],
  [
    'one-command-splitter',
    'a path split at each slash',
    "export const parts = (command: string): string[] => command.split('/');\n",
  ],
  [
    'one-command-splitter',
    'a sentence split at each space',
    "export const words = (sentence: string): string[] => sentence.split(' ');\n",
  ],
  [
    'no-command-concatenation',
    'a command built from its words',
    `${helper('posixCommand')}export const decideCommand = (id: string): string =>\n  posixCommand(['stendar', 'proposals', 'decide', id]);\n`,
  ],
  [
    'no-command-concatenation',
    'a value quoted into a command',
    `${helper('posixWord')}export const decideCommand = (id: string): string => \`stendar proposals decide \${posixWord(id)}\`;\n`,
  ],
  [
    'no-command-concatenation',
    'a list of diagnostics that a function named for a command returns',
    'export const assessCommand = (status: number): string[] => [`stendar install exited ${String(status)}`];\n',
  ],
  [
    'no-command-concatenation',
    'a diagnostic that names a command',
    'export const failure = (status: number): string => `stendar install exited ${String(status)}`;\n',
  ],
  [
    'no-command-concatenation',
    'a value quoted into a command that a message advises',
    `${helper('posixWord')}export const revoke = (id: string): string =>\n  \`Revoke it with: stendar credential revoke \${posixWord(id)}\`;\n`,
  ],
  [
    'no-command-concatenation',
    'a value in a sentence after an advised command ends',
    'export const done = (id: string): string => `Run stendar status. Request ${id} is pending.`;\n',
  ],
] as const;

describe('integration: shell commands are quoted and split only by the shell words helper', () => {
  it.each(rejected)('%s rejects %s', (rule, _name, source) => {
    const result = lintSource(rule, source);
    expect(result.status, result.output).not.toBe(0);
    expect(result.hits, result.output).toBe(1);
  });

  it.each(accepted)('%s accepts %s', (rule, _name, source) => {
    const result = lintSource(rule, source);
    expect(result.status, result.output).toBe(0);
    expect(result.hits, result.output).toBe(0);
  });
});
