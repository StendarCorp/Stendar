import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import {
  derivePackageExportMaps,
  isRecord,
  type PackageExportMap,
} from '../ci/repository-facts.ts';
import { parseScript } from '../ci/typescript-source.ts';
import { importedSourceFile, listedOwner, repositoryPath } from './owner-modules.ts';
import { isJsonObject, stringArray, type JsonValue } from './plugin-api.ts';

export interface Span {
  readonly start: number;
  readonly end: number;
}

interface FixedExpiry extends Span {
  readonly key: string;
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

export interface ClockLists {
  readonly liveClocks: JsonValue | undefined;
  readonly fixedDates: JsonValue | undefined;
}

type Value =
  | { readonly kind: 'fixed' }
  | { readonly kind: 'static'; readonly value: string | number }
  | { readonly kind: 'unknown' };

type Binding =
  | { readonly kind: 'declaration'; readonly node: ts.Node; readonly name: string }
  | {
      readonly kind: 'import';
      readonly file: string;
      readonly name: string;
      readonly statement: ts.ImportDeclaration | ts.ImportEqualsDeclaration;
    };

interface Holder {
  readonly file: string;
  readonly node: ts.Node;
}

interface ModuleFacts {
  readonly source: ts.SourceFile;
  readonly valueImports: readonly string[];
  readonly startsDaemon: boolean;
  readonly fixedExpiries: readonly FixedExpiry[];
}

const expiryKey = /expir|^notAfter$|^validUntil$/iu;
const calendarDate = /^\d{4}-\d{2}-\d{2}(?:T|$)/u;
const testPath = /(?:^|[/\\])tests[/\\]/u;
const unknown: Value = { kind: 'unknown' };
const fixed: Value = { kind: 'fixed' };
const dateFactories: ReadonlySet<string> = new Set(['Date.UTC', 'Date.parse']);
const everyExport = '*';
const daemonStartArgv = ['daemon', 'start'] as const;
const fallbackOperators: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

function daemonStarts(lists: ClockLists, file: string): readonly string[] {
  const path = repositoryPath(file);
  return (Array.isArray(lists.liveClocks) ? lists.liveClocks : []).flatMap((entry) =>
    isJsonObject(entry) && entry.path === path ? (stringArray(entry.exports) ?? []) : [],
  );
}

function wholeLiveClock(lists: ClockLists, file: string): boolean {
  const path = repositoryPath(file);
  return (Array.isArray(lists.liveClocks) ? lists.liveClocks : []).some(
    (entry) => isJsonObject(entry) && entry.path === path && entry.exports === undefined,
  );
}

const repositoryRoot = resolve(import.meta.dirname, '../..');
let packageExports: readonly PackageExportMap[] | undefined;

function builtEntry(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  if (!isRecord(entry)) return undefined;
  const chosen = entry.import ?? entry.default;
  return typeof chosen === 'string' ? chosen : undefined;
}

function workspaceSourceFile(specifier: string): string | undefined {
  packageExports ??= derivePackageExportMaps(repositoryRoot);
  for (const { packagePath, packageName, exports } of packageExports) {
    if (specifier !== packageName && !specifier.startsWith(`${packageName}/`)) continue;
    const subpath = `.${specifier.slice(packageName.length)}`;
    const entry = builtEntry(
      isRecord(exports) && Object.keys(exports).some((key) => key.startsWith('.'))
        ? exports[subpath]
        : subpath === '.'
          ? exports
          : undefined,
    );
    if (entry === undefined) return undefined;
    const source = join(
      repositoryRoot,
      packagePath,
      entry.replace(/^\.\/dist\//u, './src/').replace(/\.js$/u, '.ts'),
    );
    return existsSync(source) ? source : undefined;
  }
  return undefined;
}

export function daemonStartModule(specifier: string, importer: string): string | undefined {
  return importedSourceFile(specifier, importer) ?? workspaceSourceFile(specifier);
}

export function daemonStartCommand(node: ts.Node): boolean {
  if (!ts.isArrayLiteralExpression(node)) return false;
  const words = node.elements.map((element) =>
    ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)
      ? element.text
      : undefined,
  );
  return words.some(
    (word, index) => word === daemonStartArgv[0] && words[index + 1] === daemonStartArgv[1],
  );
}

function importsDaemonStart(node: ts.Node, file: string, lists: ClockLists): boolean {
  const specifier = moduleSpecifierOf(node);
  const target = specifier === undefined ? undefined : daemonStartModule(specifier, file);
  const starts = target === undefined ? [] : daemonStarts(lists, target);
  if (starts.length === 0) return false;
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause === undefined) return false;
    if (clause.name !== undefined && starts.includes('default')) return true;
    const bindings = clause.namedBindings;
    if (bindings === undefined) return false;
    return (
      ts.isNamespaceImport(bindings) ||
      bindings.elements.some(
        (element) =>
          !element.isTypeOnly && starts.includes((element.propertyName ?? element.name).text),
      )
    );
  }
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    return (
      clause === undefined ||
      ts.isNamespaceExport(clause) ||
      clause.elements.some(
        (element) =>
          !element.isTypeOnly && starts.includes((element.propertyName ?? element.name).text),
      )
    );
  }
  return true;
}

const sourceCache = new Map<string, ts.SourceFile | undefined>();
const factsCache = new Map<string, ModuleFacts | undefined>();

function testModule(specifier: string, importer: string): string | undefined {
  const file = importedSourceFile(specifier, importer);
  return file !== undefined && testPath.test(file) ? file : undefined;
}

function sourceOf(file: string): ts.SourceFile | undefined {
  if (!sourceCache.has(file))
    sourceCache.set(
      file,
      existsSync(file) ? parseScript(file, readFileSync(file, 'utf8')) : undefined,
    );
  return sourceCache.get(file);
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

function stringSpecifier(node: ts.Expression | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function moduleSpecifierOf(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) && !typeOnlyImport(node))
    return stringSpecifier(node.moduleSpecifier);
  if (ts.isExportDeclaration(node) && !typeOnlyExport(node))
    return stringSpecifier(node.moduleSpecifier);
  if (
    ts.isImportEqualsDeclaration(node) &&
    !node.isTypeOnly &&
    ts.isExternalModuleReference(node.moduleReference)
  )
    return stringSpecifier(node.moduleReference.expression);
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    return stringSpecifier(node.arguments[0]);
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

function importedName(clause: ts.ImportClause, name: string): string | undefined {
  if (clause.name?.text === name) return 'default';
  const bindings = clause.namedBindings;
  if (bindings === undefined) return undefined;
  if (ts.isNamespaceImport(bindings)) return bindings.name.text === name ? everyExport : undefined;
  const element = bindings.elements.find((candidate) => candidate.name.text === name);
  if (element === undefined) return undefined;
  return element.isTypeOnly ? undefined : (element.propertyName ?? element.name).text;
}

function statementBinding(statement: ts.Statement, name: string): Binding | 'shadowed' | undefined {
  if (ts.isVariableStatement(statement)) {
    const declaration = statement.declarationList.declarations.find((candidate) =>
      bindsName(candidate.name, name),
    );
    return declaration === undefined ? undefined : { kind: 'declaration', node: declaration, name };
  }
  if (
    (ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) &&
    statement.name?.text === name
  )
    return { kind: 'declaration', node: statement, name };
  if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name))
    return statement.name.text === name ? 'shadowed' : undefined;
  if (ts.isImportEqualsDeclaration(statement)) {
    if (statement.name.text !== name) return undefined;
    const specifier = moduleSpecifierOf(statement);
    const file =
      specifier === undefined
        ? undefined
        : testModule(specifier, statement.getSourceFile().fileName);
    return file === undefined ? 'shadowed' : { kind: 'import', file, name: everyExport, statement };
  }
  if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) return undefined;
  const imported = importedName(statement.importClause, name);
  if (imported === undefined) return undefined;
  const specifier = stringSpecifier(statement.moduleSpecifier);
  const file =
    specifier === undefined ? undefined : testModule(specifier, statement.getSourceFile().fileName);
  if (file === undefined || typeOnlyImport(statement)) return 'shadowed';
  const namespace = imported === everyExport ? undefined : reexportedNamespace(file, imported);
  return namespace === undefined
    ? { kind: 'import', file, name: imported, statement }
    : { kind: 'import', file: namespace, name: everyExport, statement };
}

const namespaceCache = new Map<string, string | undefined>();

function reexportedNamespace(file: string, name: string): string | undefined {
  const key = `${file}\u0000${name}`;
  if (!namespaceCache.has(key)) namespaceCache.set(key, namespaceReexport(file, name, new Set()));
  return namespaceCache.get(key);
}

function namespaceReexport(file: string, name: string, visited: Set<string>): string | undefined {
  const key = `${file}\u0000${name}`;
  const source = sourceOf(file);
  if (source === undefined || visited.has(key)) return undefined;
  visited.add(key);
  const starTargets: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || typeOnlyExport(statement)) continue;
    const specifier = stringSpecifier(statement.moduleSpecifier);
    const from = specifier === undefined ? undefined : testModule(specifier, file);
    const clause = statement.exportClause;
    if (clause === undefined) {
      if (from !== undefined && name !== 'default') starTargets.push(from);
      continue;
    }
    if (ts.isNamespaceExport(clause)) {
      if (clause.name.text === name) return from;
      continue;
    }
    const element = clause.elements.find(
      (candidate) => !candidate.isTypeOnly && candidate.name.text === name,
    );
    if (element === undefined) continue;
    const original = (element.propertyName ?? element.name).text;
    if (specifier !== undefined)
      return from === undefined ? undefined : namespaceReexport(from, original, visited);
    for (const local of source.statements) {
      const binding = statementBinding(local, original);
      if (binding !== undefined)
        return binding !== 'shadowed' && binding.kind === 'import' && binding.name === everyExport
          ? binding.file
          : undefined;
    }
    return undefined;
  }
  for (const from of starTargets) {
    const target = namespaceReexport(from, name, visited);
    if (target !== undefined) return target;
  }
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

function scopeStatements(scope: ts.Node): readonly ts.Statement[] {
  if (
    ts.isSourceFile(scope) ||
    ts.isBlock(scope) ||
    ts.isModuleBlock(scope) ||
    ts.isCaseClause(scope) ||
    ts.isDefaultClause(scope)
  )
    return scope.statements;
  return [];
}

function bindingOf(identifier: ts.Identifier): Binding | undefined {
  const name = identifier.text;
  for (let scope: ts.Node | undefined = identifier.parent; scope !== undefined; ) {
    if (shadows(scope, name)) return undefined;
    for (const statement of scopeStatements(scope)) {
      const binding = statementBinding(statement, name);
      if (binding === 'shadowed') return undefined;
      if (binding !== undefined) return binding;
    }
    scope = scope.parent;
  }
  return undefined;
}

function constDeclaration(node: ts.Node): ts.VariableDeclaration | undefined {
  return ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    ts.isVariableDeclarationList(node.parent) &&
    (node.parent.flags & ts.NodeFlags.Const) !== 0
    ? node
    : undefined;
}

function hasModifier(node: ts.Statement, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind)
  );
}

function exported(node: ts.Statement): boolean {
  return hasModifier(node, ts.SyntaxKind.ExportKeyword);
}

function defaultDeclaration(node: ts.Statement): boolean {
  return (
    (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
    exported(node) &&
    hasModifier(node, ts.SyntaxKind.DefaultKeyword)
  );
}

function exportTarget(file: string, name: string, visited: Set<string>): Holder | undefined {
  const key = `${file}\u0000${name}`;
  const source = sourceOf(file);
  if (source === undefined || visited.has(key)) return undefined;
  visited.add(key);
  const local = (localName: string): Holder | undefined => {
    for (const statement of source.statements) {
      const binding = statementBinding(statement, localName);
      if (binding === 'shadowed') return undefined;
      if (binding?.kind === 'declaration') return { file, node: binding.node };
      if (binding?.kind === 'import') return exportTarget(binding.file, binding.name, visited);
    }
    return undefined;
  };
  const starTargets: string[] = [];
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals && name === 'default')
      return { file, node: statement.expression };
    if (defaultDeclaration(statement)) {
      if (name === 'default') return { file, node: statement };
    } else if (exported(statement)) {
      const binding = statementBinding(statement, name);
      if (binding !== undefined && binding !== 'shadowed' && binding.kind === 'declaration')
        return { file, node: binding.node };
    }
    if (!ts.isExportDeclaration(statement) || typeOnlyExport(statement)) continue;
    const specifier = stringSpecifier(statement.moduleSpecifier);
    const from = specifier === undefined ? undefined : testModule(specifier, file);
    const clause = statement.exportClause;
    if (clause === undefined) {
      if (from !== undefined && name !== 'default') starTargets.push(from);
      continue;
    }
    if (!ts.isNamedExports(clause)) continue;
    const element = clause.elements.find(
      (candidate) => !candidate.isTypeOnly && candidate.name.text === name,
    );
    if (element === undefined) continue;
    const original = (element.propertyName ?? element.name).text;
    if (specifier === undefined) return local(original);
    return from === undefined ? undefined : exportTarget(from, original, visited);
  }
  for (const from of starTargets) {
    const target = exportTarget(from, name, visited);
    if (target !== undefined) return target;
  }
  return undefined;
}

function exportedNames(file: string): readonly string[] {
  const source = sourceOf(file);
  if (source === undefined) return [];
  return source.statements.flatMap((statement): string[] => {
    if (ts.isExportAssignment(statement)) return ['default'];
    if (ts.isExportDeclaration(statement) && statement.exportClause === undefined) return [];
    if (ts.isExportDeclaration(statement))
      return statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [];
    if (defaultDeclaration(statement)) return ['default'];
    if (!exported(statement)) return [];
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
      );
    return (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
      ? [statement.name.text]
      : [];
  });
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

function staticProperty(name: ts.PropertyName | undefined): string | undefined {
  if (name === undefined) return undefined;
  return ts.isComputedPropertyName(name) ? stringSpecifier(name.expression) : nameText(name);
}

function selectedProperty(element: ts.BindingElement): string | undefined {
  if (element.dotDotDotToken !== undefined) return undefined;
  return element.propertyName === undefined
    ? nameText(element.name)
    : staticProperty(element.propertyName);
}

function destructuredFrom(declaration: ts.VariableDeclaration, name: string) {
  if (!ts.isObjectBindingPattern(declaration.name) || declaration.initializer === undefined)
    return undefined;
  const element = declaration.name.elements.find(
    (candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === name,
  );
  const property = element === undefined ? undefined : selectedProperty(element);
  return property === undefined ? undefined : { source: declaration.initializer, property };
}

function namespaceSelection(identifier: ts.Identifier): readonly string[] | undefined {
  const parent = identifier.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === identifier)
    return [parent.name.text];
  if (ts.isElementAccessExpression(parent) && parent.expression === identifier) {
    const property = stringSpecifier(parent.argumentExpression);
    return property === undefined ? undefined : [property];
  }
  if (
    !ts.isVariableDeclaration(parent) ||
    parent.initializer !== identifier ||
    !ts.isObjectBindingPattern(parent.name)
  )
    return undefined;
  const properties = parent.name.elements.map(selectedProperty);
  return properties.every((property) => property !== undefined) ? properties : undefined;
}

function pinned(value: Value): boolean {
  return (
    value.kind === 'fixed' ||
    (value.kind === 'static' && typeof value.value === 'string' && calendarDate.test(value.value))
  );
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

class Evaluator {
  private readonly active = new Set<ts.Node>();

  private readonly lists: ClockLists;

  constructor(lists: ClockLists) {
    this.lists = lists;
  }

  value(node: ts.Expression): Value {
    const expression = unwrap(node);
    if (ts.isStringLiteralLike(expression)) return { kind: 'static', value: expression.text };
    if (ts.isNumericLiteral(expression)) return { kind: 'static', value: Number(expression.text) };
    if (ts.isPrefixUnaryExpression(expression)) return this.prefix(expression);
    if (ts.isTemplateExpression(expression)) return this.template(expression);
    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind;
      if (fallbackOperators.has(operator)) return this.either(expression.left, expression.right);
      return combine([this.value(expression.left), this.value(expression.right)], (parts) => {
        const [left, right] = parts;
        return left === undefined || right === undefined
          ? unknown
          : arithmetic(operator, left, right);
      });
    }
    if (ts.isConditionalExpression(expression))
      return this.either(expression.whenTrue, expression.whenFalse);
    if (ts.isIdentifier(expression)) return this.binding(bindingOf(expression));
    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      return this.member(expression);
    if (ts.isNewExpression(expression))
      return calleePath(expression.expression) === 'Date'
        ? this.date(expression.arguments ?? [])
        : unknown;
    if (ts.isCallExpression(expression)) return this.call(expression);
    return unknown;
  }

  private either(first: ts.Expression, second: ts.Expression): Value {
    const branches = [this.value(first), this.value(second)];
    return branches.some(pinned) ? fixed : combine(branches, () => unknown);
  }

  private prefix(expression: ts.PrefixUnaryExpression): Value {
    const operand = this.value(expression.operand);
    if (operand.kind !== 'static' || typeof operand.value !== 'number') return operand;
    if (expression.operator === ts.SyntaxKind.MinusToken)
      return { kind: 'static', value: -operand.value };
    return expression.operator === ts.SyntaxKind.PlusToken ? operand : unknown;
  }

  private template(expression: ts.TemplateExpression): Value {
    return combine(
      [
        { kind: 'static', value: expression.head.text },
        ...expression.templateSpans.flatMap((span): Value[] => [
          this.value(span.expression),
          { kind: 'static', value: span.literal.text },
        ]),
      ],
      (parts) => ({ kind: 'static', value: parts.join('') }),
    );
  }

  private binding(binding: Binding | undefined): Value {
    if (binding === undefined) return unknown;
    if (binding.kind === 'import')
      return binding.name === everyExport ? unknown : this.exportValue(binding.file, binding.name);
    const selected = ts.isVariableDeclaration(binding.node)
      ? destructuredFrom(binding.node, binding.name)
      : undefined;
    return selected === undefined
      ? this.declared(binding.node)
      : this.memberOf(selected.source, selected.property);
  }

  private member(expression: ts.PropertyAccessExpression | ts.ElementAccessExpression): Value {
    const property = ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : stringSpecifier(expression.argumentExpression);
    return property === undefined ? unknown : this.memberOf(expression.expression, property);
  }

  private memberOf(node: ts.Expression, property: string): Value {
    const object = unwrap(node);
    if (!ts.isIdentifier(object)) return unknown;
    const binding = bindingOf(object);
    if (binding === undefined) return unknown;
    if (binding.kind === 'declaration') return this.objectProperty(binding.node, property);
    if (binding.name === everyExport) return this.exportValue(binding.file, property);
    const target = exportTarget(binding.file, binding.name, new Set());
    return target === undefined || listedOwner(this.lists.fixedDates, target.file)
      ? unknown
      : this.objectProperty(target.node, property);
  }

  private objectProperty(holder: ts.Node, property: string): Value {
    const initializer = constDeclaration(holder)?.initializer;
    const object = initializer === undefined ? undefined : unwrap(initializer);
    if (object === undefined || !ts.isObjectLiteralExpression(object)) return unknown;
    const member = object.properties.findLast(
      (candidate) =>
        (ts.isPropertyAssignment(candidate) || ts.isShorthandPropertyAssignment(candidate)) &&
        nameText(candidate.name) === property,
    );
    if (member === undefined) return unknown;
    if (ts.isPropertyAssignment(member)) return this.declared(member.initializer);
    return ts.isShorthandPropertyAssignment(member) ? this.declared(member.name) : unknown;
  }

  private exportValue(file: string, name: string): Value {
    const target = exportTarget(file, name, new Set());
    return target === undefined || listedOwner(this.lists.fixedDates, target.file)
      ? unknown
      : this.declared(target.node);
  }

  private declared(node: ts.Node): Value {
    const expression = ts.isExpression(node) ? node : constDeclaration(node)?.initializer;
    if (expression === undefined || this.active.has(node)) return unknown;
    this.active.add(node);
    const value = this.value(expression);
    this.active.delete(node);
    return value;
  }

  private date(args: readonly ts.Expression[]): Value {
    if (args.length === 0) return unknown;
    return combine(
      args.map((arg) => this.value(arg)),
      () => fixed,
    );
  }

  private call(expression: ts.CallExpression): Value {
    const callee = calleePath(expression.expression);
    if (callee === 'Date') return unknown;
    if (callee !== undefined && dateFactories.has(callee)) return this.date(expression.arguments);
    const receiver = unwrap(expression.expression);
    if (
      (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver)) &&
      this.value(receiver.expression).kind === 'fixed'
    )
      return fixed;
    const args = expression.arguments.map((arg) => this.value(arg));
    return args.some((arg) => arg.kind === 'fixed') ? combine(args, () => unknown) : unknown;
  }
}

function constNamedExpiry(node: ts.Expression): boolean {
  const expression = unwrap(node);
  if (!ts.isIdentifier(expression)) return false;
  const binding = bindingOf(expression);
  const holder =
    binding?.kind === 'import'
      ? exportTarget(binding.file, binding.name, new Set())?.node
      : binding?.node;
  const declaration = holder === undefined ? undefined : constDeclaration(holder);
  return declaration !== undefined && expiryKey.test(declaration.name.getText());
}

function expirySite(node: ts.Node): { key: string; value: ts.Expression } | undefined {
  if (ts.isPropertyAssignment(node)) {
    const key = nameText(node.name);
    return key === undefined || !expiryKey.test(key) || constNamedExpiry(node.initializer)
      ? undefined
      : { key, value: node.initializer };
  }
  if (ts.isShorthandPropertyAssignment(node)) {
    const key = node.name.text;
    return !expiryKey.test(key) || constNamedExpiry(node.name)
      ? undefined
      : { key, value: node.name };
  }
  if (
    (ts.isParameter(node) || ts.isBindingElement(node)) &&
    node.initializer !== undefined &&
    ts.isIdentifier(node.name)
  )
    return expiryKey.test(node.name.text)
      ? { key: node.name.text, value: node.initializer }
      : undefined;
  if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
    const key = nameText(node.name);
    return key !== undefined && constDeclaration(node) !== undefined && expiryKey.test(key)
      ? { key, value: node.initializer }
      : undefined;
  }
  return undefined;
}

function analyse(source: ts.SourceFile, lists: ClockLists): ModuleFacts {
  const file = source.fileName;
  const valueImports: string[] = [];
  const fixedExpiries: FixedExpiry[] = [];
  let startsDaemon = false;
  const evaluator = new Evaluator(lists);
  const visit = (node: ts.Node): void => {
    const specifier = moduleSpecifierOf(node);
    const imported = specifier === undefined ? undefined : testModule(specifier, file);
    if (imported !== undefined) valueImports.push(imported);
    if (importsDaemonStart(node, file, lists) || daemonStartCommand(node)) startsDaemon = true;
    const site = expirySite(node);
    if (site !== undefined && pinned(evaluator.value(site.value)))
      fixedExpiries.push({
        key: site.key,
        start: site.value.getStart(source),
        end: site.value.getEnd(),
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { source, valueImports, startsDaemon, fixedExpiries };
}

function factsOf(file: string, lists: ClockLists): ModuleFacts | undefined {
  if (!factsCache.has(file)) {
    const source = sourceOf(file);
    factsCache.set(file, source === undefined ? undefined : analyse(source, lists));
  }
  return factsCache.get(file);
}

function reachesLiveClock(file: string, facts: ModuleFacts, lists: ClockLists) {
  if (wholeLiveClock(lists, file) || facts.startsDaemon) return true;
  const visited = new Set<string>([file]);
  const pending = [...facts.valueImports];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (visited.has(next)) continue;
    visited.add(next);
    const nextFacts = factsOf(next, lists);
    if (wholeLiveClock(lists, next) || nextFacts?.startsDaemon === true) return true;
    pending.push(...(nextFacts?.valueImports ?? []));
  }
  return false;
}

function typePosition(identifier: ts.Identifier): boolean {
  let node: ts.Node = identifier.parent;
  while (ts.isQualifiedName(node)) node = node.parent;
  return ts.isTypeQueryNode(node);
}

function referencedName(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (typePosition(identifier)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === identifier) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === identifier) return false;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent))
    return false;
  if (ts.isExportSpecifier(parent)) return false;
  return !(
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent)) &&
    parent.name === identifier
  );
}

interface Reach {
  readonly holders: Set<ts.Node>;
  readonly modules: Set<string>;
  readonly expiries: Map<string, { file: string; expiry: FixedExpiry }>;
}

function reachFrom(holder: Holder, lists: ClockLists, reach: Reach): void {
  if (reach.holders.has(holder.node)) return;
  reach.holders.add(holder.node);
  const facts = factsOf(holder.file, lists);
  if (
    facts === undefined ||
    listedOwner(lists.fixedDates, holder.file) ||
    reachesLiveClock(holder.file, facts, lists)
  )
    return;
  const start = holder.node.getStart(facts.source);
  const end = holder.node.getEnd();
  for (const expiry of facts.fixedExpiries)
    if (expiry.start >= start && expiry.end <= end)
      reach.expiries.set(`${holder.file}\u0000${expiry.key}`, { file: holder.file, expiry });
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && referencedName(node)) followIdentifier(node, lists, reach);
    const loaded = dynamicImport(node, holder.file);
    if (loaded !== undefined) reachEveryExport(loaded, lists, reach);
    ts.forEachChild(node, visit);
  };
  visit(holder.node);
}

function dynamicImport(node: ts.Node, importer: string): string | undefined {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword)
    return undefined;
  const specifier = stringSpecifier(node.arguments[0]);
  return specifier === undefined ? undefined : testModule(specifier, importer);
}

function reachEveryExport(file: string, lists: ClockLists, reach: Reach): void {
  if (reach.modules.has(file)) return;
  reach.modules.add(file);
  for (const name of exportedNames(file)) {
    const target = exportTarget(file, name, new Set());
    if (target !== undefined) reachFrom(target, lists, reach);
  }
  for (const statement of sourceOf(file)?.statements ?? []) {
    if (
      !ts.isExportDeclaration(statement) ||
      (statement.exportClause !== undefined && !ts.isNamespaceExport(statement.exportClause))
    )
      continue;
    const specifier = stringSpecifier(statement.moduleSpecifier);
    const from = specifier === undefined ? undefined : testModule(specifier, file);
    if (from !== undefined && !typeOnlyExport(statement)) reachEveryExport(from, lists, reach);
  }
}

function followIdentifier(identifier: ts.Identifier, lists: ClockLists, reach: Reach): void {
  const binding = bindingOf(identifier);
  if (binding === undefined) return;
  if (binding.kind === 'declaration') {
    reachFrom({ file: binding.node.getSourceFile().fileName, node: binding.node }, lists, reach);
    return;
  }
  if (binding.name !== everyExport) {
    const target = exportTarget(binding.file, binding.name, new Set());
    if (target !== undefined) reachFrom(target, lists, reach);
    return;
  }
  const selection = namespaceSelection(identifier);
  if (selection === undefined) {
    reachEveryExport(binding.file, lists, reach);
    return;
  }
  for (const property of selection) {
    const target = exportTarget(binding.file, property, new Set());
    if (target !== undefined) reachFrom(target, lists, reach);
  }
}

function emptyReach(): Reach {
  return { holders: new Set(), modules: new Set(), expiries: new Map() };
}

export function liveClockFindings(
  file: string,
  text: string,
  lists: ClockLists,
): LiveClockFindings | undefined {
  const source = parseScript(file, text);
  if (source === undefined) return undefined;
  const facts = analyse(source, lists);
  if (!reachesLiveClock(file, facts, lists)) return undefined;
  const imported: ImportedExpiry[] = [];
  const reported = new Set<string>();
  const reaches = new Map<string, Reach>();
  const report = (at: ts.Node, reach: Reach) => {
    const span = { start: at.getStart(source), end: at.getEnd() };
    for (const [key, found] of reach.expiries) {
      const id = `${String(span.start)}\u0000${key}`;
      if (!reported.has(id)) imported.push({ at: span, ...found });
      reported.add(id);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && referencedName(node)) {
      const binding = bindingOf(node);
      if (binding?.kind === 'import') {
        const selection =
          binding.name === everyExport ? (namespaceSelection(node) ?? [everyExport]) : [];
        const key = [binding.file, binding.name, ...selection].join('\u0000');
        const reach = reaches.get(key) ?? emptyReach();
        if (!reaches.has(key)) followIdentifier(node, lists, reach);
        reaches.set(key, reach);
        report(binding.statement, reach);
      }
    }
    const loaded = dynamicImport(node, file);
    if (loaded !== undefined) {
      const reach = emptyReach();
      reachEveryExport(loaded, lists, reach);
      report(node, reach);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { own: facts.fixedExpiries, imported };
}
