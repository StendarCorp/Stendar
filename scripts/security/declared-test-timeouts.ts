import ts from 'typescript';
import { parseScript } from '../ci/typescript-source.ts';

export interface DeclaredTestTimeouts {
  readonly milliseconds: readonly number[];
  readonly unread: readonly string[];
}

const testCalls = new Set(['it', 'test', 'describe', 'suite']);
const hookCalls = new Set([
  'beforeAll',
  'beforeEach',
  'afterAll',
  'afterEach',
  'onTestFinished',
  'onTestFailed',
]);
const callTimeouts = new Set(['timeout']);
const configTimeouts = new Set(['testTimeout', 'hookTimeout']);
const callBuilders = new Set(['each', 'for', 'skipIf', 'runIf', 'extend']);

const calledName = (expression: ts.Expression): string | undefined => {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return calledName(expression.expression);
  if (ts.isCallExpression(expression)) return calledName(expression.expression);
  return undefined;
};

const buildsAnotherCall = ({ expression }: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(expression) && callBuilders.has(expression.name.text);

const constantsOf = (parsed: ts.SourceFile): ReadonlyMap<string, ts.Expression> =>
  new Map(
    parsed.statements
      .filter(ts.isVariableStatement)
      .filter(({ declarationList }) => (declarationList.flags & ts.NodeFlags.Const) !== 0)
      .flatMap(({ declarationList }) => declarationList.declarations)
      .flatMap(({ name, initializer }) =>
        ts.isIdentifier(name) && initializer !== undefined ? [[name.text, initializer]] : [],
      ),
  );

const valueOf = (
  node: ts.Expression,
  constants: ReadonlyMap<string, ts.Expression>,
): number | undefined => {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isParenthesizedExpression(node)) return valueOf(node.expression, constants);
  if (ts.isIdentifier(node)) {
    const initializer = constants.get(node.text);
    return initializer === undefined || initializer === node
      ? undefined
      : valueOf(initializer, constants);
  }
  if (!ts.isBinaryExpression(node)) return undefined;
  const left = valueOf(node.left, constants);
  const right = valueOf(node.right, constants);
  if (left === undefined || right === undefined) return undefined;
  if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right;
  if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right;
  return undefined;
};

const settingsNamed = (
  settings: ts.ObjectLiteralExpression,
  names: ReadonlySet<string>,
): ts.Node[] =>
  settings.properties.flatMap((property): ts.Node[] => {
    if (ts.isSpreadAssignment(property)) return [property];
    if (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)) return [property];
    if (!names.has(property.name.text)) return [];
    return [ts.isPropertyAssignment(property) ? property.initializer : property];
  });

const setsVitestConfig = ({ expression }: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(expression) && expression.name.text === 'setConfig';

const timeoutExpressions = (call: ts.CallExpression): ts.Node[] => {
  const [settings] = call.arguments;
  if (setsVitestConfig(call) && settings !== undefined)
    return ts.isObjectLiteralExpression(settings)
      ? settingsNamed(settings, configTimeouts)
      : [settings];
  const name = calledName(call.expression) ?? '';
  const hook = hookCalls.has(name);
  if ((!hook && !testCalls.has(name)) || buildsAnotherCall(call)) return [];
  return call.arguments.slice(1).flatMap((argument, index): ts.Node[] => {
    if (ts.isObjectLiteralExpression(argument)) return settingsNamed(argument, callTimeouts);
    const follows = hook || index > 0;
    return follows && !ts.isFunctionLike(argument) ? [argument] : [];
  });
};

export const declaredTestTimeouts = (file: string, source: string): DeclaredTestTimeouts => {
  const parsed = parseScript(file, source);
  if (parsed === undefined) return { milliseconds: [], unread: [] };
  const constants = constantsOf(parsed);
  const milliseconds: number[] = [];
  const unread: string[] = [];
  const read = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      for (const declared of timeoutExpressions(node)) {
        const value = ts.isExpression(declared) ? valueOf(declared, constants) : undefined;
        if (value === undefined) unread.push(declared.getText(parsed));
        else milliseconds.push(value);
      }
    }
    ts.forEachChild(node, read);
  };
  read(parsed);
  return { milliseconds, unread };
};
