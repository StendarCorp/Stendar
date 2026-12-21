import { describe, expect, it } from 'vitest';

import { lintWorkspaceCases, lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'entry-point-policy(import-meta-main)';

const entrySource = (source: string, imports = '') =>
  `${imports}import { realpathSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nexport const tools = [realpathSync, pathToFileURL];\n${source}\nexport const run = (): void => undefined;\n`;

const lintEntry = (parent: string, source: string) =>
  lintWorkspaceFixture({ parent, files: { 'entry.ts': entrySource(source) } });

const invokedPathForms: readonly (readonly [string, string, string?])[] = [
  [
    'argv imported from node:process',
    'if (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
    "import { argv } from 'node:process';\n",
  ],
  [
    'the default export of node:process',
    'if (import.meta.url === pathToFileURL(String(nodeProcess.argv[1])).href) run();',
    "import nodeProcess from 'node:process';\n",
  ],
  [
    'process reached through globalThis',
    'if (import.meta.url === pathToFileURL(String(globalThis.process.argv[1])).href) run();',
  ],
  [
    'argv held in a constant',
    'const args = process.argv;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'a slice that starts at the invoked path, destructured',
    'const [invoked] = process.argv.slice(1);\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
  ],
  [
    'a slice that starts at the invoked path, indexed',
    'if (import.meta.url === pathToFileURL(String(process.argv.slice(1)[0])).href) run();',
  ],
  [
    'a string index',
    "if (import.meta.url === pathToFileURL(String(process.argv['1'])).href) run();",
  ],
  [
    'argv read with a computed name',
    "if (import.meta.url === pathToFileURL(String(process['argv'][1])).href) run();",
  ],
  [
    'an assignment that destructures argv',
    'let invoked: string | undefined;\n[, invoked] = process.argv;\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
  ],
  [
    'an object pattern with the index as its key',
    'const { 1: invoked } = process.argv;\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
  ],
  [
    'argv destructured from process',
    'const { argv } = process;\nif (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
  ],
  [
    'argv destructured from process under another name',
    'const { argv: args } = process;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'a pattern nested inside argv destructured from process',
    'const { argv: [, entry] } = process;\nif (import.meta.url === pathToFileURL(String(entry)).href) run();',
  ],
  [
    'argv destructured from globalThis.process and read with at',
    'const { argv } = globalThis.process;\nif (import.meta.url === pathToFileURL(String(argv.at(1))).href) run();',
  ],
  [
    'argv destructured from process with a default',
    'const { argv = [] } = process;\nif (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
  ],
  [
    'a pattern with a default nested inside argv destructured from process',
    'const { argv: [, entry] = [] } = process;\nif (import.meta.url === pathToFileURL(String(entry)).href) run();',
  ],
  [
    'a binding assigned argv after its declaration',
    'let args: readonly string[];\nargs = process.argv;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'a binding assigned argv by destructuring process',
    'let argv: readonly string[];\n({ argv } = process);\nif (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
  ],
  [
    'argv passed through three constants',
    'const first = process.argv;\nconst second = first;\nconst third = second;\nif (import.meta.url === pathToFileURL(String(third[1])).href) run();',
  ],
  [
    'destructured argv passed through two constants',
    'const { argv } = process;\nconst first = argv;\nconst second = first;\nif (import.meta.url === pathToFileURL(String(second.at(1))).href) run();',
  ],
  [
    'argv read before the binding is overwritten',
    "let { argv } = process;\nconst invoked = argv[1];\nargv = ['node', 'tool'];\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();",
  ],
  [
    'argv that only a branch may overwrite',
    'let args: readonly string[] = process.argv;\nif (args.length > 4) args = [];\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'argv destructured from process and then overwritten',
    "let { argv } = process;\nargv = ['node', 'tool'];\nexport const second = argv[1];",
  ],
  [
    'argv sliced in place after two constants',
    'const first = process.argv;\nconst second = first;\nlet args: readonly string[] = second;\nargs = args.slice(1);\nif (import.meta.url === pathToFileURL(String(args[0])).href) run();',
  ],
  [
    'a function that reads a constant declared after it',
    'export const check = (): boolean => import.meta.url === pathToFileURL(String(args[1])).href;\nconst args = process.argv;',
  ],
  [
    'a class field that reads a constant declared after it',
    'class Entry {\n  readonly invoked = args[1];\n}\nconst args = process.argv;\nexport const make = (): Entry => new Entry();',
  ],
  [
    'an entry-path slice kept in a reassignable binding',
    'let args: readonly string[] = process.argv.slice(1);\nif (args.length > 4) args = [];\nif (import.meta.url === pathToFileURL(String(args[0])).href) run();',
  ],
  [
    'a rest element kept in a reassignable binding',
    'let [, ...rest] = process.argv;\nif (rest.length > 4) rest = [];\nif (import.meta.url === pathToFileURL(String(rest[0])).href) run();',
  ],
  [
    'argv with a default kept in a reassignable binding',
    'let { argv = [] } = process;\nif (argv.length > 4) argv = [];\nif (import.meta.url === pathToFileURL(String(argv[1])).href) run();',
  ],
  [
    'argv put in a binding by a logical assignment',
    'let args: readonly string[] | undefined;\nargs ??= process.argv;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'argv as the default of a destructured constant',
    'const options: { args?: readonly string[] } = {};\nconst { args = process.argv } = options;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'argv as the default of a reassignable binding',
    'const options: { args?: readonly string[] } = {};\nlet { args = process.argv } = options;\nif (args.length > 4) args = [];\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'argv as the default of a parameter',
    'export const check = (args: readonly string[] = process.argv): boolean =>\n  import.meta.url === pathToFileURL(String(args[1])).href;',
  ],
  [
    'argv assigned through a type assertion',
    'let target: unknown = [];\n(target as string[]) = process.argv;\nif (import.meta.url === pathToFileURL(String((target as string[])[1])).href) run();',
  ],
  [
    'a slice that ends after the entry path',
    'let head: readonly string[] = process.argv.slice(0, 2);\nif (head.length > 4) head = [];\nif (import.meta.url === pathToFileURL(String(head[1])).href) run();',
  ],
  [
    'two slices that start at the entry path',
    'let tail: readonly string[] = process.argv.slice(0).slice(1);\nif (tail.length > 4) tail = [];\nif (import.meta.url === pathToFileURL(String(tail[0])).href) run();',
  ],
  [
    'an index held in a numeric constant',
    'const entryIndex = 1;\nif (import.meta.url === pathToFileURL(String(process.argv[entryIndex])).href) run();',
  ],
  [
    'the rest of argv after the program',
    'const [, ...rest] = process.argv;\nif (import.meta.url === pathToFileURL(String(rest[0])).href) run();',
  ],
];

const unrelatedForms: readonly (readonly [string, string])[] = [
  [
    'a local object named process',
    "const process = { argv: ['node', 'entry'] };\nexport const second = process.argv[1];",
  ],
  ['a parameter named argv', 'export const second = (argv: readonly string[]) => argv[1];'],
  [
    'argv destructured from a local object',
    "const options = { argv: ['node', 'entry'] };\nconst { argv } = options;\nexport const second = argv[1];",
  ],
  [
    'a slice past the entry path kept in a binding that is reassigned',
    'let rest = process.argv.slice(2);\nrest = rest.slice(1);\nexport const second = rest[1];',
  ],
  [
    'a local array that a branch reassigns',
    "let local: readonly string[] = ['node', 'tool'];\nif (local.length > 4) local = ['node', 'other'];\nexport const second = local[1];",
  ],
  [
    'argv with a default destructured from a local object',
    'const options: { argv?: readonly string[] } = {};\nconst { argv = [] } = options;\nexport const second = argv[1];',
  ],
  [
    'a local array passed through three constants',
    "const first = ['node', 'tool'];\nconst second = first;\nconst third = second;\nexport const entry = third[1];",
  ],
  [
    'argv kept in a constant and read past the entry path',
    'const args = process.argv;\nexport const tail = args[2];',
  ],
  [
    'a slice of the executable alone in a reassignable binding',
    'let executable = process.argv.slice(0, 1);\nexecutable = [...executable];\nexport const node = executable[0];',
  ],
  [
    'an empty slice in a reassignable binding',
    'let none = process.argv.slice(1, 1);\nnone = [...none];\nexport const count = none.length;',
  ],
  [
    'two slices that start past the entry path',
    'let rest = process.argv.slice(1).slice(1);\nrest = rest.slice(1);\nexport const first = rest[0];',
  ],
  [
    'a rest element past the entry path in a reassignable binding',
    'let [, , ...rest] = process.argv;\nrest = rest.slice(1);\nexport const first = rest[0];',
  ],
  [
    'a logical assignment of a slice past the entry path',
    'let rest: readonly string[] | undefined;\nrest ??= process.argv.slice(2);\nexport const first = rest[0];',
  ],
  [
    'a parameter whose default is a local array',
    "export const second = (args: readonly string[] = ['node', 'tool']): string | undefined => args[1];",
  ],
  [
    'an index constant past the entry path',
    'const baseIndex = 2;\nexport const base = process.argv[baseIndex];',
  ],
  [
    'the arguments after the entry path',
    'const [base] = process.argv.slice(2);\nexport const head = process.argv.slice(2)[1];\nexport const first = process.argv.at(2) ?? base;',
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
      'const [, , base] = process.argv;\nif (import.meta.main && base !== process.argv[2]) run();',
    );

    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: the entry point rule follows bindings of process and argv', () => {
  let batch: ReturnType<typeof lintWorkspaceCases> | undefined;
  const sources = [
    ...invokedPathForms.map(([, source, imports]) => entrySource(source, imports)),
    ...unrelatedForms.map(([, source]) => entrySource(source)),
  ];
  const lintAll = () => (batch ??= lintWorkspaceCases('scripts/ci', 'entry.ts', sources));

  it.each(invokedPathForms.map(([name], index) => [name, index] as const))(
    'rejects the invoked path read through %s',
    (_name, index) => {
      expect(lintAll().errors[index], lintAll().output).toContain(rule);
    },
  );

  it.each(unrelatedForms.map(([name], index) => [name, invokedPathForms.length + index] as const))(
    'leaves alone %s',
    (_name, index) => {
      expect(lintAll().errors[index], lintAll().output).not.toContain(rule);
    },
  );
});
