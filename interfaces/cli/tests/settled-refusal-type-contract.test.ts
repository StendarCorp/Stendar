import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDirectory = resolve(packageRoot, 'tests/fixtures/settled-refusal-compile-fail');
const fixturePath = resolve(fixtureDirectory, 'refusal-copy.ts');

const refusedDeclarations: Readonly<Record<string, string>> = {
  bareMessage: 'TS2739',
  copiedShape: 'TS2741',
  afterTheRead: 'TS2322',
  afterTheSecretRead: 'TS2322',
  consentWithoutTheBrand: 'TS2739',
  stringOutcomeAfterTheRead: 'TS2322',
  keyReadAfterTheLines: 'TS2322',
  typedAheadPickedByTheCaller: 'TS2322',
  typedAheadOfTheOldKeyPrompt: 'TS2353',
  typedAheadCopiedShape: 'TS2741',
};

interface DeclarationLines {
  readonly name: string;
  readonly first: number;
  readonly last: number;
}

const declarationLines = (): readonly DeclarationLines[] => {
  const source = ts.createSourceFile(
    fixturePath,
    readFileSync(fixturePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  return source.statements.flatMap((statement) => {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      return [];
    }
    const lineOf = (position: number): number =>
      source.getLineAndCharacterOfPosition(position).line + 1;
    return statement.declarationList.declarations.flatMap((declaration) =>
      ts.isIdentifier(declaration.name)
        ? [
            {
              name: declaration.name.text,
              first: lineOf(statement.getStart()),
              last: lineOf(statement.getEnd()),
            },
          ]
        : [],
    );
  });
};

describe('settled refusal type contract', () => {
  it('refuses a bare message, a copy of every public field, and a string outcome wherever a prompt read the terminal, and a type-ahead treatment a secret prompt picks itself, each with its own error and no other, so a refusal must come from an exported constructor and a ruling from the marker rule', () => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(fixtureDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const errors = output.split('\n').flatMap((line) => {
      const found = /^(.*)\((\d+),\d+\): error (TS\d+):/u.exec(line);
      return found === null
        ? []
        : [{ file: found[1] ?? '', line: Number(found[2]), code: found[3] ?? '' }];
    });
    const declarations = declarationLines();
    const placed = errors.map((error) => {
      const declaration = error.file.endsWith('refusal-copy.ts')
        ? declarations.find((lines) => error.line >= lines.first && error.line <= lines.last)
        : undefined;
      return `${declaration?.name ?? `${error.file}:${String(error.line)}`} ${error.code}`;
    });

    expect(result.status, output).not.toBe(0);
    expect(declarations.map((lines) => lines.name).toSorted(), output).toEqual(
      Object.keys(refusedDeclarations).toSorted(),
    );
    expect(placed.toSorted(), output).toEqual(
      Object.entries(refusedDeclarations)
        .map(([name, code]) => `${name} ${code}`)
        .toSorted(),
    );
  }, 35_000);
});
