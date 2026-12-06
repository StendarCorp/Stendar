import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import * as secretForms from '../src/secret-forms.js';

const packageJsonPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const secretFormSource = fileURLToPath(new URL('../src/secret-forms.ts', import.meta.url));
const program = ts.createProgram([secretFormSource], {
  module: ts.ModuleKind.NodeNext,
  noLib: true,
  types: [],
});
const checker = program.getTypeChecker();
const file = program.getSourceFile(secretFormSource);
const secretFormModule = file === undefined ? undefined : checker.getSymbolAtLocation(file);
const secretFormDeclarations =
  secretFormModule === undefined
    ? []
    : checker
        .getExportsOfModule(secretFormModule)
        .map((entry) => entry.name)
        .sort();

describe('@stendar/core package metadata', () => {
  it('declares engines.node matching the repo Node >=22.12.0 pin', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toBe('>=22.12.0');
  });

  it('keeps the documented runtime and type exports of the secret-forms subpath', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      exports?: Record<string, { types: string; import: string }>;
    };
    expect(pkg.exports?.['./secret-forms']).toEqual({
      types: './dist/secret-forms.d.ts',
      import: './dist/secret-forms.js',
    });
    const runtime = [
      'GROUPED_RECOVERY_CODE',
      'RECOVERY_CODE_ALPHABET',
      'SECRET_FORMS',
      'STENDAR_SECRET_PREFIXES',
    ];
    expect(Object.keys(secretForms).sort()).toEqual(runtime);

    expect(secretFormDeclarations).toEqual([...runtime, 'SecretFormName'].sort());
  });
});
