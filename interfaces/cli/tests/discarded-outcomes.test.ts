import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { packageRoot, probeDirectory, probeProgram } from './type-probe.js';

const probePath = join(probeDirectory, 'discarded-outcome-probe.ts');
const probeSource = [
  "import { Effect } from 'effect';",
  "import { stopRecordedDaemon } from './daemon-launch.js';",
  "import type { HeldProcessLock } from './process-lock.js';",
  'declare const lock: HeldProcessLock;',
  'export const released = async (): Promise<void> => {',
  '  await lock.release();',
  '};',
  'export const releasedWithOtherWork = async (other: Promise<void>): Promise<void> => {',
  '  await Promise.all([lock.release(), other]);',
  '};',
  'export const readRelease = async (): Promise<string> => {',
  '  const given = await lock.release();',
  '  return given.kind;',
  '};',
  'export const yielded = Effect.gen(function* () {',
  "  yield* stopRecordedDaemon({ stateDirectory: '/state' });",
  '});',
  'export const awaited = async () => {',
  "  await Effect.runPromise(stopRecordedDaemon({ stateDirectory: '/state' }));",
  '};',
  'export const read = Effect.gen(function* () {',
  "  const stopped = yield* stopRecordedDaemon({ stateDirectory: '/state' });",
  '  return stopped.kind;',
  '});',
  'export const voided = async () => {',
  "  void (await Effect.runPromise(stopRecordedDaemon({ stateDirectory: '/state' })));",
  '};',
  'export const asVoid = Effect.gen(function* () {',
  "  yield* stopRecordedDaemon({ stateDirectory: '/state' }).pipe(Effect.asVoid);",
  '});',
  'export const ignored = Effect.gen(function* () {',
  "  yield* Effect.ignore(stopRecordedDaemon({ stateDirectory: '/state' }));",
  '});',
  '',
].join('\n');

const mcpSources = join(packageRoot, '../../ai/mcp/src');

const program = probeProgram({
  probes: new Map([[probePath, probeSource]]),
  withPackageSources: true,
  otherSources: ts.sys.readDirectory(mcpSources, ['.ts']),
});
const checker = program.getTypeChecker();

const namesItsKind = (type: ts.Type): boolean =>
  (type.isUnion() ? type.types : [type]).some((member) => {
    if (checker.isArrayLikeType(member)) {
      const elements = checker.getIndexTypeOfType(member, ts.IndexKind.Number);
      return elements !== undefined && namesItsKind(elements);
    }
    const kind = member.getProperty('kind');
    if (kind === undefined) return false;
    const kindType = checker.getTypeOfSymbol(kind);
    return (kindType.isUnion() ? kindType.types : [kindType]).every((part) =>
      part.isStringLiteral(),
    );
  });

const dropsResult = (expression: ts.Expression): boolean =>
  (ts.isYieldExpression(expression) && expression.asteriskToken !== undefined) ||
  ts.isAwaitExpression(expression) ||
  ts.isCallExpression(expression);

const droppedOutcomes = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isExpressionStatement(node) &&
      dropsResult(node.expression) &&
      namesItsKind(checker.getTypeAtLocation(node.expression))
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      found.push(
        `${relative(packageRoot, sourceFile.fileName)}:${String(line + 1)}: ${node.expression.getText(sourceFile)}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

const sourceFilesIn = (directory: string) =>
  program
    .getSourceFiles()
    .filter(({ fileName }) => fileName.startsWith(`${directory}${sep}`) && fileName !== probePath);
const cliSourceFiles = sourceFilesIn(join(packageRoot, 'src'));
const mcpSourceFiles = sourceFilesIn(mcpSources);
const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : droppedOutcomes(probe);
const cliFindings = cliSourceFiles.flatMap(droppedOutcomes);

describe('a result that names its kind, such as a daemon stop outcome or a lock release, in the CLI package source', () => {
  it('is reported when a bare statement yields or awaits it and drops it, alone or beside other work, and not when the code reads it or drops it explicitly with void, Effect.asVoid or Effect.ignore', () => {
    expect(probeFindings).toEqual([
      'src/integration/discarded-outcome-probe.ts:6: await lock.release()',
      'src/integration/discarded-outcome-probe.ts:9: await Promise.all([lock.release(), other])',
      "src/integration/discarded-outcome-probe.ts:16: yield* stopRecordedDaemon({ stateDirectory: '/state' })",
      "src/integration/discarded-outcome-probe.ts:19: await Effect.runPromise(stopRecordedDaemon({ stateDirectory: '/state' }))",
    ]);
  });

  it('is never dropped by a bare statement in interfaces/cli/src, so every CLI caller decides what each kind means', () => {
    expect(cliSourceFiles.length).toBeGreaterThan(0);
    expect(cliFindings).toEqual([]);
  });

  it('is never dropped by a bare statement in ai/mcp/src, so every tool decides what each answer to its call means', () => {
    expect(mcpSourceFiles.length).toBeGreaterThan(0);
    expect(mcpSourceFiles.flatMap(droppedOutcomes)).toEqual([]);
  });
});
