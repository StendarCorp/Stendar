import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let compilerOutput = '';
let compilerStatus: number | null = null;

describe('coordinator transaction context type contract', () => {
  beforeAll(() => {
    const project = resolve(packageRoot, 'tests/fixtures/coordinator-compile-fail/tsconfig.json');
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        project,
        '--pretty',
        'false',
      ],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('rejects calling an audit append without a transaction context', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('audit-append-without-context.ts');
    expect(compilerOutput).toContain('Expected 2 arguments, but got 1');
  });

  it('rejects calling an owner write without a transaction context', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('coordinator-write-without-context.ts');
    expect(compilerOutput).toContain('Expected 2 arguments, but got 1');
  });

  it('rejects asynchronous participant operations', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('coordinator-async-operation.ts');
    expect(compilerOutput).toContain('not assignable to type');
  });

  it('rejects a decision that names no answer for a stop or answers one with another reason, checks a proposal nobody opened or only looked at, or commits a decision nobody checked', () => {
    const rejected = compilerOutput
      .split('\n')
      .filter((line) => line.includes('proposal-decision-without-stop-check.ts'));

    expect(rejected).toHaveLength(5);
    expect(compilerOutput).toContain(
      `Type 'AwaitingProposal<"view">' is not assignable to type 'AwaitingProposalDecision'`,
    );
    expect(compilerOutput).toContain("Property 'whenStopped' is missing");
    expect(compilerOutput).toContain(
      `Type '"not_allowed"' is not assignable to type '"emergency_stop"'`,
    );
    expect(compilerOutput).toContain("Property '[AwaitingProposalTypeId]' is missing");
    expect(compilerOutput).toContain("Property '[ReadyDecisionTypeId]' is missing");
  });

  it('exposes no private-key export operation on protected secret custody', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerOutput).toContain('protected-secret-private-export.ts');
    expect(compilerOutput).toContain(
      "Property 'exportPrivateMaterial' does not exist on type 'ProtectedSecretCustodyResource'",
    );
  });
});

const sourceRoot = join(packageRoot, 'src');
const probePath = join(sourceRoot, 'coordination', 'dropped-clock-refusal-probe.ts');
const probeSource = [
  "import { Effect } from 'effect';",
  "import type { OutcomeRecording, OutcomeRecordingInput } from './outcome-recording.js';",
  'declare const recording: OutcomeRecording;',
  'declare const outcome: OutcomeRecordingInput;',
  'export const dropped = Effect.gen(function* () {',
  '  yield* recording.commitOutcome(outcome);',
  '});',
  'export const read = Effect.gen(function* () {',
  '  const committed = yield* recording.commitOutcome(outcome);',
  '  return committed.kind;',
  '});',
  '',
].join('\n');

const controlProgram = (): ts.Program => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
    fileName === probePath
      ? ts.createSourceFile(fileName, probeSource, languageVersion, true)
      : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  return ts.createProgram([...parsed.fileNames, probePath], options, host);
};

const program = controlProgram();
const checker = program.getTypeChecker();

const canRefuseForTheClock = (type: ts.Type): boolean =>
  (type.isUnion() ? type.types : [type]).some((member) => {
    const kind = member.getProperty('kind');
    if (kind === undefined) return false;
    const kindType = checker.getTypeOfSymbol(kind);
    return (kindType.isUnion() ? kindType.types : [kindType]).some(
      (part) => part.isStringLiteral() && part.value === 'clock_uncertain',
    );
  });

const droppedRefusals = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isExpressionStatement(node) &&
      canRefuseForTheClock(checker.getTypeAtLocation(node.expression))
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      found.push(`${relative(packageRoot, sourceFile.fileName)}:${String(line + 1)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

const controlSourceFiles = program
  .getSourceFiles()
  .filter(({ fileName }) => fileName.startsWith(sourceRoot) && fileName !== probePath);

const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : droppedRefusals(probe);
const controlFindings = controlSourceFiles.flatMap(droppedRefusals);

describe('a control result that can be refused because the clock is uncertain', () => {
  it('is reported when a bare statement drops it and not when the code reads it', () => {
    expect(probeFindings).toEqual(['src/coordination/dropped-clock-refusal-probe.ts:6']);
  });

  it('is never dropped in the control source, so every caller decides what happens to the refused write', () => {
    expect(controlSourceFiles.length).toBeGreaterThan(0);
    expect(controlFindings).toEqual([]);
  });
});

const sourcesUsing = (name: string): string[] =>
  controlSourceFiles
    .filter((sourceFile) => {
      let isUsed = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === name) isUsed = true;
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
      return isUsed;
    })
    .map(({ fileName }) => relative(sourceRoot, fileName))
    .sort();

describe('the way every route reaches a proposal it answers', () => {
  it.each([
    [
      'readActiveProposalAssignment',
      ['authority/proposals/assembly.ts', 'coordination/proposal-decision.ts'],
    ],
    [
      'readLatestProposalAssignment',
      [
        'authority/proposals/assembly.ts',
        'coordination/messaging-channel.ts',
        'coordination/messaging-delivery.ts',
        'coordination/paired-phone.ts',
        'coordination/proposal-decision.ts',
      ],
    ],
    [
      'listActiveProposalAssignmentsForHuman',
      [
        'authority/proposals/assembly.ts',
        'coordination/messaging-delivery.ts',
        'coordination/paired-phone.ts',
      ],
    ],
    [
      'recordProposalDecision',
      ['authority/proposals/assembly.ts', 'coordination/proposal-decision.ts'],
    ],
  ])(
    'keeps %s with the one opening of a proposal and with what only shows, sends or lists it',
    (name, users) => {
      expect(sourcesUsing(name)).toEqual(users);
    },
  );
});
