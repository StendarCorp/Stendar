import ts from 'typescript';

import { parseScript } from './typescript-source.ts';

interface Position {
  readonly line: number;
  readonly column: number;
}

interface EntryRange {
  readonly start: Position;
  readonly end: { readonly line: number; readonly column: number | null };
}

interface SourcePlace {
  readonly start: Position;
  readonly firstMapped: Position;
}

export interface SourceConstruct extends SourcePlace {
  readonly kind: string;
  readonly ways: number;
}

export interface SourceConstructs {
  readonly lines: readonly SourceConstruct[];
  readonly functions: readonly SourceConstruct[];
  readonly branches: readonly SourceConstruct[];
  readonly compilesToMore: string | undefined;
}

export interface MapEntry {
  readonly range: EntryRange;
  readonly kind: string;
  readonly hits: readonly number[];
}

export const LINE = 'line';
export const FUNCTION = 'function';
export const branchKind = (type: string, ways: number): string =>
  `${type} branch with ${ways} ${ways === 1 ? 'way' : 'ways'}`;

const statementKinds: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.DebuggerStatement,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.ThrowStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.LabeledStatement,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.SwitchStatement,
]);

const logicalOperators: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

const isLogical = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && logicalOperators.has(node.operatorToken.kind);

const isAssignment = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;

function isAssignmentTarget(node: ts.Node, parent: ts.Node, parentIsTarget: boolean): boolean {
  if (isAssignment(parent)) return node === parent.left;
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent))
    return node === parent.initializer;
  if (ts.isPropertyAssignment(parent)) return parentIsTarget && node === parent.initializer;
  return (
    parentIsTarget &&
    (isWrapper(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent))
  );
}

const isDeclaredOnly = (node: ts.Node): boolean =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword) === true;

const isWrapper = (
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.NonNullExpression
  | ts.TypeAssertion =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isTypeAssertionExpression(node);

const unwrapped = (node: ts.Expression): ts.Expression =>
  isWrapper(node) ? unwrapped(node.expression) : node;

function leftmostOperand(wrapped: ts.Expression): ts.Expression {
  const node = unwrapped(wrapped);
  if (ts.isBinaryExpression(node)) return leftmostOperand(node.left);
  if (ts.isConditionalExpression(node)) return leftmostOperand(node.condition);
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node)
  )
    return leftmostOperand(node.expression);
  return node;
}

function firstMapped(expression: ts.Expression): ts.Node {
  const node = leftmostOperand(expression);
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    ? (node.parameters[0] ?? node.body)
    : node;
}

const isUseStrict = ({ expression }: ts.ExpressionStatement): boolean =>
  ts.isStringLiteral(expression) && expression.text === 'use strict';

function typeScriptOnlyCode(node: ts.Node): string | undefined {
  if (ts.isEnumDeclaration(node)) return 'an enum';
  if (ts.isModuleDeclaration(node)) return 'a namespace';
  if (ts.isParameter(node) && ts.isParameterPropertyDeclaration(node, node.parent))
    return 'a parameter property';
  return undefined;
}

function logicalOperands(wrapped: ts.Expression): number {
  const node = unwrapped(wrapped);
  return isLogical(node) ? logicalOperands(node.left) + logicalOperands(node.right) : 1;
}

export function sourceConstructs(path: string, text: string): SourceConstructs {
  const source = parseScript(path, text);
  if (source === undefined)
    throw new TypeError(
      `${path} has a coverage map but is no JavaScript or TypeScript file. Leave it out of the source files.`,
    );
  const statements: SourceConstruct[] = [];
  const functions: SourceConstruct[] = [];
  const branches: SourceConstruct[] = [];
  const startOf = (node: ts.Node): Position => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { line: line + 1, column: character };
  };
  let compilesToMore: string | undefined;
  const placeOf = (node: ts.Node, mapped = node): SourcePlace => ({
    start: startOf(node),
    firstMapped: startOf(mapped),
  });
  const expressionPlace = (expression: ts.Expression): SourcePlace =>
    placeOf(unwrapped(expression), leftmostOperand(expression));
  const addStatement = (place: SourcePlace): void => {
    statements.push({ ...place, kind: LINE, ways: 1 });
  };
  const addFunction = (place: SourcePlace): void => {
    functions.push({ ...place, kind: FUNCTION, ways: 1 });
  };
  const addBranch = (type: string, place: SourcePlace, ways: number): void => {
    branches.push({ ...place, kind: branchKind(type, ways), ways });
  };
  const addFieldValues = ({ members }: ts.ClassLikeDeclaration): void => {
    for (const member of members)
      if (ts.isPropertyDeclaration(member) && member.initializer && !isDeclaredOnly(member))
        addStatement(expressionPlace(member.initializer));
  };
  const visit = (node: ts.Node, insideLogical: boolean, isTarget: boolean): void => {
    if (isDeclaredOnly(node)) return;
    compilesToMore ??= typeScriptOnlyCode(node);
    if (ts.isExpressionStatement(node)) {
      if (!isUseStrict(node)) addStatement(placeOf(node, firstMapped(node.expression)));
    } else if (statementKinds.has(node.kind)) addStatement(placeOf(node));
    if (ts.isVariableDeclaration(node) && node.initializer)
      addStatement(expressionPlace(node.initializer));
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      const body = expressionPlace(node.body);
      addStatement(body);
      addFunction(body);
    } else if (ts.isFunctionLike(node) && 'body' in node && node.body) {
      addFunction(placeOf(node.body));
    }
    if (ts.isIfStatement(node)) addBranch('if', placeOf(node), 2);
    if (ts.isSwitchStatement(node) && node.caseBlock.clauses.length > 0)
      addBranch('switch', placeOf(node), node.caseBlock.clauses.length);
    if (ts.isConditionalExpression(node)) addBranch('cond-expr', expressionPlace(node), 2);
    if (isLogical(node) && !insideLogical)
      addBranch('binary-expr', expressionPlace(node), logicalOperands(node));
    if ((ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer)
      addBranch('default-arg', placeOf(node.name), 1);
    if (ts.isShorthandPropertyAssignment(node) && node.objectAssignmentInitializer)
      addBranch('default-arg', placeOf(node.name), 1);
    if (isTarget && isAssignment(node)) addBranch('default-arg', placeOf(node.left), 1);
    const childInsideLogical = isLogical(node) || (isWrapper(node) && insideLogical);
    ts.forEachChild(node, (child) => {
      if (ts.isClassLike(node) && child === node.members[0]) addFieldValues(node);
      visit(child, childInsideLogical, isAssignmentTarget(child, node, isTarget));
    });
  };
  visit(source, false, false);
  return { lines: statements, functions, branches, compilesToMore };
}

const isAtOrBefore = (left: Position, right: Position): boolean =>
  left.line < right.line || (left.line === right.line && left.column <= right.column);

const isSamePosition = (left: Position, right: Position): boolean =>
  left.line === right.line && left.column === right.column;

const fits = (construct: SourceConstruct, { range, kind }: MapEntry): boolean =>
  construct.kind === kind &&
  isAtOrBefore(range.start, construct.firstMapped) &&
  isAtOrBefore(construct.firstMapped, {
    line: range.end.line,
    column: range.end.column ?? Infinity,
  });

export function whyNotWhole(
  constructs: readonly SourceConstruct[],
  entries: readonly MapEntry[],
): string | undefined {
  if (entries.length !== constructs.length)
    return `it lists ${entries.length} and the source has ${constructs.length}`;
  const places = constructs.map((construct, index) => ({ construct, entry: entries[index] }));
  for (const [index, { construct, entry }] of places.entries()) {
    if (entry === undefined || !fits(construct, entry))
      return `number ${index + 1} of its list is not the ${construct.kind} on line ${construct.start.line}`;
    const other = places
      .slice(index + 1)
      .find(
        (later) =>
          fits(later.construct, entry) &&
          later.entry !== undefined &&
          fits(construct, later.entry) &&
          !isSamePosition(construct.firstMapped, later.construct.firstMapped),
      );
    if (other !== undefined)
      return `its entries for the ${construct.kind} on line ${construct.start.line} and the ${other.construct.kind} on line ${other.construct.start.line} could be swapped`;
  }
  return undefined;
}
