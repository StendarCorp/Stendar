import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const probePath = join(packageRoot, 'src', 'integration', 'discarded-outcome-probe.ts');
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
  '',
].join('\n');

const program = (() => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
    fileName === probePath
      ? ts.createSourceFile(fileName, probeSource, languageVersion, true)
      : getSourceFile(fileName, languageVersion, onError, shouldCreate);
  host.fileExists = (fileName) => fileName === probePath || fileExists(fileName);
  host.readFile = (fileName) => (fileName === probePath ? probeSource : readFile(fileName));
  return ts.createProgram([...parsed.fileNames, probePath], options, host);
})();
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

const sourceFiles = program
  .getSourceFiles()
  .filter(
    (sourceFile) =>
      sourceFile.fileName.startsWith(join(packageRoot, 'src')) && sourceFile.fileName !== probePath,
  );
const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : droppedOutcomes(probe);
const sourceFindings = sourceFiles.flatMap(droppedOutcomes);

describe('a result that names its kind, such as a daemon stop outcome', () => {
  it('is reported when a statement yields or awaits it and drops it, and not when the code reads it', () => {
    expect(probeFindings).toEqual([
      "src/integration/discarded-outcome-probe.ts:4: yield* stopRecordedDaemon({ stateDirectory: '/state' })",
      "src/integration/discarded-outcome-probe.ts:7: await Effect.runPromise(stopRecordedDaemon({ stateDirectory: '/state' }))",
    ]);
  });

  it('is never dropped by a statement in the CLI source, so every caller decides what each kind means', () => {
    expect(sourceFiles.length).toBeGreaterThan(0);
    expect(sourceFindings).toEqual([]);
  });
});
