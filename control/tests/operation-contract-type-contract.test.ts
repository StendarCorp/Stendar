import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDirectory = 'tests/fixtures/operation-contract-compile-fail';
const sentinel = 'STENDAR_OPERATION_CONTRACT_TYPE_TEST_SENTINEL';
const namesMarker = 'compiler environment names:';
const reportNames = `data:text/javascript,${encodeURIComponent(
  `process.stderr.write(${JSON.stringify(namesMarker)} + JSON.stringify(Object.keys(process.env).toSorted()) + '\\n');`,
)}`;
let compilerOutput = '';
let compilerStatus: number | null = null;
let compilerEnvironmentNames: unknown;

const compilerErrorIn = (fixture: string): string => {
  const reported: string[] = [];
  let inFixture = false;
  for (const line of compilerOutput.split('\n')) {
    if (!line.startsWith(' ')) inFixture = line.startsWith(`${fixtureDirectory}/${fixture}(`);
    if (inFixture) reported.push(line);
  }
  return reported.join('\n');
};

const errorCodesByDeclaration = (fixture: string): Readonly<Record<string, readonly string[]>> => {
  const lines = readFileSync(resolve(packageRoot, fixtureDirectory, fixture), 'utf8').split('\n');
  const declarationAt = (line: number): string | undefined =>
    lines
      .slice(0, line)
      .map((text) => /^export const (\w+)/u.exec(text)?.[1])
      .findLast((name) => name !== undefined);
  const codes: Record<string, string[]> = Object.fromEntries(
    lines.flatMap((text) => {
      const name = /^export const (\w+)/u.exec(text)?.[1];
      return name === undefined ? [] : [[name, []]];
    }),
  );
  for (const line of compilerOutput.split('\n')) {
    const found = new RegExp(
      `^${fixtureDirectory}/${fixture.replaceAll('.', '\\.')}\\((\\d+),\\d+\\): error (TS\\d+):`,
      'u',
    ).exec(line);
    if (found === null) continue;
    const name = declarationAt(Number(found[1])) ?? 'outside a declaration';
    codes[name] = [...(codes[name] ?? []), found[2] ?? ''];
  }
  return codes;
};

describe('operation contract types', () => {
  beforeAll(() => {
    vi.stubEnv(sentinel, 'inherited');
    const home = isolatedChildEnvironment().HOME;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        reportNames,
        resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(packageRoot, fixtureDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', env: { HOME: home ?? '' }, timeout: 30_000 },
    );
    vi.unstubAllEnvs();
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
    const namesLine = result.stderr.split('\n').find((line) => line.startsWith(namesMarker));
    compilerEnvironmentNames =
      namesLine === undefined ? undefined : JSON.parse(namesLine.slice(namesMarker.length));
  }, 35_000);

  it('runs the compiler with only an isolated HOME from the test environment', () => {
    expect(compilerEnvironmentNames, compilerOutput).toEqual(['HOME']);
  });

  it('refuses to compile a grants authority effect that names no reversal', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('grant-without-reversal.ts')).toContain(
      `Property 'reversals' is missing in type '{ kind: "grants"; }'`,
    );
  });

  it('refuses to compile a grants authority effect whose reversal list is empty', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('grant-with-no-reversals.ts')).toContain("Type '[]' is not assignable");
  });

  it('accepts a result outcome rule that names every kind of its output, and refuses one that leaves a kind out, passed directly or through a variable, or names a kind written into the rule that the output never has', () => {
    expect(compilerStatus).not.toBe(0);
    expect(errorCodesByDeclaration('result-outcome-kind-keys.ts'), compilerOutput).toEqual({
      completeRule: [],
      missingKindRule: ['TS1360'],
      missingKindThroughVariable: ['TS1360'],
      extraKindRule: ['TS2353'],
    });
  });
});

const auditOperationsPath = resolve(packageRoot, 'src/audit/operations.ts');
const auditReadRule = "resultOutcomes: outcomesByAcceptedFlag('rejected')";

describe('the audit read result outcome declaration', () => {
  const written = readFileSync(auditOperationsPath, 'utf8');
  const ruleLine = written.split('\n').findIndex((line) => line.includes(auditReadRule)) + 1;
  let compiled: ts.Program | undefined;
  const parsedConfig = ts.getParsedCommandLineOfConfigFile(
    resolve(packageRoot, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  const options = { ...parsedConfig?.options, noEmit: true };

  const diagnosticsWithRule = (rule: string): readonly string[] => {
    const source = written.replace(auditReadRule, rule);
    const host = ts.createCompilerHost(options, true);
    const readSource = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
      resolve(fileName) === auditOperationsPath
        ? ts.createSourceFile(fileName, source, languageVersion, true)
        : readSource(fileName, languageVersion, onError, shouldCreate);
    compiled = ts.createProgram({
      rootNames: [auditOperationsPath],
      options,
      host,
      ...(compiled === undefined ? {} : { oldProgram: compiled }),
    });
    return ts.getPreEmitDiagnostics(compiled).map((diagnostic) => {
      const at =
        diagnostic.file === undefined || diagnostic.start === undefined
          ? 'no position'
          : `${relative(packageRoot, diagnostic.file.fileName)}:${String(
              diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
            )}`;
      return `${at} TS${String(diagnostic.code)}`;
    });
  };

  it('declares its accepted-flag rule exactly once and compiles as written', () => {
    expect(written.split(auditReadRule)).toHaveLength(2);
    expect(diagnosticsWithRule(auditReadRule)).toEqual([]);
  }, 60_000);

  it.each([
    ['an always-succeeded rule', "resultOutcomes: { kind: 'always-succeeded' as const }", 'TS2322'],
    [
      'a rule by result kind',
      "resultOutcomes: { kind: 'by-result-kind' as const, outcomes: { accepted: 'succeeded' as const } }",
      'TS2322',
    ],
  ])(
    'refuses %s for the audit read output at the declaration itself and nowhere else',
    (_rule, rule, code) => {
      expect(diagnosticsWithRule(rule)).toEqual([
        `src/audit/operations.ts:${String(ruleLine)} ${code}`,
      ]);
    },
    60_000,
  );
});
