import { describe, expect, it } from 'vitest';

import { lintWorkspaceCases, lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'entry-point-policy(import-meta-main)';

const entrySource = (source: string, imports = '') =>
  `${imports}import { realpathSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nexport const tools = [realpathSync, pathToFileURL];\n${source}\nexport const run = (): void => undefined;\n`;

const lintEntry = (parent: string, source: string) =>
  lintWorkspaceFixture({ parent, files: { 'entry.ts': entrySource(source) } });

const refusedForms: readonly (readonly [string, string, string?])[] = [
  ['the invoked path read by index', 'export const second = process.argv[1];'],
  ['the arguments from the invoked path on', 'export const rest = process.argv.slice(1);'],
  [
    'a slice with a computed start',
    'const start = 1;\nexport const rest = process.argv.slice(start);',
  ],
  ['a slice started from the end', 'export const rest = process.argv.slice(-1);'],
  ['a slice with an end as well as a start', 'export const rest = process.argv.slice(2, 4);'],
  ['a slice with no start', 'export const all = process.argv.slice();'],
  [
    'an element read with a computed index',
    'const index = 2;\nexport const value = process.argv[index];',
  ],
  ['an element read with a string index', "export const value = process.argv['2'];"],
  ['a method other than slice', 'export const value = process.argv.at(2);'],
  ['the whole argument array', 'export const all = process.argv;'],
  [
    'argv on another object',
    'const other = { list: [] };\nexport const rest = other.argv.slice(2);',
  ],
  [
    'the slice method passed as a value',
    'const wrap = (start: number, method: unknown) => [start, method];\nexport const pair = wrap(2, process.argv.slice);',
  ],
  ['the slice method called with new', 'export const rest = new process.argv.slice(2);'],
  ['a computed key named argv', 'export const rest = process[argv].slice(2);'],
  ['argv on a call result', 'export const rest = process.argv.slice(2).argv;'],
  [
    'argv on another object named like process',
    'export const rest = globalThis.process.argv.slice(2);',
  ],
  [
    'argv imported from node:process',
    'if (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
    "import { argv } from 'node:process';\n",
  ],
  [
    'argv imported under another name',
    'export const arguments_ = commandLine.slice(2);',
    "import { argv as commandLine } from 'process';\n",
  ],
  ['argv passed on from node:process', "export { argv } from 'node:process';"],
  ['argv taken by destructuring', 'const { argv: all } = process;\nexport const second = all[1];'],
  ['argv read with a string key', "export const second = process['argv'][1];"],
  ['argv read with a template key', 'export const second = process[`argv`][1];'],
  ['argv read with Reflect.get', "export const second = Reflect.get(process, 'argv')[1];"],
  [
    'argv through the global object of the global object',
    'export const second = globalThis.globalThis.process.argv[1];',
  ],
  [
    'argv under a declared process type',
    'declare const process: { readonly argv: readonly string[] };\nexport const second = process.argv[1];',
  ],
  [
    'argv under a type named process',
    'type process = string;\nexport const second = globalThis.process.argv[1];\nexport type Name = process;',
  ],
  ['argv after valueOf', 'export const second = process.valueOf().argv[1];'],
  [
    'argv on the default export of a namespace import',
    'export const second = nodeProcess.default.argv[1];',
    "import * as nodeProcess from 'node:process';\n",
  ],
  [
    'argv on a module loaded with getBuiltinModule',
    "export const second = getBuiltinModule('node:process').argv[1];",
    "import { getBuiltinModule } from 'node:process';\n",
  ],
  [
    'argv on a cast global object',
    'export const second = (globalThis as unknown as { process: { argv: string[] } }).process.argv[1];',
  ],
  ['argv on an element read with with', "export const second = process.argv.with(2, 'x')[1];"],
  ['a write to process.argv', "process.argv = ['node', 'entry'];"],
  ['a parameter named argv', 'export const second = (argv: readonly string[]) => argv[1];'],
  [
    'an argv property of another object',
    "const options = { argv: ['node', 'entry'] };\nexport const second = options.argv[1];",
  ],
  ['an argv key written as a string', "export const options = { 'argv': [] };"],
  [
    'an argv member of a type',
    'export interface Options {\n  readonly argv: readonly string[];\n}',
  ],
];

const allowedForms: readonly (readonly [string, string])[] = [
  [
    'the arguments after the entry path',
    'const [base] = process.argv.slice(2);\nexport const head = base;',
  ],
  ['one argument after the entry path', 'export const mode = process.argv[2];'],
  ['operands after a mode flag', 'export const operands = process.argv.slice(3);'],
  ['the argument count', 'export const count = process.argv.length;'],
  ['the arguments read with optional chaining', 'export const rest = process?.argv?.slice(2);'],
  ['other properties of process', 'process.exitCode = 1;\nexport const home = process.env.HOME;'],
  ['process kept in a variable', 'const current = process;\nexport const home = current.env.HOME;'],
  ['the node options of process', 'export const options = process.execArgv;'],
  ['the original program name', 'export const program = process.argv0;'],
  ['names that contain argv', 'const argvUse = 1;\nexport const parsedArgv = argvUse;'],
  ['a sentence that mentions argv', "export const note = 'process.argv holds the invoked path';"],
  [
    'a dynamic import of node:process',
    "const loaded = await import('node:process');\nexport const home = loaded.default.env.HOME;",
  ],
  [
    'a dynamic import of a file URL from node:url',
    "export const loaded = await import(pathToFileURL('entry.ts').href);",
  ],
];

describe('integration: a script decides that it is the entry point with import.meta.main', () => {
  it.each([
    [
      'a module URL compared with the invoked path',
      'scripts/ci',
      'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();',
    ],
    [
      'a real path compared with the invoked path',
      'scripts/security',
      'const invoked = process.argv[1];\nif (invoked && import.meta.url === pathToFileURL(realpathSync(invoked)).href) run();',
    ],
    [
      'the invoked path read with at',
      'formal',
      'if (import.meta.url === pathToFileURL(String(process.argv.at(1))).href) run();',
    ],
    [
      'the invoked path taken by destructuring',
      'scripts/skills',
      'const [, invoked] = process.argv;\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
    ],
  ])('rejects %s', (_name, parent, source) => {
    const result = lintEntry(parent, source);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts import.meta.main and reads of the arguments after the entry path', () => {
    const result = lintEntry(
      'scripts/ci',
      'const [base] = process.argv.slice(2);\nif (import.meta.main && base !== process.argv[2]) run();',
    );

    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: the entry point rule refuses the name argv outside plain reads of the arguments', () => {
  let batch: ReturnType<typeof lintWorkspaceCases> | undefined;
  const sources = [
    ...refusedForms.map(([, source, imports]) => entrySource(source, imports)),
    ...allowedForms.map(([, source]) => entrySource(source)),
  ];
  const lintAll = () => (batch ??= lintWorkspaceCases('scripts/ci', 'entry.ts', sources));

  it.each(refusedForms.map(([name], index) => [name, index] as const))(
    'rejects %s',
    (_name, index) => {
      expect(lintAll().errors[index], lintAll().output).toContain(rule);
    },
  );

  it.each(allowedForms.map(([name], index) => [name, refusedForms.length + index] as const))(
    'allows %s',
    (_name, index) => {
      expect(lintAll().errors[index], lintAll().output).not.toContain(rule);
    },
  );
});
