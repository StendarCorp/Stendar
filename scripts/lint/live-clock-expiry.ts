import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { parseScript } from '../ci/typescript-source.ts';
import { importedSourceFile, listedOwner } from './owner-modules.ts';
import type { JsonValue } from './plugin-api.ts';

export interface Span {
  readonly start: number;
  readonly end: number;
}

interface FixedExpiry extends Span {
  readonly key: string;
}

interface ValueImport extends Span {
  readonly file: string;
}

interface ModuleFacts {
  readonly valueImports: readonly ValueImport[];
  readonly fixedExpiries: readonly FixedExpiry[];
}

interface ImportedExpiry {
  readonly at: Span;
  readonly file: string;
  readonly expiry: FixedExpiry;
}

export interface LiveClockFindings {
  readonly own: readonly FixedExpiry[];
  readonly imported: readonly ImportedExpiry[];
}

type Value =
  | { readonly kind: 'fixed' }
  | { readonly kind: 'static'; readonly value: string | number }
  | { readonly kind: 'unknown' };

const expiryKey = /expir|^notAfter$|^validUntil$/iu;
const calendarDate = /^\d{4}-\d{2}-\d{2}(?:T|$)/u;
const testPath = /(?:^|[/\\])tests[/\\]/u;
const unknown: Value = { kind: 'unknown' };
const fixed: Value = { kind: 'fixed' };
const dateFactories: ReadonlySet<string> = new Set(['Date.UTC', 'Date.parse']);

const factsCache = new Map<string, ModuleFacts | undefined>();

function testModule(specifier: string, importer: string): string | undefined {
  const file = importedSourceFile(specifier, importer);
  return file !== undefined && testPath.test(file) ? file : undefined;
}

function typeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function typeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  return (
    clause !== undefined &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  );
}

function moduleSpecifierOf(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) && !typeOnlyImport(node))
    return ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
  if (ts.isExportDeclaration(node) && !typeOnlyExport(node))
    return node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : undefined;
  if (
    ts.isImportEqualsDeclaration(node) &&
    !node.isTypeOnly &&
    ts.isExternalModuleReference(node.moduleReference)
  )
    return ts.isStringLiteral(node.moduleReference.expression)
      ? node.moduleReference.expression.text
      : undefined;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [first] = node.arguments;
    return first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
  }
  return undefined;
}

function nameText(name: ts.PropertyName | ts.BindingName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text;
  return undefined;
}

function bindsName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindsName(element.name, name),
  );
}

function importsName(clause: ts.ImportClause, name: string): boolean {
  if (clause.name?.text === name) return true;
  const bindings = clause.namedBindings;
  if (bindings === undefined) return false;
  return ts.isNamespaceImport(bindings)
    ? bindings.name.text === name
    : bindings.elements.some((element) => element.name.text === name);
}

function declaresName(node: ts.Node, name: string): 'const' | 'other' | undefined {
  if (ts.isVariableStatement(node)) {
    const declaration = node.declarationList.declarations.find((candidate) =>
      bindsName(candidate.name, name),
    );
    if (declaration === undefined) return undefined;
    return ts.isIdentifier(declaration.name) &&
      (node.declarationList.flags & ts.NodeFlags.Const) !== 0
      ? 'const'
      : 'other';
  }
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isModuleDeclaration(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name) &&
    node.name.text === name
  )
    return 'other';
  if (ts.isImportDeclaration(node) && node.importClause !== undefined)
    return importsName(node.importClause, name) ? 'other' : undefined;
  if (ts.isImportEqualsDeclaration(node) && node.name.text === name) return 'other';
  return undefined;
}

function shadows(scope: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(scope) && scope.parameters.some((p) => bindsName(p.name, name)))
    return true;
  if (ts.isCatchClause(scope) && scope.variableDeclaration !== undefined)
    return bindsName(scope.variableDeclaration.name, name);
  return (
    (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) &&
    scope.initializer !== undefined &&
    ts.isVariableDeclarationList(scope.initializer) &&
    scope.initializer.declarations.some((declaration) => bindsName(declaration.name, name))
  );
}

function constInitializer(identifier: ts.Identifier): ts.VariableDeclaration | undefined {
  const name = identifier.text;
  for (let scope: ts.Node | undefined = identifier.parent; scope !== undefined; ) {
    if (shadows(scope, name)) return undefined;
    const statements =
      ts.isSourceFile(scope) ||
      ts.isBlock(scope) ||
      ts.isModuleBlock(scope) ||
      ts.isCaseClause(scope) ||
      ts.isDefaultClause(scope)
        ? scope.statements
        : undefined;
    for (const statement of statements ?? []) {
      const declared = declaresName(statement, name);
      if (declared === 'other') return undefined;
      if (declared === 'const' && ts.isVariableStatement(statement))
        return statement.declarationList.declarations.find((declaration) =>
          bindsName(declaration.name, name),
        );
    }
    scope = scope.parent;
  }
  return undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = current.expression;
  return current;
}

function calleePath(node: ts.Expression): string | undefined {
  const callee = unwrap(node);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) {
    const object = calleePath(callee.expression);
    return object === undefined ? undefined : `${object}.${callee.name.text}`;
  }
  return undefined;
}

function combine(values: readonly Value[], join: (parts: readonly (string | number)[]) => Value) {
  if (values.some((value) => value.kind === 'unknown')) return unknown;
  if (values.some((value) => value.kind === 'fixed')) return fixed;
  return join(values.flatMap((value) => (value.kind === 'static' ? [value.value] : [])));
}

function arithmetic(operator: ts.SyntaxKind, left: string | number, right: string | number): Value {
  if (operator === ts.SyntaxKind.PlusToken)
    return {
      kind: 'static',
      value:
        typeof left === 'number' && typeof right === 'number' ? left + right : `${left}${right}`,
    };
  if (typeof left !== 'number' || typeof right !== 'number') return unknown;
  if (operator === ts.SyntaxKind.MinusToken) return { kind: 'static', value: left - right };
  if (operator === ts.SyntaxKind.AsteriskToken) return { kind: 'static', value: left * right };
  return unknown;
}

function dateConstruction(args: readonly ts.Expression[], seen: Set<ts.Node>): Value {
  if (args.length === 0) return unknown;
  return combine(
    args.map((arg) => evaluate(arg, seen)),
    () => fixed,
  );
}

function evaluate(node: ts.Expression, seen: Set<ts.Node>): Value {
  const expression = unwrap(node);
  if (ts.isStringLiteralLike(expression)) return { kind: 'static', value: expression.text };
  if (ts.isNumericLiteral(expression)) return { kind: 'static', value: Number(expression.text) };
  if (ts.isPrefixUnaryExpression(expression)) {
    const operand = evaluate(expression.operand, seen);
    if (operand.kind !== 'static' || typeof operand.value !== 'number') return operand;
    if (expression.operator === ts.SyntaxKind.MinusToken)
      return { kind: 'static', value: -operand.value };
    return expression.operator === ts.SyntaxKind.PlusToken ? operand : unknown;
  }
  if (ts.isTemplateExpression(expression))
    return combine(
      [
        { kind: 'static', value: expression.head.text },
        ...expression.templateSpans.flatMap((span): Value[] => [
          evaluate(span.expression, seen),
          { kind: 'static', value: span.literal.text },
        ]),
      ],
      (parts) => ({ kind: 'static', value: parts.join('') }),
    );
  if (ts.isBinaryExpression(expression)) {
    const operator = expression.operatorToken.kind;
    return combine([evaluate(expression.left, seen), evaluate(expression.right, seen)], (parts) => {
      const [left, right] = parts;
      return left === undefined || right === undefined
        ? unknown
        : arithmetic(operator, left, right);
    });
  }
  if (ts.isConditionalExpression(expression)) {
    const branches = [evaluate(expression.whenTrue, seen), evaluate(expression.whenFalse, seen)];
    return combine(branches, () => unknown);
  }
  if (ts.isIdentifier(expression)) {
    const declaration = constInitializer(expression);
    if (declaration?.initializer === undefined || seen.has(declaration)) return unknown;
    seen.add(declaration);
    return evaluate(declaration.initializer, seen);
  }
  if (ts.isNewExpression(expression))
    return calleePath(expression.expression) === 'Date'
      ? dateConstruction(expression.arguments ?? [], seen)
      : unknown;
  if (ts.isCallExpression(expression)) {
    const callee = calleePath(expression.expression);
    if (callee === 'Date') return unknown;
    if (callee !== undefined && dateFactories.has(callee))
      return dateConstruction(expression.arguments, seen);
    const receiver = unwrap(expression.expression);
    if (
      (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver)) &&
      evaluate(receiver.expression, seen).kind === 'fixed'
    )
      return fixed;
    const args = expression.arguments.map((arg) => evaluate(arg, seen));
    return args.some((arg) => arg.kind === 'fixed') ? combine(args, () => unknown) : unknown;
  }
  return unknown;
}

function fixedDate(node: ts.Expression): boolean {
  const value = evaluate(node, new Set());
  return (
    value.kind === 'fixed' ||
    (value.kind === 'static' && typeof value.value === 'string' && calendarDate.test(value.value))
  );
}

function expiryNamedConst(node: ts.Expression): boolean {
  const expression = unwrap(node);
  if (!ts.isIdentifier(expression)) return false;
  const declaration = constInitializer(expression);
  return (
    declaration !== undefined &&
    ts.isIdentifier(declaration.name) &&
    expiryKey.test(declaration.name.text)
  );
}

function expirySite(node: ts.Node): { key: string; value: ts.Expression } | undefined {
  if (ts.isPropertyAssignment(node)) {
    const key = nameText(node.name);
    if (key === undefined || !expiryKey.test(key) || expiryNamedConst(node.initializer))
      return undefined;
    return { key, value: node.initializer };
  }
  if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
    const key = nameText(node.name);
    const constant =
      ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
    return key !== undefined && constant && expiryKey.test(key)
      ? { key, value: node.initializer }
      : undefined;
  }
  return undefined;
}

function analyse(file: string, text: string): ModuleFacts | undefined {
  const source = parseScript(file, text);
  if (source === undefined) return undefined;
  const valueImports: ValueImport[] = [];
  const fixedExpiries: FixedExpiry[] = [];
  const visit = (node: ts.Node): void => {
    const specifier = moduleSpecifierOf(node);
    const imported = specifier === undefined ? undefined : testModule(specifier, file);
    if (imported !== undefined)
      valueImports.push({ file: imported, start: node.getStart(source), end: node.getEnd() });
    const site = expirySite(node);
    if (site !== undefined && fixedDate(site.value))
      fixedExpiries.push({
        key: site.key,
        start: site.value.getStart(source),
        end: site.value.getEnd(),
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { valueImports, fixedExpiries };
}

function factsOf(file: string): ModuleFacts | undefined {
  if (!factsCache.has(file))
    factsCache.set(file, existsSync(file) ? analyse(file, readFileSync(file, 'utf8')) : undefined);
  return factsCache.get(file);
}

function reachesLiveClock(
  file: string,
  facts: ModuleFacts,
  liveClocks: JsonValue | undefined,
): boolean {
  if (listedOwner(liveClocks, file)) return true;
  const visited = new Set<string>([file]);
  const pending = facts.valueImports.map((edge) => edge.file);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next)) continue;
    visited.add(next);
    if (listedOwner(liveClocks, next)) return true;
    pending.push(...(factsOf(next)?.valueImports.map((edge) => edge.file) ?? []));
  }
  return false;
}

export interface ClockLists {
  readonly liveClocks: JsonValue | undefined;
  readonly fixedDates: JsonValue | undefined;
}

function expiriesBehind(
  entry: string,
  lists: ClockLists,
): readonly { file: string; expiry: FixedExpiry }[] {
  const found: { file: string; expiry: FixedExpiry }[] = [];
  const visited = new Set<string>();
  const pending = [entry];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next)) continue;
    visited.add(next);
    const facts = factsOf(next);
    if (facts === undefined || reachesLiveClock(next, facts, lists.liveClocks)) continue;
    if (!listedOwner(lists.fixedDates, next)) {
      const keys = new Set<string>();
      for (const expiry of facts.fixedExpiries) {
        if (!keys.has(expiry.key)) found.push({ file: next, expiry });
        keys.add(expiry.key);
      }
    }
    pending.push(...facts.valueImports.map((edge) => edge.file));
  }
  return found;
}

export function liveClockFindings(
  file: string,
  text: string,
  lists: ClockLists,
): LiveClockFindings | undefined {
  if (listedOwner(lists.fixedDates, file)) return undefined;
  const facts = analyse(file, text);
  if (facts === undefined || !reachesLiveClock(file, facts, lists.liveClocks)) return undefined;
  return {
    own: facts.fixedExpiries,
    imported: facts.valueImports.flatMap((edge) =>
      expiriesBehind(edge.file, lists).map(({ file: holder, expiry }) => ({
        at: edge,
        file: holder,
        expiry,
      })),
    ),
  };
}
