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
const vitestNamespace = '*';
const callTimeouts = new Set(['timeout']);
const configTimeouts = new Set(['testTimeout', 'hookTimeout']);
const callBuilders = new Set(['each', 'for', 'skipIf', 'runIf', 'extend']);

type Names = ReadonlyMap<string, string>;

const vitestCall = (expression: ts.Expression, names: Names): string | undefined => {
  if (ts.isIdentifier(expression)) return names.get(expression.text) ?? expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const owner = vitestCall(expression.expression, names);
    return owner === vitestNamespace ? expression.name.text : owner;
  }
  if (ts.isCallExpression(expression)) return vitestCall(expression.expression, names);
  if (ts.isParenthesizedExpression(expression)) return vitestCall(expression.expression, names);
  if (ts.isConditionalExpression(expression))
    return [expression.whenTrue, expression.whenFalse]
      .map((branch) => vitestCall(branch, names))
      .find((name) => name !== undefined && testCalls.has(name));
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

const vitestNames = (
  parsed: ts.SourceFile,
  constants: ReadonlyMap<string, ts.Expression>,
): Names => {
  const names = new Map<string, string>();
  for (const statement of parsed.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== 'vitest'
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) names.set(bindings.name.text, vitestNamespace);
    else
      for (const { name, propertyName } of bindings.elements)
        if (propertyName !== undefined) names.set(name.text, propertyName.text);
  }
  for (const [name, initializer] of constants) {
    const called = vitestCall(initializer, names);
    if (called !== undefined && testCalls.has(called)) names.set(name, called);
  }
  return names;
};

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

const settingsIn = (
  argument: ts.Expression,
  names: ReadonlySet<string>,
  constants: ReadonlyMap<string, ts.Expression>,
): ts.Node[] => {
  const settings = ts.isIdentifier(argument) ? constants.get(argument.text) : argument;
  return settings !== undefined && ts.isObjectLiteralExpression(settings)
    ? settingsNamed(settings, names)
    : [argument];
};

const timeoutExpressions = (
  call: ts.CallExpression,
  constants: ReadonlyMap<string, ts.Expression>,
  names: Names,
): ts.Node[] => {
  const [settings, second, third] = call.arguments;
  if (setsVitestConfig(call) && settings !== undefined)
    return settingsIn(settings, configTimeouts, constants);
  const name = vitestCall(call.expression, names) ?? '';
  if (buildsAnotherCall(call)) return [];
  if (hookCalls.has(name)) return second === undefined ? [] : [second];
  if (!testCalls.has(name) || second === undefined || ts.isFunctionLike(second)) {
    return testCalls.has(name) && third !== undefined ? [third] : [];
  }
  if (ts.isObjectLiteralExpression(second) || (third !== undefined && ts.isFunctionLike(third)))
    return settingsIn(second, callTimeouts, constants);
  return third === undefined ? [] : [third];
};

export const declaredTestTimeouts = (file: string, source: string): DeclaredTestTimeouts => {
  const parsed = parseScript(file, source);
  if (parsed === undefined) return { milliseconds: [], unread: [] };
  const constants = constantsOf(parsed);
  const names = vitestNames(parsed, constants);
  const milliseconds: number[] = [];
  const unread: string[] = [];
  const read = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      for (const declared of timeoutExpressions(node, constants, names)) {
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
