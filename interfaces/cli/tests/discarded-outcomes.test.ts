import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { packageRoot, probeDirectory, probeProgram } from './type-probe.js';

const probePath = join(probeDirectory, 'discarded-outcome-probe.ts');
const probeSource = [
  "import { Effect } from 'effect';",
  "import { stopRecordedDaemon } from './daemon-launch.js';",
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

const program = probeProgram({
  probes: new Map([[probePath, probeSource]]),
  withPackageSources: true,
});
const checker = program.getTypeChecker();

const namesItsKind = (type: ts.Type): boolean =>
  (type.isUnion() ? type.types : [type]).some((member) => {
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

const cliSourceFiles = program
  .getSourceFiles()
  .filter(
    (sourceFile) =>
      sourceFile.fileName.startsWith(join(packageRoot, 'src')) && sourceFile.fileName !== probePath,
  );
const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : droppedOutcomes(probe);
const cliFindings = cliSourceFiles.flatMap(droppedOutcomes);

describe('a result that names its kind, such as a daemon stop outcome, in the CLI package source', () => {
  it('is reported when a bare statement yields or awaits it and drops it, and not when the code reads it or drops it explicitly with void, Effect.asVoid or Effect.ignore', () => {
    expect(probeFindings).toEqual([
      "src/integration/discarded-outcome-probe.ts:4: yield* stopRecordedDaemon({ stateDirectory: '/state' })",
      "src/integration/discarded-outcome-probe.ts:7: await Effect.runPromise(stopRecordedDaemon({ stateDirectory: '/state' }))",
    ]);
  });

  it('is never dropped by a bare statement in interfaces/cli/src, so every CLI caller decides what each kind means', () => {
    expect(cliSourceFiles.length).toBeGreaterThan(0);
    expect(cliFindings).toEqual([]);
  });
});
