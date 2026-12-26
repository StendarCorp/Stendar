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

export interface SourceConstruct {
  readonly start: Position;
  readonly kind: string;
  readonly ways: number;
}

export interface SourceConstructs {
  readonly statements: readonly SourceConstruct[];
  readonly functions: readonly SourceConstruct[];
  readonly branches: readonly SourceConstruct[];
}

export interface MapEntry {
  readonly range: EntryRange;
  readonly kind: string;
  readonly hits: readonly number[];
}

interface Placement {
  readonly entry: MapEntry;
  readonly index: number | null;
  readonly takenBefore: boolean;
}

export const LINE = 'line';
export const FUNCTION = 'function';
export const branchKind = (type: string, ways: number): string =>
  `${type} branch with ${ways} ${ways === 1 ? 'way' : 'ways'}`;

const statementKinds: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.ExpressionStatement,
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
  const addStatement = (node: ts.Node): void => {
    statements.push({ start: startOf(node), kind: LINE, ways: 1 });
  };
  const addFunction = (node: ts.Node): void => {
    functions.push({ start: startOf(node), kind: FUNCTION, ways: 1 });
  };
  const addBranch = (type: string, node: ts.Node, ways: number): void => {
    branches.push({ start: startOf(node), kind: branchKind(type, ways), ways });
  };
  const visit = (node: ts.Node, insideLogical: boolean): void => {
    if (isDeclaredOnly(node)) return;
    if (statementKinds.has(node.kind)) addStatement(node);
    if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.initializer)
      addStatement(leftmostOperand(node.initializer));
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      const body = leftmostOperand(node.body);
      addStatement(body);
      addFunction(body);
    } else if (ts.isFunctionLike(node) && 'body' in node && node.body) {
      addFunction(node.body);
    }
    if (ts.isIfStatement(node)) addBranch('if', node, 2);
    if (ts.isSwitchStatement(node)) addBranch('switch', node, node.caseBlock.clauses.length);
    if (ts.isConditionalExpression(node)) addBranch('cond-expr', leftmostOperand(node), 2);
    if (isLogical(node) && !insideLogical)
      addBranch('binary-expr', leftmostOperand(node), logicalOperands(node));
    if ((ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer)
      addBranch('default-arg', node.name, 1);
    const childInsideLogical = isLogical(node) || (isWrapper(node) && insideLogical);
    ts.forEachChild(node, (child) => {
      visit(child, childInsideLogical);
    });
  };
  visit(source, false);
  return { statements, functions, branches };
}

const isAtOrBefore = (left: Position, right: Position): boolean =>
  left.line < right.line || (left.line === right.line && left.column <= right.column);

const startsInside = ({ start }: SourceConstruct, range: EntryRange): boolean =>
  isAtOrBefore(range.start, start) &&
  isAtOrBefore(start, { line: range.end.line, column: range.end.column ?? Infinity });

const coversSameConstruct = (left: EntryRange, right: EntryRange): boolean =>
  (left.start.line === right.start.line && left.start.column === right.start.column) ||
  Math.abs(left.end.line - right.end.line) <= 1;

export function placeInSourceOrder(
  constructs: readonly SourceConstruct[],
  entries: readonly MapEntry[],
): readonly Placement[] {
  const taken = new Map<number, EntryRange>();
  let previous = -1;
  return entries.map((entry) => {
    const { range, kind } = entry;
    const fits = (construct: SourceConstruct): boolean =>
      construct.kind === kind && startsInside(construct, range);
    const next = constructs.findIndex((construct, index) => index > previous && fits(construct));
    const index = next === -1 ? constructs.findIndex(fits) : next;
    if (index === -1) return { entry, index: null, takenBefore: false };
    const earlier = taken.get(index);
    const takenBefore = earlier !== undefined && !coversSameConstruct(earlier, range);
    if (!takenBefore) {
      taken.set(index, range);
      previous = index;
    }
    return { entry, index, takenBefore };
  });
}
