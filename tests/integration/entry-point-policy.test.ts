import { describe, expect, it } from 'vitest';

import { lintWorkspaceCases, lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'entry-point-policy(import-meta-main)';

const entrySource = (source: string, imports = '') =>
  `${imports}import { realpathSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nexport const tools = [realpathSync, pathToFileURL];\n${source}\nexport const run = (): void => undefined;\n`;

const lintEntry = (parent: string, source: string) =>
  lintWorkspaceFixture({ parent, files: { 'entry.ts': entrySource(source) } });

const refusedForms: readonly (readonly [string, string, string?])[] = [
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
  ['every export of node:process passed on', "export * from 'node:process';"],
  [
    'the default export of node:process',
    'if (import.meta.url === pathToFileURL(String(nodeProcess.argv[1])).href) run();',
    "import nodeProcess from 'node:process';\n",
  ],
  [
    'a namespace import of node:process',
    'if (import.meta.url === pathToFileURL(String(nodeProcess.argv.at(1))).href) run();',
    "import * as nodeProcess from 'node:process';\n",
  ],
  [
    'a dynamic import of node:process',
    "const loaded = await import('node:process');\nexport const second = loaded.default.argv;",
  ],
  [
    'a dynamic import of a name the rule cannot read',
    "const name = ['node', 'process'].join(':');\nexport const loaded = await import(name);",
  ],
  [
    'process loaded again through getBuiltinModule',
    "export const again = process.getBuiltinModule('node:process');",
  ],
  [
    'process reached through globalThis',
    'if (import.meta.url === pathToFileURL(String(globalThis.process.argv[1])).href) run();',
  ],
  [
    'process kept in a constant',
    'const current = process;\nexport const second = current.argv[1];',
  ],
  [
    'process passed to a function',
    'const read = (source: { argv: readonly string[] }): string | undefined => source.argv[1];\nexport const second = read(process);',
  ],
  ['argv destructured from process', 'const { argv } = process;\nexport const second = argv[1];'],
  [
    'a property of process read with a computed name',
    "const key = ['ar', 'gv'].join('');\nexport const second = process[key];",
  ],
  [
    'argv held in a constant',
    'const args = process.argv;\nif (import.meta.url === pathToFileURL(String(args[1])).href) run();',
  ],
  [
    'argv as the default of a parameter',
    'export const check = (args: readonly string[] = process.argv): boolean =>\n  import.meta.url === pathToFileURL(String(args[1])).href;',
  ],
  [
    'argv as the default of a destructured parameter',
    'export const check = ([, entry]: readonly string[] = process.argv): boolean =>\n  import.meta.url === pathToFileURL(String(entry)).href;',
  ],
  ['argv destructured with holes', 'const [, , base] = process.argv;\nexport const first = base;'],
  [
    'argv read with a computed string name',
    "if (import.meta.url === pathToFileURL(String(process['argv'][1])).href) run();",
  ],
  [
    'the invoked path read by index',
    'if (import.meta.url === pathToFileURL(String(process.argv[1])).href) run();',
  ],
  [
    'an index held in a constant',
    'const entryIndex = 2;\nexport const first = process.argv[entryIndex];',
  ],
  ['an index written as a string', "export const first = process.argv['2'];"],
  [
    'an index computed at run time',
    'export const at = (index: number): string | undefined => process.argv[index];',
  ],
  [
    'a slice that starts at the invoked path',
    'const [invoked] = process.argv.slice(1);\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
  ],
  [
    'a slice with a start computed at run time',
    'export const after = (start: number): readonly string[] => process.argv.slice(start);',
  ],
  ['a slice with no start', 'export const all = process.argv.slice();'],
  ['a search of the whole of argv', "export const writes = process.argv.includes('--write');"],
  [
    'process imported by its default name',
    "export const second = current.argv[1];\nimport { default as current } from 'node:process';",
  ],
  [
    'the global object kept in a constant',
    'const scope = globalThis;\nexport const second = scope.process.argv[1];',
  ],
  [
    'a property of the global object read with a computed name',
    "const key = ['pro', 'cess'].join('');\nexport const current = globalThis[key];",
  ],
  ['argv spread into an array', 'export const copy = [...process.argv];'],
  ['the slice method passed on', 'export const listed = Array.of(2, process.argv.slice);'],
];

const allowedForms: readonly (readonly [string, string])[] = [
  [
    'the arguments after the entry path',
    "const [base] = process.argv.slice(2);\nexport const head = process.argv[3];\nexport const writes = process.argv.slice(2).includes('--write');\nexport const first = base;",
  ],
  ['a slice that starts later and has an end', 'export const pair = process.argv.slice(3, 5);'],
  ['the number of arguments', 'export const extra = process.argv.length > 2;'],
  [
    'other properties of process',
    "export const home = process.env['HOME'];\nprocess.exitCode = 0;\nexport const cwd = process.cwd();",
  ],
  [
    'the arguments through the default export of node:process',
    "export const rest = nodeProcess.argv.slice(2);\nimport nodeProcess from 'node:process';",
  ],
  ['the arguments through globalThis', 'export const first = globalThis.process.argv[2];'],
  [
    'other named imports from node:process',
    "import { env } from 'node:process';\nexport const home = env['HOME'];",
  ],
  ['a dynamic import of another module', "export const loaded = await import('node:path');"],
  [
    'a dynamic import of a file URL from node:url',
    'export const load = (path: string) => import(pathToFileURL(path).href);',
  ],
  [
    'a local object named process',
    "const process = { argv: ['node', 'entry'] };\nexport const second = process.argv[1];",
  ],
  [
    'properties named process and global on another object',
    "const meta = { process: 'build', global: false };\nexport const name = meta.process;\nexport const shared = meta.global;",
  ],
  ['a parameter named argv', 'export const second = (argv: readonly string[]) => argv[1];'],
  [
    'an argv property of another object',
    "const options = { argv: ['node', 'entry'] };\nexport const second = options.argv[1];",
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

describe('integration: the entry point rule allows only plain reads of the arguments', () => {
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
