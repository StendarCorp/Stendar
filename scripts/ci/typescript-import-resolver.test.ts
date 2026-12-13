import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTypeScriptImportResolutionMemo,
  createTypeScriptImportResolver,
  resolveTypeScriptImports,
} from './typescript-import-resolver.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const repositories: string[] = [];

function createRepository(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'stendar-typescript-import-resolver-'));
  repositories.push(root);
  for (const [file, content] of Object.entries(files)) {
    const destination = join(root, file);
    mkdirSync(join(destination, '..'), { recursive: true });
    writeFileSync(destination, content);
  }
  return root;
}

function linkWorkspacePackage(
  root: string,
  packageName: string,
  packagePath: string,
  nodeModulesRoot = join(root, 'node_modules'),
) {
  const virtualRoot = join(nodeModulesRoot, ...packageName.split('/'));
  mkdirSync(dirname(virtualRoot), { recursive: true });
  symlinkSync(join(root, packagePath), virtualRoot);
}

afterEach(() => {
  for (const repository of repositories.splice(0)) {
    rmSync(repository, { recursive: true, force: true });
  }
});

describe('TypeScript import resolution', { timeout: 30_000 }, () => {
  it('checks implemented exports for a file outside the nearest tsconfig include without loading that project', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src'],
      }),
      'packages/alpha/src/index.ts': 'export const inProject = true;\n',
      'packages/alpha/src/blob.ts': `export const blob = "${'x'.repeat(12_000_000)}";\n`,
      'packages/alpha/tests/write.ts': 'export function writeRecord() {}\n',
    });
    const resolverHref = pathToFileURL(
      join(import.meta.dirname, 'typescript-import-resolver.ts'),
    ).href;
    const script = `
import { createTypeScriptImportResolver } from ${JSON.stringify(resolverHref)};
const resolver = createTypeScriptImportResolver({ repoRoot: ${JSON.stringify(root)} });
const names = resolver.implementedFunctionExportNames('packages/alpha/tests/write.ts');
if (!names.has('writeRecord')) {
  process.stderr.write('missing export ' + JSON.stringify([...names]) + '\\n');
  process.exitCode = 2;
}
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...isolatedChildEnvironment(), NODE_OPTIONS: '--max-old-space-size=96' },
    });

    expect(result.status, result.stderr).toBe(0);
  });

  it('resolves in-project files that mention require without retaining every package TypeScript program', () => {
    const packages = ['alpha', 'beta', 'gamma', 'delta'];
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    };
    for (const name of packages) {
      files[`packages/${name}/package.json`] = JSON.stringify({
        name: `@fixture/${name}`,
        type: 'module',
      });
      files[`packages/${name}/tsconfig.json`] = JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src'],
      });
      files[`packages/${name}/src/index.ts`] =
        'import { blob } from "./blob.js";\nexport function write() { require("node:fs"); return blob; }\n';
      files[`packages/${name}/src/blob.ts`] = `export const blob = "${'x'.repeat(5_000_000)}";\n`;
    }
    const root = createRepository(files);
    const resolverHref = pathToFileURL(
      join(import.meta.dirname, 'typescript-import-resolver.ts'),
    ).href;
    const script = `
import { createTypeScriptImportResolver } from ${JSON.stringify(resolverHref)};
const resolver = createTypeScriptImportResolver({ repoRoot: ${JSON.stringify(root)} });
const packages = ${JSON.stringify(packages)};
for (const name of packages) {
  const file = 'packages/' + name + '/src/index.ts';
  const blob = 'packages/' + name + '/src/blob.ts';
  const edges = resolver.resolve(file);
  const hasBlob = edges.some((edge) => edge.kind === 'repository' && edge.resolvedFile === blob);
  const hasFs = edges.some((edge) => edge.kind === 'external' && edge.specifier === 'node:fs');
  if (!hasBlob || !hasFs) {
    process.stderr.write('missing edges ' + JSON.stringify(edges) + '\\n');
    process.exitCode = 2;
    break;
  }
}
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...isolatedChildEnvironment(), NODE_OPTIONS: '--max-old-space-size=192' },
    });

    expect(result.status, result.stderr).toBe(0);
  });

  it('does not retain isolated TypeScript programs after resolving later files in the same package', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src'],
      }),
      'packages/alpha/src/index.ts': 'export const ready = true;\n',
    };
    const testFiles = ['one', 'two', 'three', 'four'];
    for (const name of testFiles) {
      files[`packages/alpha/tests/${name}.ts`] =
        `export const blob = "${'x'.repeat(5_000_000)}";\nexport function write() { require("node:fs"); return blob; }\n`;
    }
    const root = createRepository(files);
    const resolverHref = pathToFileURL(
      join(import.meta.dirname, 'typescript-import-resolver.ts'),
    ).href;
    const script = `
import { createTypeScriptImportResolver } from ${JSON.stringify(resolverHref)};
const resolver = createTypeScriptImportResolver({ repoRoot: ${JSON.stringify(root)} });
const files = ${JSON.stringify(testFiles.map((name) => `packages/alpha/tests/${name}.ts`))};
for (const file of files) {
  const edges = resolver.resolve(file);
  const hasFs = edges.some((edge) => edge.kind === 'external' && edge.specifier === 'node:fs');
  if (!hasFs) {
    process.stderr.write('missing edges ' + JSON.stringify({ file, edges }) + '\\n');
    process.exitCode = 2;
    break;
  }
}
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...isolatedChildEnvironment(), NODE_OPTIONS: '--max-old-space-size=192' },
    });

    expect(result.status, result.stderr).toBe(0);
  });

  it('finds static calls in every file outside the tsconfig include without retaining their isolated TypeScript programs', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
        include: ['src'],
      }),
      'packages/alpha/src/index.ts':
        'export class Transition {\n  static define(id: string) {\n    return id;\n  }\n}\n',
    };
    const scriptNames = ['one', 'two', 'three', 'four', 'five', 'six'];
    for (const name of scriptNames) {
      files[`packages/alpha/scripts/${name}.ts`] =
        `import { Transition } from "../src/index.js";\nexport const blob = "${'x'.repeat(5_000_000)}";\nTransition.define("${name}");\n`;
    }
    const root = createRepository(files);
    const resolverHref = pathToFileURL(
      join(import.meta.dirname, 'typescript-import-resolver.ts'),
    ).href;
    const script = `
import { createTypeScriptImportResolver } from ${JSON.stringify(resolverHref)};
const resolver = createTypeScriptImportResolver({ repoRoot: ${JSON.stringify(root)} });
const files = ${JSON.stringify(scriptNames.map((name) => `packages/alpha/scripts/${name}.ts`))};
const calls = resolver.staticCallsTo({
  files,
  callee: { file: 'packages/alpha/src/index.ts', name: 'Transition.define' },
});
const found = calls.map((call) => call.file + ':' + call.line + ':' + JSON.stringify(call.arguments));
const expected = ${JSON.stringify(
      scriptNames.map(
        (name) =>
          `packages/alpha/scripts/${name}.ts:3:${JSON.stringify([{ kind: 'string', value: name }])}`,
      ),
    )};
if (JSON.stringify(found) !== JSON.stringify(expected)) {
  process.stderr.write('unexpected calls ' + JSON.stringify(found) + '\\n');
  process.exitCode = 2;
}
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...isolatedChildEnvironment(), NODE_OPTIONS: '--max-old-space-size=192' },
    });

    expect(result.status, result.stderr).toBe(0);
  });

  it('reports public renamed implemented function exports through barrels', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/impl.ts': 'export function originalWrite() {}\n',
      'packages/alpha/src/direct.ts':
        "export { originalWrite as renamedWrite } from './impl.js';\n",
      'packages/alpha/src/index.ts': "export * from './direct.js';\n",
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/direct.ts')).toEqual(
      new Set(['renamedWrite']),
    );
    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(['renamedWrite']),
    );
  });

  it('reports immutable function-valued exports with source implementations', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/index.ts': [
        'export const writeArrow = () => {};',
        'export const writeExpression = function () {};',
        'export const writeWrapped = (() => {}) satisfies () => void;',
      ].join('\n'),
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(['writeArrow', 'writeExpression', 'writeWrapped']),
    );
  });

  it('rejects asserted and non-null function-valued exports as implementation proof', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/index.ts': [
        'export const asserted = (() => {}) as () => void;',
        'export const nonNull = (() => {})!;',
      ].join('\n'),
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(),
    );
  });

  it('rejects a type-only re-export of an implemented function', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/impl.ts': 'export function writeAlpha() {}\n',
      'packages/alpha/src/index.ts': "export type { writeAlpha } from './impl.js';\n",
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(),
    );
  });

  it('rejects a type-only star re-export of an implemented function', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/impl.ts': 'export function writeAlpha() {}\n',
      'packages/alpha/src/index.ts': "export type * from './impl.js';\n",
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(),
    );
  });

  it('accepts an implemented function through a mixed type-only and value star re-export', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/impl.ts': 'export function writeAlpha() {}\n',
      'packages/alpha/src/index.ts':
        "export type * from './impl.js';\nexport * from './impl.js';\n",
    });
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    expect(resolver.implementedFunctionExportNames('packages/alpha/src/index.ts')).toEqual(
      new Set(['writeAlpha']),
    );
  });

  it('resolves tsconfig path aliases to repository source files', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@fixture/alias/*': ['packages/alpha/src/*'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { aliased } from '@fixture/alias/aliased';",
        'export { aliased };',
      ].join('\n'),
      'packages/alpha/src/aliased.ts': 'export const aliased = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/alias/aliased',
        resolvedFile: 'packages/alpha/src/aliased.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('resolves workspace subpath exports through the full re-export chain', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { publicValue } from '@fixture/beta/public';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: {
          './public': {
            types: './dist/barrel.d.ts',
            import: './dist/barrel.js',
          },
        },
      }),
      'packages/beta/src/barrel.ts': "export { publicValue } from './middle.js';",
      'packages/beta/src/middle.ts': "export { publicValue } from './public.js';",
      'packages/beta/src/public.ts': 'export const publicValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta/public',
        resolvedFile: 'packages/beta/src/public.ts',
        reExportChain: ['packages/beta/src/barrel.ts', 'packages/beta/src/middle.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('preserves default and namespace imports from one declaration', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/src/write.ts': 'export default function write() {}\n',
      'packages/alpha/src/index.ts': "export { default } from './write.js';\n",
      'packages/alpha/src/consumer.ts': [
        "import write, * as owner from './index.js';",
        'void [write, owner];',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/consumer.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({
          kind: 'repository',
          resolvedFile: 'packages/alpha/src/write.ts',
        }),
      ]),
    );
  });

  it('resolves workspace named value and type imports to source when a node_modules symlink and dist build are present', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { publicValue } from '@fixture/beta';",
        "import type { PublicType } from '@fixture/beta';",
      ].join('\n'),
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        main: './dist/index.js',
        types: './dist/index.d.ts',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.js',
          },
        },
      }),
      'packages/beta/src/index.ts': [
        "export { publicValue } from './errors.js';",
        "export type { PublicType } from './types.js';",
      ].join('\n'),
      'packages/beta/src/errors.ts': 'export const publicValue = true;',
      'packages/beta/src/types.ts': 'export interface PublicType { value: string }',
      'packages/beta/dist/index.d.ts': [
        "export { publicValue } from './errors.js';",
        "export type { PublicType } from './types.js';",
      ].join('\n'),
      'packages/beta/dist/index.js': "export { publicValue } from './errors.js';",
      'packages/beta/dist/errors.d.ts': 'export declare const publicValue: true;',
      'packages/beta/dist/errors.js': 'export const publicValue = true;',
      'packages/beta/dist/types.d.ts': 'export interface PublicType { value: string }',
    });
    linkWorkspacePackage(root, '@fixture/alpha', 'packages/alpha');
    linkWorkspacePackage(root, '@fixture/beta', 'packages/beta');
    linkWorkspacePackage(
      root,
      '@fixture/beta',
      'packages/beta',
      join(root, 'packages/alpha/node_modules'),
    );

    const sourceDestinations = [
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/errors.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/types.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: true,
      },
    ];

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(sourceDestinations);

    writeFileSync(
      join(root, 'packages/beta/dist/index.d.ts'),
      [
        "export { publicValue } from './built.js';",
        "export type { PublicType } from './built-types.js';",
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'packages/beta/dist/index.js'),
      "export { publicValue } from './built.js';",
    );
    writeFileSync(
      join(root, 'packages/beta/dist/built.d.ts'),
      'export declare const publicValue: false;',
    );
    writeFileSync(join(root, 'packages/beta/dist/built.js'), 'export const publicValue = false;');
    writeFileSync(
      join(root, 'packages/beta/dist/built-types.d.ts'),
      'export interface PublicType { value: number }',
    );

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(sourceDestinations);
  });

  it('records type-only imports independently from value imports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import type { PublicType } from '@fixture/beta/types';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: {
          './types': {
            types: './dist/types.d.ts',
            import: './dist/types.js',
          },
        },
      }),
      'packages/beta/src/types.ts': 'export type PublicType = { value: string };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta/types',
        resolvedFile: 'packages/beta/src/types.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('returns the package identity for resolved external bare specifiers', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { externalValue } from 'external-package/subpath';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { './subpath': './subpath.d.ts' },
      }),
      'node_modules/external-package/subpath.d.ts': 'export declare const externalValue: string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'external-package/subpath',
        packageName: 'external-package',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('distinguishes unresolved imports from literal and computed dynamic imports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { missing } from './missing.js';",
        "const loaded = import('./dynamic.js');",
        "const requested = './computed.js';",
        'const computed = import(requested);',
        'export { missing, loaded, computed };',
      ].join('\n'),
      'packages/alpha/src/dynamic.ts': 'export const dynamicValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './missing.js',
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './missing.js',
        line: 1,
      },
      {
        kind: 'repository',
        specifier: './dynamic.js',
        resolvedFile: 'packages/alpha/src/dynamic.ts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './computed.js',
        line: 3,
      },
      {
        kind: 'nonliteral-dynamic',
        expression: 'import(requested)',
        typeOnly: false,
      },
    ]);
  });

  it('resolves literal CommonJS loads and reports computed CommonJS loads', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "const literal = require('./literal.cjs');",
        "const requested = './computed.cjs';",
        'const computed = require(requested);',
        "const resolved = require.resolve('./resolved.cjs');",
        'export { literal, computed, resolved };',
      ].join('\n'),
      'packages/alpha/src/literal.cts': 'export const literal = true;',
      'packages/alpha/src/resolved.cts': 'export const resolved = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './literal.cjs',
        resolvedFile: 'packages/alpha/src/literal.cts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './computed.cjs',
        line: 2,
      },
      {
        kind: 'nonliteral-dynamic',
        expression: 'require(requested)',
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: './resolved.cjs',
        resolvedFile: 'packages/alpha/src/resolved.cts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('resolves CommonJS loads through an alias of ambient require', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: ['node'],
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'commonjs',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        'const load = require;',
        "export const loaded = load('./loaded.cjs');",
      ].join('\n'),
      'packages/alpha/src/loaded.cts': 'export const loaded = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toContainEqual({
      kind: 'repository',
      specifier: './loaded.cjs',
      resolvedFile: 'packages/alpha/src/loaded.cts',
      reExportChain: [],
      typeOnly: false,
    });
  });

  it('does not treat local or parameter-shadowed require bindings as CommonJS loaders', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: ['node'],
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'commonjs',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "const require = () => './local.cjs';",
        'require();',
        'export function run(require: (value: string) => string) {',
        "  return require('./parameter.cjs');",
        '}',
      ].join('\n'),
      'packages/alpha/src/local.cts': 'export const local = true;',
      'packages/alpha/src/parameter.cts': 'export const parameter = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      { kind: 'path-literal', specifier: './local.cjs', line: 1 },
      { kind: 'path-literal', specifier: './parameter.cjs', line: 4 },
    ]);
  });

  it('resolves CommonJS loads through a createRequire binding', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire } from 'node:module';",
        'const load = createRequire(import.meta.url);',
        "export const loaded = load('./loaded.cjs');",
      ].join('\n'),
      'packages/alpha/src/loaded.cts': 'export const loaded = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toContainEqual({
      kind: 'repository',
      specifier: './loaded.cjs',
      resolvedFile: 'packages/alpha/src/loaded.cts',
      reExportChain: [],
      typeOnly: false,
    });
  });

  it('resolves CommonJS loads through aliased and namespace Node createRequire imports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire as makeRequire } from 'node:module';",
        "import * as nodeModule from 'node:module';",
        'const first = makeRequire(import.meta.url);',
        'const second = nodeModule.createRequire(import.meta.url);',
        "export const one = first('./one.cjs');",
        "export const two = second('./two.cjs');",
      ].join('\n'),
      'packages/alpha/src/one.cts': 'export const one = true;',
      'packages/alpha/src/two.cts': 'export const two = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/one.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/two.cts' }),
      ]),
    );
  });

  it('does not treat a shadowed createRequire function as the Node loader factory', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        'function createRequire() { return () => true; }',
        'const load = createRequire();',
        "export const loaded = load('./loaded.cjs');",
      ].join('\n'),
      'packages/alpha/src/loaded.cts': 'export const loaded = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([{ kind: 'path-literal', specifier: './loaded.cjs', line: 3 }]);
  });

  it('reports each path-spelled literal as a path-literal edge with its line', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "export const located = new URL('../data/a.json', import.meta.url);",
        "export const absolute = '/opt/data/b.json';",
        "export const fileUrl = 'file:///opt/data/c.json';",
        "export const upperFileUrl = 'FILE:///opt/data/d.json';",
        "export const rootRelative = 'data/e.json';",
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      { kind: 'path-literal', specifier: '../data/a.json', line: 1 },
      { kind: 'path-literal', specifier: '/opt/data/b.json', line: 2 },
      { kind: 'path-literal', specifier: 'file:///opt/data/c.json', line: 3 },
      { kind: 'path-literal', specifier: 'FILE:///opt/data/d.json', line: 4 },
    ]);
  });

  it('reads a slash-leading literal that follows another expression from the file directory', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { join } from 'node:path';",
        'export const templated = `${import.meta.dirname}/../data/a.json`;',
        "export const concatenated = import.meta.dirname + '/../data/b.json';",
        "export const joined = join(import.meta.dirname, '/../data/c.json');",
        "export const listed = [import.meta.dirname, '/../data/d.json'].join('');",
        "export const leading = join('/opt/data/e.json');",
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }).filter((edge: { readonly kind: string }) => edge.kind === 'path-literal'),
    ).toEqual([
      { kind: 'path-literal', specifier: './../data/a.json', line: 2 },
      { kind: 'path-literal', specifier: './../data/b.json', line: 3 },
      { kind: 'path-literal', specifier: './../data/c.json', line: 4 },
      { kind: 'path-literal', specifier: './../data/d.json', line: 5 },
      { kind: 'path-literal', specifier: '/opt/data/e.json', line: 6 },
    ]);
  });

  it('reports a literal load through a createRequire loader with an unprovable base as an unprovable-base load', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire } from 'node:module';",
        'const load = createRequire(process.execPath);',
        "export const loaded = load('./loaded.cjs');",
      ].join('\n'),
      'packages/alpha/src/loaded.cts': 'export const loaded = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toContainEqual({
      kind: 'unprovable-base',
      expression: "load('./loaded.cjs')",
      specifier: './loaded.cjs',
      typeOnly: false,
    });
  });

  it('resolves function-local and block-local createRequire loaders', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire } from 'node:module';",
        'export const insideFunction = () => {',
        '  const load = createRequire(import.meta.url);',
        "  return load('./function.cjs');",
        '};',
        '{',
        '  const load = createRequire(import.meta.url);',
        "  load('./block.cjs');",
        '}',
      ].join('\n'),
      'packages/alpha/src/function.cts': 'export const value = true;',
      'packages/alpha/src/block.cts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/function.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/block.cts' }),
      ]),
    );
  });

  it('resolves immediate createRequire invocation and loader aliases', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire } from 'node:module';",
        "export const immediate = createRequire(import.meta.url)('./immediate.cjs');",
        'const load = createRequire(import.meta.url);',
        'const alias = load;',
        "export const aliased = alias('./alias.cjs');",
      ].join('\n'),
      'packages/alpha/src/immediate.cts': 'export const value = true;',
      'packages/alpha/src/alias.cts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/immediate.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/alias.cts' }),
      ]),
    );
  });

  it('resolves CommonJS loads through unprefixed Node module createRequire imports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import { createRequire as makeRequire } from 'module';",
        "import * as nodeModule from 'module';",
        'const first = makeRequire(import.meta.url);',
        'const second = nodeModule.createRequire(import.meta.url);',
        "export const one = first('./one.cjs');",
        "export const two = second('./two.cjs');",
      ].join('\n'),
      'packages/alpha/src/one.cts': 'export const one = true;',
      'packages/alpha/src/two.cts': 'export const two = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/one.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/two.cts' }),
      ]),
    );
  });

  it('resolves CommonJS loads through a default Node module createRequire import', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import nodeModule from 'node:module';",
        'const load = nodeModule.createRequire(import.meta.url);',
        "export const loaded = load('./loaded.cjs');",
      ].join('\n'),
      'packages/alpha/src/loaded.cts': 'export const loaded = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toContainEqual({
      kind: 'repository',
      specifier: './loaded.cjs',
      resolvedFile: 'packages/alpha/src/loaded.cts',
      reExportChain: [],
      typeOnly: false,
    });
  });

  it('resolves CommonJS loads through required Node module createRequire bindings', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          types: ['node'],
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'commonjs',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "const { createRequire } = require('node:module');",
        "const nodeModule = require('module');",
        'const first = createRequire(import.meta.url);',
        'const second = nodeModule.createRequire(import.meta.url);',
        "const third = require('node:module').createRequire(import.meta.url);",
        "export const one = first('./one.cjs');",
        "export const two = second('./two.cjs');",
        "export const three = third('./three.cjs');",
      ].join('\n'),
      'packages/alpha/src/one.cts': 'export const one = true;',
      'packages/alpha/src/two.cts': 'export const two = true;',
      'packages/alpha/src/three.cts': 'export const three = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual(
      matching.arrayContaining([
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/one.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/two.cts' }),
        matching.objectContaining({ resolvedFile: 'packages/alpha/src/three.cts' }),
      ]),
    );
  });

  it('records type-only re-exports across the complete hiding chain', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { HiddenType } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/first.ts' },
      }),
      'packages/beta/src/first.ts': "export { type HiddenType } from './second.js';",
      'packages/beta/src/second.ts': "export type { HiddenType } from './final.js';",
      'packages/beta/src/final.ts': 'export type HiddenType = string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/final.ts',
        reExportChain: ['packages/beta/src/first.ts', 'packages/beta/src/second.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('returns one edge per distinct resolved destination and type-only status', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts':
        "import { first, second, type SharedName } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': [
        "export { first } from './first.js';",
        "export { second } from './second.js';",
        "export type { SharedName } from './first.js';",
      ].join('\n'),
      'packages/beta/src/first.ts': [
        'export const first = true;',
        'export type SharedName = string;',
      ].join('\n'),
      'packages/beta/src/second.ts': 'export const second = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/first.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/second.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/first.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('returns one deterministic path when named imports converge on one destination', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { first, second } from './barrel.js';",
      'packages/alpha/src/barrel.ts': [
        "export { value as first } from './left.js';",
        "export { value as second } from './right.js';",
      ].join('\n'),
      'packages/alpha/src/left.ts': "export { value } from './leaf.js';",
      'packages/alpha/src/right.ts': "export { value } from './leaf.js';",
      'packages/alpha/src/leaf.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/barrel.ts', 'packages/alpha/src/left.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('resolves export-all declarations to the files that define the exported names', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { hidden } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': [
        "export * from './unrelated.js';",
        "export * from './hidden.js';",
      ].join('\n'),
      'packages/beta/src/unrelated.ts': 'export const unrelated = true;',
      'packages/beta/src/hidden.ts': 'export const hidden = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/hidden.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('uses the closest applicable tsconfig for each authored file', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@local': ['wrong.ts'] },
        },
      }),
      'wrong.ts': 'export const localValue = false;',
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.json',
        compilerOptions: {
          baseUrl: '.',
          paths: { '@local': ['src/local.ts'] },
        },
        include: ['src'],
      }),
      'packages/alpha/src/entry.ts': "import { localValue } from '@local';",
      'packages/alpha/src/local.ts': 'export const localValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@local',
        resolvedFile: 'packages/alpha/src/local.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('uses a nested barrel tsconfig while preserving the complete re-export chain', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@beta-leaf': ['wrong.ts'] },
        },
      }),
      'wrong.ts': 'export const value = false;',
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.json',
        compilerOptions: {
          baseUrl: '.',
          paths: { '@beta-leaf': ['src/leaf.ts'] },
        },
      }),
      'packages/beta/src/index.ts': "export { value } from './barrel.js';",
      'packages/beta/src/barrel.ts': "export { value } from '@beta-leaf';",
      'packages/beta/src/leaf.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/leaf.ts',
        reExportChain: ['packages/beta/src/index.ts', 'packages/beta/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('follows imported bindings that a barrel re-exports locally', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { hidden } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': [
        "import { hidden as localHidden } from './hidden.js';",
        'export { localHidden as hidden };',
      ].join('\n'),
      'packages/beta/src/hidden.ts': 'export const hidden = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/hidden.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('rejects package export maps with unsupported target values', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { broken } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        exports: { '.': 42 },
      }),
    });

    expect(() =>
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toThrow('packages/beta/package.json#exports: expected export targets');
  });

  it('resolves namespace imports to the workspace package entry source', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import * as beta from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': 'export const betaValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/index.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('stops a re-export chain at the file that declares and exports the requested name', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { localValue } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/first.ts' },
      }),
      'packages/beta/src/first.ts': "export { localValue } from './second.js';",
      'packages/beta/src/second.ts': 'const localValue = true; export { localValue };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/second.ts',
        reExportChain: ['packages/beta/src/first.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('preserves element-level type-only status across local re-exports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { HiddenType } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': [
        "import { HiddenType } from './types.js';",
        'export { type HiddenType };',
      ].join('\n'),
      'packages/beta/src/types.ts': 'export type HiddenType = string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/types.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('classifies directly exported type declarations as type-only edges', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { HiddenType } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': 'export type HiddenType = string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/index.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('resolves namespace re-exports to the namespace source file', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { namespaceValue } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': "export * as namespaceValue from './namespace.js';",
      'packages/beta/src/namespace.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/namespace.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('records the full chain for an authored export-all edge', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/index.ts': "export * from './middle.js';",
      'packages/alpha/src/middle.ts': "export * from './leaf.js';",
      'packages/alpha/src/leaf.ts': 'export const leafValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/index.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './middle.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/middle.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('records export-all barrels before a named re-export destination', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "export * from './outer.js';",
      'packages/alpha/src/outer.ts': "export * from './inner.js';",
      'packages/alpha/src/inner.ts': "export { value } from './leaf.js';",
      'packages/alpha/src/leaf.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './outer.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/inner.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('returns one deterministic complete path for converging export-all routes', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "export * from './root.js';",
      'packages/alpha/src/root.ts': "export * from './left.js'; export * from './right.js';",
      'packages/alpha/src/left.ts': "export { value } from './leaf.js';",
      'packages/alpha/src/right.ts': "export { value } from './leaf.js';",
      'packages/alpha/src/leaf.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './root.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/root.ts', 'packages/alpha/src/left.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('retains distinct unresolved names discovered by export-all traversal', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "export * from './barrel.js';",
      'packages/alpha/src/barrel.ts': 'export { MissingA, MissingB };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'MissingA',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'MissingB',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('retains identical unresolved specifiers from different export-all barrels', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "export * from './root.js';",
      'packages/alpha/src/root.ts':
        "export * from './left/barrel.js'; export * from './right/barrel.js';",
      'packages/alpha/src/left/barrel.ts': "export * from './missing.js';",
      'packages/alpha/src/right/barrel.ts': "export * from './missing.js';",
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './missing.js',
        reExportChain: ['packages/alpha/src/root.ts', 'packages/alpha/src/left/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'unresolved',
        specifier: './missing.js',
        reExportChain: ['packages/alpha/src/root.ts', 'packages/alpha/src/right/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './root.js',
        line: 1,
      },
    ]);
  });

  it('classifies external dependencies hidden by repository re-exports as external edges', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { externalValue } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export { externalValue } from 'external-package/subpath';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { './subpath': './subpath.d.ts' },
      }),
      'node_modules/external-package/subpath.d.ts': 'export declare const externalValue: string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('classifies external destinations hidden by authored export-all chains', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/index.ts': "export * from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export * from 'external-package';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export declare const externalValue: string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/index.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('resolves workspace package export patterns to matching source files', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { featureValue } from '@fixture/beta/features/value';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: {
          './features/*': {
            types: './dist/features/*.d.ts',
            import: './dist/features/*.js',
          },
        },
      }),
      'packages/beta/src/features/value.ts': 'export const featureValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta/features/value',
        resolvedFile: 'packages/beta/src/features/value.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('resolves dynamic imports with attributes from their first argument', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        'const loaded = import("./data.js", { with: { type: "json" } });',
        'const requested = "./computed.js";',
        'const computed = import(requested, { with: { type: "json" } });',
      ].join('\n'),
      'packages/alpha/src/data.ts': 'export const data = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './data.js',
        resolvedFile: 'packages/alpha/src/data.ts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './computed.js',
        line: 2,
      },
      {
        kind: 'nonliteral-dynamic',
        expression: 'import(requested, { with: { type: "json" } })',
        typeOnly: false,
      },
    ]);
  });

  it('records TypeScript import-type expressions as type-only edges', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Value = import("./types.js").Value;',
      'packages/alpha/src/types.ts': 'export type Value = string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './types.js',
        resolvedFile: 'packages/alpha/src/types.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('includes an excluded authored entry in qualified import-type semantics', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/alpha/src/included.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/included.ts': 'export const included = true;',
      'packages/alpha/src/entry.ts': [
        'export namespace Outer { export interface Hidden { value: string } }',
        'export type Value = import("./entry.js").Outer.Hidden;',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './entry.js',
        resolvedFile: 'packages/alpha/src/entry.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('includes an authored entry under a reference-only solution config in semantics', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './packages/beta' }],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        'export namespace Outer { export interface Hidden { value: string } }',
        'export type Value = import("./entry.js").Outer.Hidden;',
      ].join('\n'),
      'packages/beta/tsconfig.json': JSON.stringify({
        compilerOptions: {
          composite: true,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
        },
        include: ['src/**/*.ts'],
      }),
      'packages/beta/src/index.ts': 'export const included = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './entry.js',
        resolvedFile: 'packages/alpha/src/entry.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('derives an external package identity from an ordinary tsconfig path alias destination', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@fixture/external-alias': ['node_modules/real-package/index.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { externalValue } from '@fixture/external-alias';",
      'node_modules/real-package/package.json': JSON.stringify({
        name: 'real-package',
        type: 'module',
      }),
      'node_modules/real-package/index.d.ts': 'export declare const externalValue: string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: '@fixture/external-alias',
        packageName: 'real-package',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('derives an external package identity from a qualified tsconfig path alias destination', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@fixture/external-alias': ['node_modules/real-package/index.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts':
        'type Hidden = import("@fixture/external-alias").Outer.Hidden;',
      'node_modules/real-package/package.json': JSON.stringify({
        name: 'real-package',
        type: 'module',
      }),
      'node_modules/real-package/index.d.ts':
        'export namespace Outer { export interface Hidden { value: string } }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: '@fixture/external-alias',
        packageName: 'real-package',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('records a repository file when semantic qualified resolution leaves it', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./namespace.js").Public.Hidden;',
      'packages/alpha/src/namespace.ts': [
        "import * as External from 'external-package';",
        'export namespace Public { export import Hidden = External.Hidden; }',
      ].join('\n'),
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './namespace.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/namespace.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('records a semantic repository transition behind an outer namespace re-export', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./outer.js").Wrapper.Public.Hidden;',
      'packages/alpha/src/outer.ts': "export * as Wrapper from './namespace.js';",
      'packages/alpha/src/namespace.ts': [
        "import * as External from 'external-package';",
        'export namespace Public { export import Hidden = External.Hidden; }',
      ].join('\n'),
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './outer.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/namespace.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('follows qualified import-type expressions through named re-exports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./barrel.js").Hidden;',
      'packages/alpha/src/barrel.ts': "export type { Hidden } from './legacy.js';",
      'packages/alpha/src/legacy.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/legacy.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('follows multi-segment import types through namespace re-exports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./barrel.js").Outer.Hidden;',
      'packages/alpha/src/barrel.ts': "export * as Outer from './legacy.js';",
      'packages/alpha/src/legacy.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/legacy.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('follows typeof import members through namespace re-exports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Value = typeof import("./barrel.js").Outer.value;',
      'packages/alpha/src/barrel.ts': "export * as Outer from './legacy.js';",
      'packages/alpha/src/legacy.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/legacy.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('follows every namespace segment in a qualified import type', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./barrel.js").Outer.Inner.Hidden;',
      'packages/alpha/src/barrel.ts': "export * as Outer from './middle.js';",
      'packages/alpha/src/middle.ts': "export * as Inner from './legacy.js';",
      'packages/alpha/src/legacy.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/legacy.ts',
        reExportChain: ['packages/alpha/src/barrel.ts', 'packages/alpha/src/middle.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('reads qualified import-type identifiers structurally', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./barrel.js").\\u004futer\n.Hidden;',
      'packages/alpha/src/barrel.ts': "export * as Outer from './legacy.js';",
      'packages/alpha/src/legacy.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/legacy.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('resolves members inside locally declared namespaces', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./namespace.js").Outer.Inner.Hidden;',
      'packages/alpha/src/namespace.ts': [
        'export namespace Outer {',
        '  export namespace Inner {',
        '    export interface Hidden { value: string }',
        '  }',
        '}',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './namespace.js',
        resolvedFile: 'packages/alpha/src/namespace.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('reports missing members inside locally declared namespaces', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Missing = import("./namespace.js").Outer.Inner.Missing;',
      'packages/alpha/src/namespace.ts': [
        'export namespace Outer {',
        '  export namespace Inner {',
        '    export interface Present { value: string }',
        '  }',
        '}',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './namespace.js',
        importedName: 'Missing',
        reExportChain: [],
        typeOnly: true,
      },
      {
        kind: 'path-literal',
        specifier: './namespace.js',
        line: 1,
      },
    ]);
  });

  it('resolves members inside dotted namespace declarations', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./namespace.js").Outer.Inner.Hidden;',
      'packages/alpha/src/namespace.ts':
        'export namespace Outer.Inner { export interface Hidden { value: string } }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './namespace.js',
        resolvedFile: 'packages/alpha/src/namespace.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('resolves members contributed by merged namespace declarations', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./namespace.js").Outer.Hidden;',
      'packages/alpha/src/namespace.ts': [
        'export namespace Outer { export interface Present { value: string } }',
        'export namespace Outer { export interface Hidden { value: string } }',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './namespace.js',
        resolvedFile: 'packages/alpha/src/namespace.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('resolves one public semantic origin contributed by module augmentation', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': [
        "import './augment.js';",
        'type Hidden = import("./outer.js").Wrapper.Public.Hidden;',
      ].join('\n'),
      'packages/alpha/src/outer.ts': "export * as Wrapper from './namespace.js';",
      'packages/alpha/src/namespace.ts': 'export namespace Public {}',
      'packages/alpha/src/augment.ts': [
        "import './namespace.js';",
        'declare module "./namespace.js" {',
        '  namespace Public {',
        '    interface Hidden { value: string }',
        '  }',
        '}',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './augment.js',
        resolvedFile: 'packages/alpha/src/augment.ts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: './outer.js',
        resolvedFile: 'packages/alpha/src/augment.ts',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/namespace.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('reports cross-file merged semantic origins as ambiguous independent of source order', () => {
    const createAugmentedRepository = (augmentationOrder: string[]) =>
      createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          files: [
            'packages/alpha/src/entry.ts',
            'packages/alpha/src/outer.ts',
            'packages/alpha/src/namespace.ts',
            ...augmentationOrder,
          ],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/entry.ts': [
          "import './augment-a.js';",
          "import './augment-b.js';",
          'type Hidden = import("./outer.js").Wrapper.Public.Hidden;',
        ].join('\n'),
        'packages/alpha/src/outer.ts': "export * as Wrapper from './namespace.js';",
        'packages/alpha/src/namespace.ts': 'export namespace Public {}',
        'packages/alpha/src/augment-a.ts': [
          "import './namespace.js';",
          'declare module "./namespace.js" {',
          '  namespace Public {',
          '    interface Hidden { first: string }',
          '  }',
          '}',
        ].join('\n'),
        'packages/alpha/src/augment-b.ts': [
          "import './namespace.js';",
          'declare module "./namespace.js" {',
          '  namespace Public {',
          '    interface Hidden { second: string }',
          '  }',
          '}',
        ].join('\n'),
      });
    const firstRoot = createAugmentedRepository([
      'packages/alpha/src/augment-a.ts',
      'packages/alpha/src/augment-b.ts',
    ]);
    const secondRoot = createAugmentedRepository([
      'packages/alpha/src/augment-b.ts',
      'packages/alpha/src/augment-a.ts',
    ]);
    const qualifiedEdge = {
      kind: 'unresolved',
      specifier: './outer.js',
      importedName: 'Hidden',
      reExportChain: ['packages/alpha/src/outer.ts'],
      typeOnly: true,
    };

    expect(
      createTypeScriptImportResolver({ repoRoot: firstRoot })
        .resolve('packages/alpha/src/entry.ts')
        .slice(-2),
    ).toEqual([qualifiedEdge, { kind: 'path-literal', specifier: './outer.js', line: 3 }]);
    expect(
      createTypeScriptImportResolver({ repoRoot: secondRoot })
        .resolve('packages/alpha/src/entry.ts')
        .slice(-2),
    ).toEqual([qualifiedEdge, { kind: 'path-literal', specifier: './outer.js', line: 3 }]);
  });

  it('resolves a local namespace renamed through an export list', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./namespace.js").Public.Hidden;',
      'packages/alpha/src/namespace.ts': [
        'namespace Internal { export interface Hidden { value: string } }',
        'export { Internal as Public };',
      ].join('\n'),
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './namespace.js',
        resolvedFile: 'packages/alpha/src/namespace.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('follows an exported namespace import alias to a repository module', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./outer.js").Public.Hidden;',
      'packages/alpha/src/outer.ts': "export { Public } from './alias.js';",
      'packages/alpha/src/alias.ts': [
        "import * as Internal from './dependency.js';",
        'export { Internal as Public };',
      ].join('\n'),
      'packages/alpha/src/dependency.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './outer.js',
        resolvedFile: 'packages/alpha/src/dependency.ts',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/alias.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('follows an exported namespace import alias to an external module', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Hidden = import("./outer.js").Public.Hidden;',
      'packages/alpha/src/outer.ts': "export { Public } from './alias.js';",
      'packages/alpha/src/alias.ts': [
        "import * as Internal from 'external-package';",
        'export { Internal as Public };',
      ].join('\n'),
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export interface Hidden { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './outer.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/alias.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('reports a missing member through an exported external namespace import alias', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'type Missing = import("./outer.js").Public.Missing;',
      'packages/alpha/src/outer.ts': "export { Public } from './alias.js';",
      'packages/alpha/src/alias.ts': [
        "import * as Internal from 'external-package';",
        'export { Internal as Public };',
      ].join('\n'),
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export interface Present { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './outer.js',
        importedName: 'Missing',
        reExportChain: ['packages/alpha/src/outer.ts', 'packages/alpha/src/alias.ts'],
        typeOnly: true,
      },
      {
        kind: 'path-literal',
        specifier: './outer.js',
        line: 1,
      },
    ]);
  });

  it('resolves workspace export patterns backed by TSX source files', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { component } from '@fixture/beta/components/button';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: {
          './components/*': {
            types: './dist/components/*.d.ts',
            import: './dist/components/*.js',
          },
        },
      }),
      'packages/beta/src/components/button.tsx': 'export const component = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta/components/button',
        resolvedFile: 'packages/beta/src/components/button.tsx',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('returns stable external identities for Node built-ins', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { readFile } from 'node:fs';",
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('keeps a Node built-in identity when TypeScript resolves the specifier through @types/node', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { 'node:fs': ['node_modules/@types/node/fs.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { readFile } from 'node:fs';",
      'node_modules/@types/node/package.json': JSON.stringify({
        name: '@types/node',
        version: '22.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@types/node/fs.d.ts': 'export declare function readFile(): void;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('keeps a Node built-in identity through a named re-export when TypeScript resolves through @types/node', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { 'node:fs': ['node_modules/@types/node/fs.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { readFile } from './named.js';",
      'packages/alpha/src/named.ts': "export { readFile } from 'node:fs';",
      'node_modules/@types/node/package.json': JSON.stringify({
        name: '@types/node',
        version: '22.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@types/node/fs.d.ts': 'export declare function readFile(): void;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './named.js',
        packageName: 'node:fs',
        reExportChain: ['packages/alpha/src/named.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('keeps a Node built-in identity through an export-all when TypeScript resolves through @types/node', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { 'node:path': ['node_modules/@types/node/path.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/all.ts': "export * from 'node:path';",
      'packages/alpha/src/all-entry.ts': "export * from './all.js';",
      'node_modules/@types/node/package.json': JSON.stringify({
        name: '@types/node',
        version: '22.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@types/node/path.d.ts': 'export declare const delimiter: string;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/all-entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './all.js',
        packageName: 'node:path',
        reExportChain: ['packages/alpha/src/all.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('keeps a Node built-in identity for a qualified import type when TypeScript resolves through @types/node', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { 'node:fs': ['node_modules/@types/node/fs.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "type Reader = import('node:fs').readFile;",
      'node_modules/@types/node/package.json': JSON.stringify({
        name: '@types/node',
        version: '22.0.0',
        types: 'index.d.ts',
      }),
      'node_modules/@types/node/fs.d.ts': 'export declare function readFile(): void;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('keeps a Node built-in identity when compiler resolution leaves the repository', () => {
    const parent = mkdtempSync(join(tmpdir(), 'stendar-typescript-import-resolver-'));
    repositories.push(parent);
    const root = join(parent, 'repo');
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { 'node:fs': ['../types/fs.d.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { readFile } from 'node:fs';",
      'packages/alpha/src/named.ts': "export { readFile } from 'node:fs';",
      'packages/alpha/src/named-entry.ts': "import { readFile } from './named.js';",
      'packages/alpha/src/qualified.ts': "type Reader = import('node:fs').readFile;",
    };
    for (const [file, content] of Object.entries(files)) {
      const destination = join(root, file);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    mkdirSync(join(parent, 'types'), { recursive: true });
    writeFileSync(join(parent, 'types/fs.d.ts'), 'export declare function readFile(): void;');

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/named-entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './named.js',
        packageName: 'node:fs',
        reExportChain: ['packages/alpha/src/named.ts'],
        typeOnly: false,
      },
    ]);
    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/qualified.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('keeps a Node built-in identity for a qualified import type when module resolution fails', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "type Reader = import('node:fs').readFile;",
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: 'node:fs',
        packageName: 'node:fs',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('follows default re-exports to export assignments', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import defaultValue from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': "export { default } from './leaf.js';",
      'packages/beta/src/leaf.ts': 'export default 1;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/leaf.ts',
        reExportChain: ['packages/beta/src/index.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('classifies locally declared interfaces re-exported by name as type-only', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { LocalType } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/src/index.ts': 'interface LocalType { value: string } export { LocalType };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/index.ts',
        reExportChain: [],
        typeOnly: true,
      },
    ]);
  });

  it('includes local named exports and downstream leaves in export-all traversal', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/index.ts': "export * from './barrel.js';",
      'packages/alpha/src/barrel.ts': [
        'const localValue = true;',
        'export { localValue };',
        "export * from './leaf.js';",
      ].join('\n'),
      'packages/alpha/src/leaf.ts': 'export const leafValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/index.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/barrel.ts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  describe('Node built-in identities through re-export chains', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/entry.ts': "import { readFile } from './named.js';",
        'packages/alpha/src/named.ts': "export { readFile } from 'node:fs';",
        'packages/alpha/src/all.ts': "export * from 'node:path';",
        'packages/alpha/src/all-entry.ts': "export * from './all.js';",
      });
    });

    it('preserves a Node built-in identity through a named re-export chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './named.js',
          packageName: 'node:fs',
          reExportChain: ['packages/alpha/src/named.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('preserves a Node built-in identity through an export-all re-export chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/all-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './all.js',
          packageName: 'node:path',
          reExportChain: ['packages/alpha/src/all.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('records TypeScript import-equals external module references', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': 'import helper = require("./helper.cjs");',
      'packages/alpha/src/helper.cts': 'export = { value: true };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './helper.cjs',
        resolvedFile: 'packages/alpha/src/helper.cts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('maps NodeNext declaration and JavaScript export targets to MTS source files', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { moduleValue } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: {
          '.': {
            types: './dist/index.d.mts',
            import: './dist/index.mjs',
          },
        },
      }),
      'packages/beta/src/index.mts': 'export const moduleValue = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/index.mts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  describe('namespace imports re-exported by name', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/external-entry.ts':
          "import { externalNamespace } from './external.js';",
        'packages/alpha/src/external.ts':
          "import * as externalNamespace from 'external-package'; export { externalNamespace };",
        'packages/alpha/src/repository-entry.ts':
          "import { repositoryNamespace } from './repository.js';",
        'packages/alpha/src/repository.ts':
          "import * as repositoryNamespace from './dependency.js'; export { repositoryNamespace };",
        'packages/alpha/src/dependency.ts': 'export const value = true;',
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          type: 'module',
          exports: { '.': './index.d.ts' },
        }),
        'node_modules/external-package/index.d.ts': 'export declare const value: boolean;',
      });
    });

    it('follows an external namespace import re-exported by name', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/external-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './external.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/external.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('follows a repository namespace import re-exported by name', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/repository-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './repository.js',
          resolvedFile: 'packages/alpha/src/dependency.ts',
          reExportChain: ['packages/alpha/src/repository.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  describe('imported identifiers exposed by default export assignments', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/external-entry.ts': "import dependency from './external.js';",
        'packages/alpha/src/external.ts':
          "import dependency from 'external-package'; export default dependency;",
        'packages/alpha/src/repository-entry.ts': "import dependency from './repository.js';",
        'packages/alpha/src/repository.ts':
          "import dependency from './dependency.js'; export default dependency;",
        'packages/alpha/src/dependency.ts': 'export default true;',
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          type: 'module',
          exports: { '.': './index.d.ts' },
        }),
        'node_modules/external-package/index.d.ts':
          'declare const value: boolean; export default value;',
      });
    });

    it('follows an external imported identifier exposed by a default export assignment', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/external-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './external.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/external.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('follows a repository imported identifier exposed by a default export assignment', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/repository-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './repository.js',
          resolvedFile: 'packages/alpha/src/dependency.ts',
          reExportChain: ['packages/alpha/src/repository.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  describe('merged type and value declaration capability', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/value-entry.ts': "import { Token } from './barrel.js';",
        'packages/alpha/src/type-entry.ts': "import type { Token } from './barrel.js';",
        'packages/alpha/src/barrel.ts': "export { Token } from './token.js';",
        'packages/alpha/src/token.ts':
          'export interface Token { value: string } export const Token = Symbol("Token");',
      });
    });

    it('keeps a merged declaration value-capable for a value import', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/value-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './barrel.js',
          resolvedFile: 'packages/alpha/src/token.ts',
          reExportChain: ['packages/alpha/src/barrel.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('keeps a merged declaration type-capable for a type-only import', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/type-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './barrel.js',
          resolvedFile: 'packages/alpha/src/token.ts',
          reExportChain: ['packages/alpha/src/barrel.ts'],
          typeOnly: true,
        },
      ]);
    });
  });

  describe('import-equals bindings re-exported by name', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/repository-entry.ts':
          "import { repositoryHelper } from './repository.cjs';",
        'packages/alpha/src/repository.cts':
          'import repositoryHelper = require("./helper.cjs"); export { repositoryHelper };',
        'packages/alpha/src/helper.cts': 'export = { value: true };',
        'packages/alpha/src/external-entry.ts': "import { externalHelper } from './external.cjs';",
        'packages/alpha/src/external.cts':
          'import externalHelper = require("external-package"); export { externalHelper };',
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          exports: { '.': './index.d.ts' },
        }),
        'node_modules/external-package/index.d.ts':
          'declare const helper: object; export = helper;',
      });
    });

    it('follows a repository import-equals binding re-exported by name', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/repository-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './repository.cjs',
          resolvedFile: 'packages/alpha/src/helper.cts',
          reExportChain: ['packages/alpha/src/repository.cts'],
          typeOnly: false,
        },
      ]);
    });

    it('follows an external import-equals binding re-exported by name', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/external-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './external.cjs',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/external.cts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('follows a qualified import-equals alias re-exported by name', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { Alias } from './barrel.js';",
      'packages/alpha/src/barrel.ts': [
        "import * as Namespace from './namespace.js';",
        'import Alias = Namespace.Member;',
        'export { Alias };',
      ].join('\n'),
      'packages/alpha/src/namespace.ts': 'export const Member = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/namespace.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  describe('CommonJS re-exports', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/export-import-entry.ts':
          "import { helper } from './export-import.cjs';",
        'packages/alpha/src/export-import.cts':
          'export import helper = require("./repository-helper.cjs");',
        'packages/alpha/src/repository-helper.cts': 'export = { value: true };',
        'packages/alpha/src/export-equals-entry.ts': "import helper from './export-equals.cjs';",
        'packages/alpha/src/export-equals.cts':
          'import helper = require("external-package"); export = helper;',
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          exports: { '.': './index.d.ts' },
        }),
        'node_modules/external-package/index.d.ts':
          'declare const helper: object; export = helper;',
      });
    });

    it('follows a CommonJS export-import re-export', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/export-import-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './export-import.cjs',
          resolvedFile: 'packages/alpha/src/repository-helper.cts',
          reExportChain: ['packages/alpha/src/export-import.cts'],
          typeOnly: false,
        },
      ]);
    });

    it('follows a CommonJS export-equals re-export', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/export-equals-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './export-equals.cjs',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/export-equals.cts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('uses NodeNext defaults when no ancestor tsconfig exists', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'examples/*'\n",
      'examples/demo/package.json': JSON.stringify({
        name: '@fixture/demo',
        type: 'module',
      }),
      'examples/demo/entry.ts': "import { value } from './dependency.js';",
      'examples/demo/dependency.ts': 'export const value = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'examples/demo/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './dependency.js',
        resolvedFile: 'examples/demo/dependency.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('resolves many authored files through one scan session', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/value.ts' },
      }),
      'packages/beta/src/value.ts': 'export const value = true;',
    };
    const fileCount = 100;
    for (let index = 0; index < fileCount; index += 1) {
      files[`packages/alpha/src/entry-${index}.ts`] = "import { value } from '@fixture/beta';";
    }
    const root = createRepository(files);
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    for (let index = 0; index < fileCount; index += 1) {
      expect(resolver.resolve(`packages/alpha/src/entry-${index}.ts`)).toEqual([
        {
          kind: 'repository',
          specifier: '@fixture/beta',
          resolvedFile: 'packages/beta/src/value.ts',
          reExportChain: [],
          typeOnly: false,
        },
      ]);
    }
  });

  it('resolves many config-excluded qualified imports within the standard test timeout', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noLib: true,
          types: [],
        },
        include: ['packages/alpha/src/included.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/included.ts': 'export const included = true;',
    };
    const fileCount = 250;
    for (let index = 0; index < fileCount; index += 1) {
      files[`packages/alpha/src/excluded-${index}.ts`] = [
        `export namespace Public { export interface Hidden${index} { value: string } }`,
        `export type Value = import("./excluded-${index}.js").Public.Hidden${index};`,
      ].join('\n');
    }
    const root = createRepository(files);
    const resolver = createTypeScriptImportResolver({ repoRoot: root });

    for (let index = 0; index < fileCount; index += 1) {
      expect(resolver.resolve(`packages/alpha/src/excluded-${index}.ts`)).toEqual([
        {
          kind: 'repository',
          specifier: `./excluded-${index}.js`,
          resolvedFile: `packages/alpha/src/excluded-${index}.ts`,
          reExportChain: [],
          typeOnly: true,
        },
      ]);
    }
  });

  it('observes source edits between resolver scans', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/first.ts': "import { first } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export { first } from './first-leaf.js'; export { second } from './second-leaf.js';",
      'packages/alpha/src/first-leaf.ts': 'export const first = true;',
      'packages/alpha/src/second-leaf.ts': 'export const second = true;',
    });

    resolveTypeScriptImports({
      repoRoot: root,
      file: 'packages/alpha/src/first.ts',
    });
    writeFileSync(
      join(root, 'packages/alpha/src/first.ts'),
      "import { second } from './barrel.js';",
    );
    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/first.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/second-leaf.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('observes tsconfig path mapping edits between resolver scans', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@target': ['packages/alpha/src/first.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from '@target';",
      'packages/alpha/src/first.ts': 'export const value = 1;',
      'packages/alpha/src/second.ts': 'export const value = 2;',
    });

    resolveTypeScriptImports({
      repoRoot: root,
      file: 'packages/alpha/src/entry.ts',
    });
    writeFileSync(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          baseUrl: '.',
          paths: { '@target': ['packages/alpha/src/second.ts'] },
        },
        include: ['packages/**/*.ts'],
      }),
    );
    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@target',
        resolvedFile: 'packages/alpha/src/second.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('observes workspace package export edits between resolver scans', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from '@fixture/beta';",
      'packages/beta/package.json': JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/first.ts' },
      }),
      'packages/beta/src/first.ts': 'export const value = 1;',
      'packages/beta/src/second.ts': 'export const value = 2;',
    });

    const firstResolver = createTypeScriptImportResolver({ repoRoot: root });
    expect(firstResolver.resolve('packages/alpha/src/entry.ts')).toMatchObject([
      { resolvedFile: 'packages/beta/src/first.ts' },
    ]);
    writeFileSync(
      join(root, 'packages/beta/package.json'),
      JSON.stringify({
        name: '@fixture/beta',
        type: 'module',
        exports: { '.': './src/second.ts' },
      }),
    );
    expect(
      createTypeScriptImportResolver({ repoRoot: root }).resolve('packages/alpha/src/entry.ts'),
    ).toEqual([
      {
        kind: 'repository',
        specifier: '@fixture/beta',
        resolvedFile: 'packages/beta/src/second.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  describe('declarations reached through export-all chains', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/namespace-entry.ts': "import { Tools } from './barrel.js';",
        'packages/alpha/src/destructure-entry.ts': "import { value } from './barrel.js';",
        'packages/alpha/src/barrel.ts': "export * from './declarations.js';",
        'packages/alpha/src/declarations.ts':
          'export namespace Tools { export const enabled = true } const source = { value: true }; export const { value } = source;',
      });
    });

    it('finds a namespace declaration through an export-all chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/namespace-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './barrel.js',
          resolvedFile: 'packages/alpha/src/declarations.ts',
          reExportChain: ['packages/alpha/src/barrel.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('finds a destructuring declaration through an export-all chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/destructure-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './barrel.js',
          resolvedFile: 'packages/alpha/src/declarations.ts',
          reExportChain: ['packages/alpha/src/barrel.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('classifies a default-exported interface as type-only', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import Shape from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export { default } from './shape.js';",
      'packages/alpha/src/shape.ts': 'export default interface Shape { value: string }',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/shape.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  it('classifies an identifier-valued default type export as type-only', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import Shape from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export { default } from './shape.js';",
      'packages/alpha/src/shape.ts': 'type Shape = { value: string }; export default Shape;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/shape.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: true,
      },
    ]);
  });

  describe('unresolved targets hidden by re-export chains', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/named-entry.ts': "import { missing } from './named.js';",
        'packages/alpha/src/named.ts': "export { missing } from './absent.js';",
        'packages/alpha/src/all-entry.ts': "export * from './all.js';",
        'packages/alpha/src/all.ts': "export * from './also-absent.js';",
      });
    });

    it('propagates an unresolved target hidden by a named re-export chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/named-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './absent.js',
          reExportChain: ['packages/alpha/src/named.ts'],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './named.js',
          line: 1,
        },
      ]);
    });

    it('propagates an unresolved target hidden by an export-all re-export chain', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/all-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './also-absent.js',
          reExportChain: ['packages/alpha/src/all.ts'],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './all.js',
          line: 1,
        },
      ]);
    });
  });

  describe('missing exported bindings', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/local-entry.ts': "import { Missing } from './local.js';",
        'packages/alpha/src/local.ts': 'export { Missing };',
        'packages/alpha/src/named-entry.ts': "import { Missing } from './named.js';",
        'packages/alpha/src/named.ts': "export { Missing } from './leaf.js';",
        'packages/alpha/src/all-entry.ts': "import { Missing } from './all.js';",
        'packages/alpha/src/all.ts': "export * from './leaf.js';",
        'packages/alpha/src/leaf.ts': 'export const Present = true;',
      });
    });

    it('reports a missing local exported binding as unresolved', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/local-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './local.js',
          importedName: 'Missing',
          reExportChain: [],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './local.js',
          line: 1,
        },
      ]);
    });

    it('reports a missing named re-exported binding as unresolved', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/named-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './named.js',
          importedName: 'Missing',
          reExportChain: ['packages/alpha/src/named.ts'],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './named.js',
          line: 1,
        },
      ]);
    });

    it('reports a missing export-all binding as unresolved', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/all-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './all.js',
          importedName: 'Missing',
          reExportChain: ['packages/alpha/src/all.ts'],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './all.js',
          line: 1,
        },
      ]);
    });
  });

  describe('TypeScript star export precedence and ambiguity rules', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/default-entry.ts': "import DefaultValue from './default-barrel.js';",
        'packages/alpha/src/default-barrel.ts': "export * from './first.js';",
        'packages/alpha/src/ambiguous-entry.ts': "import { shared } from './ambiguous.js';",
        'packages/alpha/src/ambiguous.ts':
          "export * from './first.js'; export * from './second.js';",
        'packages/alpha/src/explicit-entry.ts': "import { shared } from './explicit.js';",
        'packages/alpha/src/explicit.ts':
          "export * from './first.js'; export { shared } from './second.js';",
        'packages/alpha/src/first.ts': 'export default true; export const shared = 1;',
        'packages/alpha/src/second.ts': 'export const shared = 2;',
      });
    });

    it('does not include default exports from export-all declarations', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/default-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './default-barrel.js',
          importedName: 'default',
          reExportChain: [],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './default-barrel.js',
          line: 1,
        },
      ]);
    });

    it('reports bindings from ambiguous star exports as unresolved', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/ambiguous-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './ambiguous.js',
          importedName: 'shared',
          reExportChain: [],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './ambiguous.js',
          line: 1,
        },
      ]);
    });

    it('gives an explicit named export precedence over star exports', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/explicit-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './explicit.js',
          resolvedFile: 'packages/alpha/src/second.ts',
          reExportChain: ['packages/alpha/src/explicit.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('reports cyclic local re-exports as unresolved without crashing', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { cycle } from './first.js';",
      'packages/alpha/src/first.ts': "import { cycle } from './second.js'; export { cycle };",
      'packages/alpha/src/second.ts': "import { cycle } from './first.js'; export { cycle };",
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './first.js',
        importedName: 'cycle',
        reExportChain: ['packages/alpha/src/first.ts', 'packages/alpha/src/second.ts'],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './first.js',
        line: 1,
      },
    ]);
  });

  it('does not let star exports override invalid explicit exports', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export { target } from './missing-name.js'; export * from './valid.js';",
      'packages/alpha/src/missing-name.ts': 'export const other = true;',
      'packages/alpha/src/valid.ts': 'export const target = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'target',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  describe('star export destination and capability merging', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/external-entry.ts': "import { target } from './external.js';",
        'packages/alpha/src/external.ts':
          "export * from 'external-package/one'; export * from 'external-package/two';",
        'packages/alpha/src/mixed-entry.ts': "import { target } from './mixed.js';",
        'packages/alpha/src/mixed.ts': "export type * from './leaf.js'; export * from './leaf.js';",
        'packages/alpha/src/leaf.ts': 'export const target = true;',
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          type: 'module',
          exports: {
            './one': './one.d.ts',
            './two': './two.d.ts',
          },
        }),
        'node_modules/external-package/one.d.ts': 'export declare const target: boolean;',
        'node_modules/external-package/two.d.ts': 'export declare const target: boolean;',
      });
    });

    it('treats distinct external subpaths exporting one name as ambiguous', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/external-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: './external.js',
          importedName: 'target',
          reExportChain: [],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './external.js',
          line: 1,
        },
      ]);
    });

    it('merges duplicate star paths to one leaf as value-capable', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/mixed-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './mixed.js',
          resolvedFile: 'packages/alpha/src/leaf.ts',
          reExportChain: ['packages/alpha/src/mixed.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('does not let an unresolved local explicit export fall through to a star', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export { target }; export * from './valid.js';",
      'packages/alpha/src/valid.ts': 'export const target = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'target',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('treats distinct Node built-in star destinations as ambiguous', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { delimiter } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export * from 'node:fs'; export * from 'node:path';",
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'delimiter',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('includes only external star modules that export the requested name', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export * from 'external-package/one'; export * from 'external-package/two';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './one': './one.d.ts',
          './two': './two.d.ts',
        },
      }),
      'node_modules/external-package/one.d.ts': 'export declare const other: boolean;',
      'node_modules/external-package/two.d.ts': 'export declare const target: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('recognizes external exports declared through local export lists', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export * from 'external-package/one'; export * from 'external-package/two';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './one': './one.d.ts',
          './two': './two.d.ts',
        },
      }),
      'node_modules/external-package/one.d.ts': 'export declare const other: boolean;',
      'node_modules/external-package/two.d.ts': 'declare const target: boolean; export { target };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('recognizes external namespace re-exports during star filtering', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export * from 'external-package/one'; export * from 'external-package/two';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './one': './one.d.ts',
          './two': './two.d.ts',
        },
      }),
      'node_modules/external-package/one.d.ts': "export * as target from './leaf.js';",
      'node_modules/external-package/two.d.ts': 'export declare const other: boolean;',
      'node_modules/external-package/leaf.d.ts': 'export declare const value: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('recognizes exported import-equals declarations during external star filtering', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export * from 'external-package/one'; export * from 'external-package/two';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        exports: {
          './one': './one.d.cts',
          './two': './two.d.cts',
        },
      }),
      'node_modules/external-package/one.d.cts': 'export import target = require("./helper.cjs");',
      'node_modules/external-package/two.d.cts': 'export declare const other: boolean;',
      'node_modules/external-package/helper.d.cts':
        'declare const helper: object; export = helper;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('rejects nested ambiguous external star exports during membership filtering', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "export * from 'external-package/ambiguous'; export * from 'external-package/other';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './ambiguous': './ambiguous.d.ts',
          './other': './other.d.ts',
        },
      }),
      'node_modules/external-package/ambiguous.d.ts':
        "export * from './first.js'; export * from './second.js';",
      'node_modules/external-package/first.d.ts': 'export declare const target: boolean;',
      'node_modules/external-package/second.d.ts': 'export declare const target: boolean;',
      'node_modules/external-package/other.d.ts': 'export declare const unrelated: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'target',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('resolves one external origin reached through a star cycle', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts':
        "import { target as warm } from './warm.js'; import { target } from './observed.js';",
      'packages/alpha/src/warm.ts':
        "export * from 'external-package/a'; export * from 'external-package/b';",
      'packages/alpha/src/observed.ts': "export * from 'external-package/b';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './a': './a.d.ts',
          './b': './b.d.ts',
          './c': './c.d.ts',
        },
      }),
      'node_modules/external-package/a.d.ts': "export * from './b.js'; export * from './c.js';",
      'node_modules/external-package/b.d.ts': "export * from './a.js';",
      'node_modules/external-package/c.d.ts': 'export declare const target: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './warm.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/warm.ts'],
        typeOnly: false,
      },
      {
        kind: 'external',
        specifier: './observed.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/observed.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('does not cache cycle-pruned single origins as definitive', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts':
        "import { target as warm } from './warm.js'; import { target } from './observed.js';",
      'packages/alpha/src/warm.ts': "export * from 'external-package/y';",
      'packages/alpha/src/observed.ts': "export * from 'external-package/x';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: {
          './x': './x.d.ts',
          './y': './y.d.ts',
          './provider1': './provider1.d.ts',
          './provider2': './provider2.d.ts',
        },
      }),
      'node_modules/external-package/x.d.ts':
        "export * from './y.js'; export * from './provider1.js';",
      'node_modules/external-package/y.d.ts':
        "export * from './x.js'; export * from './provider2.js';",
      'node_modules/external-package/provider1.d.ts': 'export declare const target: boolean;',
      'node_modules/external-package/provider2.d.ts': 'export declare const target: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './warm.js',
        importedName: 'target',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'unresolved',
        specifier: './observed.js',
        importedName: 'target',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './warm.js',
        line: 1,
      },
      {
        kind: 'path-literal',
        specifier: './observed.js',
        line: 1,
      },
    ]);
  });

  it('reports relative imports resolving outside the repository as unresolved', () => {
    const parent = mkdtempSync(join(tmpdir(), 'resolver-escape-'));
    const root = join(parent, 'repository');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(parent, 'outside.ts'), 'export const escaped = true;');
    for (const [file, content] of Object.entries({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { escaped } from '../../../../outside.js';",
    })) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    repositories.push(parent);

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: '../../../../outside.js',
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: '../../../../outside.js',
        line: 1,
      },
    ]);
  });

  describe('external declaration capability through star barrels', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/type-entry.ts': "import { Target } from './types.js';",
        'packages/alpha/src/types.ts': "export * from 'external-package/types';",
        'packages/alpha/src/merged-entry.ts': "import { Token } from './merged.js';",
        'packages/alpha/src/merged.ts': "export * from 'external-package/merged';",
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          type: 'module',
          exports: {
            './types': './types.d.ts',
            './merged': './merged.d.ts',
          },
        }),
        'node_modules/external-package/types.d.ts': 'export interface Target { value: string }',
        'node_modules/external-package/merged.d.ts':
          'export interface Token { value: string } export declare const Token: unique symbol;',
      });
    });

    it('preserves type-only external declaration capability through a star barrel', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/type-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './types.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/types.ts'],
          typeOnly: true,
        },
      ]);
    });

    it('preserves merged external declaration value capability through a star barrel', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/merged-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './merged.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/merged.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  it('merges converging external type and value star paths as value-capable', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { Target } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export * from 'external-package/root';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { './root': './root.d.ts' },
      }),
      'node_modules/external-package/root.d.ts':
        "export type * from './type-path.js'; export * from './value-path.js';",
      'node_modules/external-package/type-path.d.ts': "export * from './leaf.js';",
      'node_modules/external-package/value-path.d.ts': "export * from './leaf.js';",
      'node_modules/external-package/leaf.d.ts':
        'export interface Target { value: string } export declare const Target: unique symbol;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  describe('type-only external named re-exports', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/statement-entry.ts': "import { Target } from './statement.js';",
        'packages/alpha/src/statement.ts': "export * from 'external-package/statement';",
        'packages/alpha/src/element-entry.ts': "import { Target } from './element.js';",
        'packages/alpha/src/element.ts': "export * from 'external-package/element';",
        'node_modules/external-package/package.json': JSON.stringify({
          name: 'external-package',
          type: 'module',
          exports: {
            './statement': './statement.d.ts',
            './element': './element.d.ts',
          },
        }),
        'node_modules/external-package/statement.d.ts': "export type { Target } from './leaf.js';",
        'node_modules/external-package/element.d.ts': "export { type Target } from './leaf.js';",
        'node_modules/external-package/leaf.d.ts':
          'export interface Target { value: string } export declare const Target: unique symbol;',
      });
    });

    it('preserves statement-level type-only capability', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/statement-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './statement.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/statement.ts'],
          typeOnly: true,
        },
      ]);
    });

    it('preserves element-level type-only capability', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/element-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'external',
          specifier: './element.js',
          packageName: 'external-package',
          reExportChain: ['packages/alpha/src/element.ts'],
          typeOnly: true,
        },
      ]);
    });
  });

  describe('converging export-all cycles', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/warm-entry.ts': "export * from './warm-first.js';",
        'packages/alpha/src/observed-entry.ts': "export * from './observed-first.js';",
        'packages/alpha/src/warm-first.ts': "export * from './a.js'; export * from './b.js';",
        'packages/alpha/src/observed-first.ts': "export * from './b.js'; export * from './a.js';",
        'packages/alpha/src/a.ts': "export * from './b.js'; export * from './leaf.js';",
        'packages/alpha/src/b.ts': "export * from './a.js';",
        'packages/alpha/src/leaf.ts': 'export const value = true;',
      });
    });

    it('keeps results complete when the cyclic branch appears first', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/warm-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './warm-first.js',
          resolvedFile: 'packages/alpha/src/leaf.ts',
          reExportChain: ['packages/alpha/src/warm-first.ts', 'packages/alpha/src/a.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('keeps results complete when the converging branch appears first', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/observed-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './observed-first.js',
          resolvedFile: 'packages/alpha/src/leaf.ts',
          reExportChain: ['packages/alpha/src/observed-first.ts', 'packages/alpha/src/a.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  describe('named imports through converging star cycles', () => {
    let root: string;

    beforeEach(() => {
      root = createRepository({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/first-entry.ts': "import { value } from './first-root.js';",
        'packages/alpha/src/second-entry.ts': "import { value } from './second-root.js';",
        'packages/alpha/src/first-root.ts': "export * from './a.js'; export * from './b.js';",
        'packages/alpha/src/second-root.ts': "export * from './b.js'; export * from './a.js';",
        'packages/alpha/src/a.ts': "export * from './b.js'; export * from './leaf.js';",
        'packages/alpha/src/b.ts': "export * from './a.js';",
        'packages/alpha/src/leaf.ts': 'export const value = true;',
      });
    });

    it('resolves one origin when the productive cyclic branch appears first', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/first-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './first-root.js',
          resolvedFile: 'packages/alpha/src/leaf.ts',
          reExportChain: ['packages/alpha/src/first-root.ts', 'packages/alpha/src/a.ts'],
          typeOnly: false,
        },
      ]);
    });

    it('resolves one origin when the other cyclic branch appears first', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/second-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './second-root.js',
          resolvedFile: 'packages/alpha/src/leaf.ts',
          reExportChain: ['packages/alpha/src/second-root.ts', 'packages/alpha/src/a.ts'],
          typeOnly: false,
        },
      ]);
    });
  });

  describe('local export-all capability and repository boundaries', () => {
    let root: string;

    beforeEach(() => {
      const parent = mkdtempSync(join(tmpdir(), 'resolver-export-all-boundary-'));
      root = join(parent, 'repository');
      mkdirSync(root, { recursive: true });
      writeFileSync(join(parent, 'outside.ts'), 'export const escaped = true;');
      for (const [file, content] of Object.entries({
        'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'tsconfig.json': JSON.stringify({
          compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
          include: ['packages/**/*.ts'],
        }),
        'packages/alpha/package.json': JSON.stringify({
          name: '@fixture/alpha',
          type: 'module',
          exports: { '.': './src/index.ts' },
        }),
        'packages/alpha/src/type-entry.ts': "export * from './only-type.js';",
        'packages/alpha/src/only-type.ts': 'export interface OnlyType { value: string }',
        'packages/alpha/src/merged-entry.ts': "export * from './merged.js';",
        'packages/alpha/src/merged.ts':
          'export interface Token { value: string } export const Token = Symbol("Token");',
        'packages/alpha/src/escape-entry.ts': "export * from './escape-barrel.js';",
        'packages/alpha/src/escape-barrel.ts': "export * from '../../../../outside.js';",
      })) {
        const target = join(root, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
      repositories.push(parent);
    });

    it('preserves local type-only capability in export-all traversal', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/type-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './only-type.js',
          resolvedFile: 'packages/alpha/src/only-type.ts',
          reExportChain: [],
          typeOnly: true,
        },
      ]);
    });

    it('preserves local merged type and value capability in export-all traversal', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/merged-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'repository',
          specifier: './merged.js',
          resolvedFile: 'packages/alpha/src/merged.ts',
          reExportChain: [],
          typeOnly: false,
        },
      ]);
    });

    it('reports export-all traversal outside the repository as unresolved', () => {
      expect(
        resolveTypeScriptImports({
          repoRoot: root,
          file: 'packages/alpha/src/escape-entry.ts',
        }),
      ).toEqual([
        {
          kind: 'unresolved',
          specifier: '../../../../outside.js',
          reExportChain: ['packages/alpha/src/escape-barrel.ts'],
          typeOnly: false,
        },
        {
          kind: 'path-literal',
          specifier: './escape-barrel.js',
          line: 1,
        },
      ]);
    });
  });

  it('expands imported bindings in local export lists during export-all traversal', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "export * from './barrel.js';",
      'packages/alpha/src/barrel.ts':
        "import { imported } from './leaf.js'; export const local = true; export { imported };",
      'packages/alpha/src/leaf.ts': 'export const imported = true;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/barrel.ts',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'repository',
        specifier: './barrel.js',
        resolvedFile: 'packages/alpha/src/leaf.ts',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('expands repository export-import declarations during export-all traversal', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.cts': 'export * from "./barrel.cjs";',
      'packages/alpha/src/barrel.cts': 'export import helper = require("./leaf.cjs");',
      'packages/alpha/src/leaf.cts': 'export = { value: true };',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.cts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel.cjs',
        resolvedFile: 'packages/alpha/src/leaf.cts',
        reExportChain: ['packages/alpha/src/barrel.cts'],
        typeOnly: false,
      },
    ]);
  });

  it('expands external export-import declarations during export-all traversal', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.cts': 'export * from "./barrel.cjs";',
      'packages/alpha/src/barrel.cts': 'export import helper = require("external-package");',
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        exports: { '.': './index.d.cts' },
      }),
      'node_modules/external-package/index.d.cts': 'declare const helper: object; export = helper;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.cts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.cjs',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.cts'],
        typeOnly: false,
      },
    ]);
  });

  it('resolves deep linear named export-star chains without stack growth', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from './barrel-0.js';",
    };
    const depth = 2_000;
    for (let index = 0; index < depth; index += 1) {
      files[`packages/alpha/src/barrel-${index}.ts`] =
        index === depth - 1
          ? 'export const value = true;'
          : `export * from './barrel-${index + 1}.js';`;
    }
    const root = createRepository(files);

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './barrel-0.js',
        resolvedFile: `packages/alpha/src/barrel-${depth - 1}.ts`,
        reExportChain: Array.from(
          { length: depth - 1 },
          (_, index) => `packages/alpha/src/barrel-${index}.ts`,
        ),
        typeOnly: false,
      },
    ]);
  });

  it('resolves deep external declaration star chains without stack growth', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export * from 'external-package';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './barrel-0.d.ts' },
      }),
    };
    const depth = 2_000;
    for (let index = 0; index < depth; index += 1) {
      files[`node_modules/external-package/barrel-${index}.d.ts`] =
        index === depth - 1
          ? 'export declare const value: boolean;'
          : `export * from './barrel-${index + 1}.js';`;
    }
    const root = createRepository(files);

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'external',
        specifier: './barrel.js',
        packageName: 'external-package',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
    ]);
  });

  it('resolves deep branching repository star chains without stack growth', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from './barrel-0.js';",
      'packages/alpha/src/irrelevant.ts': 'export const other = true;',
    };
    const depth = 2_000;
    for (let index = 0; index < depth; index += 1) {
      files[`packages/alpha/src/barrel-${index}.ts`] =
        index === depth - 1
          ? 'export const value = true;'
          : `export * from './irrelevant.js'; export * from './barrel-${index + 1}.js';`;
    }
    const root = createRepository(files);

    const edges = resolveTypeScriptImports({
      repoRoot: root,
      file: 'packages/alpha/src/entry.ts',
    });
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      kind: 'repository',
      resolvedFile: `packages/alpha/src/barrel-${depth - 1}.ts`,
      typeOnly: false,
    });
  });

  it('reports many distinct star origins as ambiguous without retaining every origin', () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { value } from './barrel.js';",
    };
    const originCount = 1_200;
    files['packages/alpha/src/barrel.ts'] = Array.from(
      { length: originCount },
      (_, index) => `export * from './origin-${index}.js';`,
    ).join('\n');
    for (let index = 0; index < originCount; index += 1) {
      files[`packages/alpha/src/origin-${index}.ts`] = 'export const value = true;';
    }
    const root = createRepository(files);

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'value',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('reports invalid explicit external named re-exports as unresolved', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { missing } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export { missing } from 'external-package';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './index.d.ts' },
      }),
      'node_modules/external-package/index.d.ts': 'export declare const present: boolean;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'missing',
        reExportChain: ['packages/alpha/src/barrel.ts'],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('keeps renamed exports from one declaration file distinct for ambiguity', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': './src/index.ts' },
      }),
      'packages/alpha/src/entry.ts': "import { target } from './barrel.js';",
      'packages/alpha/src/barrel.ts': "export * from 'external-package';",
      'node_modules/external-package/package.json': JSON.stringify({
        name: 'external-package',
        type: 'module',
        exports: { '.': './root.d.ts' },
      }),
      'node_modules/external-package/root.d.ts': "export * from './a.js'; export * from './b.js';",
      'node_modules/external-package/a.d.ts': "export { x as target } from './leaf.js';",
      'node_modules/external-package/b.d.ts': "export { y as target } from './leaf.js';",
      'node_modules/external-package/leaf.d.ts':
        'export declare const x: 1; export declare const y: 2;',
    });

    expect(
      resolveTypeScriptImports({
        repoRoot: root,
        file: 'packages/alpha/src/entry.ts',
      }),
    ).toEqual([
      {
        kind: 'unresolved',
        specifier: './barrel.js',
        importedName: 'target',
        reExportChain: [],
        typeOnly: false,
      },
      {
        kind: 'path-literal',
        specifier: './barrel.js',
        line: 1,
      },
    ]);
  });

  it('extends tsconfig from a workspace configuration package without installed node_modules', () => {
    const root = createRepository({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - 'tooling/*'\n",
      'tooling/config/package.json': JSON.stringify({ name: '@fixture/config' }),
      'tooling/config/base.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      }),
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        extends: '@fixture/config/base.json',
        include: ['src'],
      }),
      'packages/alpha/src/entry.ts': "import { value } from './value.js';\n",
      'packages/alpha/src/value.ts': 'export const value = 1;\n',
    });

    expect(
      resolveTypeScriptImports({ repoRoot: root, file: 'packages/alpha/src/entry.ts' }),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './value.js',
        resolvedFile: 'packages/alpha/src/value.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('reads installed external tsconfig bases from the dependency root for a snapshot without node_modules', () => {
    const files = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        extends: 'external-config/strict',
        include: ['src'],
      }),
      'packages/alpha/src/entry.ts': "import { value } from './value.js';\n",
      'packages/alpha/src/value.ts': 'export const value = 1;\n',
    };
    const dependencyRoot = createRepository({
      ...files,
      'packages/alpha/node_modules/external-config/package.json': JSON.stringify({
        name: 'external-config',
      }),
      'packages/alpha/node_modules/external-config/strict.json': JSON.stringify({
        extends: './base.json',
      }),
      'packages/alpha/node_modules/external-config/base.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      }),
    });
    const snapshot = createRepository(files);

    expect(() =>
      createTypeScriptImportResolver({ repoRoot: snapshot }).resolve('packages/alpha/src/entry.ts'),
    ).toThrow("File 'external-config/strict' not found.");
    expect(
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './value.js',
        resolvedFile: 'packages/alpha/src/value.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  const missingBaseFiles = {
    'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
    'packages/alpha/tsconfig.json': JSON.stringify({
      extends: 'external-config/strict',
      compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      include: ['src'],
    }),
    'packages/alpha/src/entry.ts': "import { value } from './value.js';\n",
    'packages/alpha/src/value.ts': 'export const value = 1;\n',
  };

  it('resolves a snapshot package that left the workspace without its uninstalled tsconfig base', () => {
    const snapshot = createRepository(missingBaseFiles);
    const dependencyRoot = createRepository({
      'package.json': missingBaseFiles['package.json'],
      'pnpm-workspace.yaml': missingBaseFiles['pnpm-workspace.yaml'],
    });

    expect(
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './value.js',
        resolvedFile: 'packages/alpha/src/value.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('rejects a missing tsconfig base for a snapshot package the workspace still holds', () => {
    const snapshot = createRepository(missingBaseFiles);
    const dependencyRoot = createRepository(missingBaseFiles);

    expect(() =>
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toThrow("File 'external-config/strict' not found.");
  });

  it('rejects a missing base in a nested tsconfig of a package the workspace still holds', () => {
    const files = {
      ...missingBaseFiles,
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src'],
      }),
      'packages/alpha/src/tsconfig.json': JSON.stringify({
        extends: 'external-config/strict',
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      }),
    };
    const snapshot = createRepository(files);
    const dependencyRoot = createRepository(files);

    expect(() =>
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toThrow("File 'external-config/strict' not found.");
  });

  it('resolves a nested tsconfig of a snapshot package that left the workspace without its uninstalled base', () => {
    const snapshot = createRepository({
      ...missingBaseFiles,
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src'],
      }),
      'packages/alpha/src/tsconfig.json': JSON.stringify({
        extends: 'external-config/strict',
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
      }),
    });
    const dependencyRoot = createRepository({
      'package.json': missingBaseFiles['package.json'],
      'pnpm-workspace.yaml': missingBaseFiles['pnpm-workspace.yaml'],
    });

    expect(
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toEqual([
      {
        kind: 'repository',
        specifier: './value.js',
        resolvedFile: 'packages/alpha/src/value.ts',
        reExportChain: [],
        typeOnly: false,
      },
    ]);
  });

  it('rejects a missing tsconfig base for a snapshot package that was never a workspace package', () => {
    const outsideWorkspace = {
      ...missingBaseFiles,
      'pnpm-workspace.yaml': "packages:\n  - 'other/*'\n",
    };
    const snapshot = createRepository(outsideWorkspace);
    const dependencyRoot = createRepository({
      'package.json': outsideWorkspace['package.json'],
      'pnpm-workspace.yaml': outsideWorkspace['pnpm-workspace.yaml'],
    });

    expect(() =>
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toThrow("File 'external-config/strict' not found.");
  });

  it('rejects a missing tsconfig base for a package the workspace still holds under a ./ glob', () => {
    const snapshot = createRepository(missingBaseFiles);
    const dependencyRoot = createRepository({
      ...missingBaseFiles,
      'pnpm-workspace.yaml': "packages:\n  - './packages/*'\n",
    });

    expect(() =>
      createTypeScriptImportResolver({ repoRoot: snapshot, dependencyRoot }).resolve(
        'packages/alpha/src/entry.ts',
      ),
    ).toThrow("File 'external-config/strict' not found.");
  });

  it('matches a fresh resolution in every snapshot that shares a resolution memo', () => {
    const baseFiles = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src', 'tests'],
      }),
      'packages/alpha/tests/entry.test.ts':
        "import { value } from '../src/index.js';\nimport { later } from '../src/later.js';\nimport '@alias/implementation';\nexport const observed = [value, later];\n",
      'packages/alpha/src/index.ts': "export { value } from './implementation.js';\n",
      'packages/alpha/src/implementation.ts': 'export const value = 1;\n',
    };
    const snapshots = [
      createRepository(baseFiles),
      createRepository(baseFiles),
      createRepository({
        ...baseFiles,
        'packages/alpha/src/implementation.ts': "export { value } from './legacy.js';\n",
        'packages/alpha/src/legacy.ts': 'export const value = 2;\n',
      }),
      createRepository({
        ...baseFiles,
        'packages/alpha/src/later.ts': 'export const later = 3;\n',
      }),
      createRepository({
        ...baseFiles,
        'packages/alpha/tsconfig.json': JSON.stringify({
          compilerOptions: {
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            paths: { '@alias/implementation': ['./src/implementation.ts'] },
          },
          include: ['src', 'tests'],
        }),
      }),
      createRepository(baseFiles),
    ];
    const memo = createTypeScriptImportResolutionMemo();

    for (const root of snapshots) {
      expect(
        createTypeScriptImportResolver({ repoRoot: root, memo }).resolve(
          'packages/alpha/tests/entry.test.ts',
        ),
      ).toEqual(
        createTypeScriptImportResolver({ repoRoot: root }).resolve(
          'packages/alpha/tests/entry.test.ts',
        ),
      );
    }
  });

  it('matches a fresh resolution when a snapshot inherits observations outside its changed paths', () => {
    const baseFiles: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha', type: 'module' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['src', 'tests'],
      }),
      'packages/alpha/tests/entry.test.ts':
        "import { value } from '../src/index.js';\nimport { later } from '../src/nested/later.js';\nexport const observed = [value, later];\n",
      'packages/alpha/src/index.ts': "export { value } from './implementation.js';\n",
      'packages/alpha/src/implementation.ts': 'export const value = 1;\n',
    };
    const variants: Record<string, string>[] = [
      baseFiles,
      {
        ...baseFiles,
        'packages/alpha/src/implementation.ts': "export { value } from './legacy.js';\n",
        'packages/alpha/src/legacy.ts': 'export const value = 2;\n',
      },
      {
        ...baseFiles,
        'packages/alpha/src/implementation.ts': "export { value } from './legacy.js';\n",
        'packages/alpha/src/legacy.ts': 'export const value = 2;\n',
        'packages/alpha/src/nested/later.ts': 'export const later = 3;\n',
      },
      baseFiles,
    ];
    const changedPaths = (before: Record<string, string>, after: Record<string, string>) =>
      [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (file) => before[file] !== after[file],
      );
    const memo = createTypeScriptImportResolutionMemo();
    let previous: ReturnType<typeof createTypeScriptImportResolver> | null = null;
    let previousFiles: Record<string, string> | null = null;

    for (const files of variants) {
      const root = createRepository(files);
      const resolver = createTypeScriptImportResolver({
        repoRoot: root,
        memo,
        previousSnapshot:
          previous && previousFiles
            ? {
                observations: previous.snapshotObservations(),
                changedPaths: changedPaths(previousFiles, files),
              }
            : undefined,
      });
      expect(resolver.resolve('packages/alpha/tests/entry.test.ts')).toEqual(
        createTypeScriptImportResolver({ repoRoot: root }).resolve(
          'packages/alpha/tests/entry.test.ts',
        ),
      );
      previous = resolver;
      previousFiles = files;
    }
  });

  it('matches fresh semantic resolutions when a project declaration changes between memo snapshots', () => {
    const files = {
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/alpha/package.json': JSON.stringify({ name: '@fixture/alpha' }),
      'packages/alpha/tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', types: [] },
        include: ['src'],
      }),
      'packages/alpha/src/first.ts': "require('./dependency.js');\n",
      'packages/alpha/src/second.ts': "require('./dependency.js');\n",
      'packages/alpha/src/dependency.ts': 'export const dependency = true;\n',
      'packages/alpha/src/globals.ts': 'export {};\n',
    };
    const snapshots: [string, string, string] = [
      createRepository(files),
      createRepository({
        ...files,
        'packages/alpha/src/globals.ts':
          'export {};\ndeclare global {\n  function require(id: string): unknown;\n}\n',
      }),
      createRepository(files),
    ];
    const memo = createTypeScriptImportResolutionMemo();

    for (const root of snapshots) {
      const memoized = createTypeScriptImportResolver({ repoRoot: root, memo });
      for (const file of ['packages/alpha/src/first.ts', 'packages/alpha/src/second.ts']) {
        expect(memoized.resolve(file)).toEqual(
          createTypeScriptImportResolver({ repoRoot: root }).resolve(file),
        );
      }
    }
    expect(
      createTypeScriptImportResolver({ repoRoot: snapshots[0] }).resolve(
        'packages/alpha/src/first.ts',
      ),
    ).not.toEqual(
      createTypeScriptImportResolver({ repoRoot: snapshots[1] }).resolve(
        'packages/alpha/src/first.ts',
      ),
    );
  });

  it('matches a fresh resolution after a workspace package export map changes between memo snapshots', () => {
    const files = (target: string) => ({
      'package.json': JSON.stringify({ name: 'fixture-root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' },
        include: ['packages/**/*.ts'],
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@fixture/alpha',
        type: 'module',
        exports: { '.': target },
      }),
      'packages/alpha/src/first.ts': 'export const value = 1;\n',
      'packages/alpha/src/second.ts': 'export const value = 2;\n',
      'packages/beta/package.json': JSON.stringify({ name: '@fixture/beta', type: 'module' }),
      'packages/beta/src/entry.ts': "import { value } from '@fixture/alpha';\n",
    });
    const memo = createTypeScriptImportResolutionMemo();

    for (const root of [
      createRepository(files('./src/first.ts')),
      createRepository(files('./src/second.ts')),
    ]) {
      expect(
        createTypeScriptImportResolver({ repoRoot: root, memo }).resolve(
          'packages/beta/src/entry.ts',
        ),
      ).toEqual(
        createTypeScriptImportResolver({ repoRoot: root }).resolve('packages/beta/src/entry.ts'),
      );
    }
  });
});
