import type { Node, NodeOf, Scope, SourceCode, Variable } from './plugin-api.ts';

type Wrapper = NodeOf<
  | 'TSAsExpression'
  | 'TSNonNullExpression'
  | 'TSSatisfiesExpression'
  | 'TSTypeAssertion'
  | 'ParenthesizedExpression'
  | 'ChainExpression'
>;

const wrapperTypes: ReadonlySet<Node['type']> = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
  'ChainExpression',
]);

function wrapper(node: Node): node is Wrapper {
  return wrapperTypes.has(node.type);
}

export function binding(node: NodeOf<'Identifier'>, sourceCode: SourceCode): Variable | undefined {
  let scope: Scope | null = sourceCode.getScope(node);
  while (scope) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return undefined;
}

export function unwrapped(node: Node | null | undefined): Node | null | undefined {
  let current = node;
  while (current && wrapper(current)) current = current.expression;
  return current;
}

export function nameOrValue(node: Node): unknown {
  const name = 'name' in node ? node.name : undefined;
  return name ?? ('value' in node ? node.value : undefined);
}

export function staticString(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): string | null | undefined {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return undefined;
  visited.add(current);
  if (current.type === 'Literal' && typeof current.value === 'string') return current.value;
  if (current.type === 'TemplateLiteral' && current.expressions.length === 0)
    return current.quasis[0]?.value.cooked;
  if (current.type !== 'Identifier') return undefined;
  const definition = binding(current, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator'
    ? staticString(definition.node.init, sourceCode, visited)
    : undefined;
}

export function memberName(
  node: NodeOf<'MemberExpression'>,
  sourceCode: SourceCode,
): string | null | undefined {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  return node.computed ? staticString(node.property, sourceCode) : undefined;
}

const nonValueParents: ReadonlySet<string> = new Set([
  'MethodDefinition',
  'TSPropertySignature',
  'TSMethodSignature',
  'TSQualifiedName',
  'TSTypeQuery',
  'ImportSpecifier',
  'ImportDefaultSpecifier',
  'ImportNamespaceSpecifier',
  'ExportSpecifier',
  'LabeledStatement',
  'BreakStatement',
  'ContinueStatement',
]);

export function moduleName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): string | null | undefined {
  const current = unwrapped(node);
  if (current?.type === 'BinaryExpression' && current.operator === '+') {
    const left = moduleName(current.left, sourceCode);
    const right = moduleName(current.right, sourceCode);
    return typeof left === 'string' && typeof right === 'string' ? left + right : undefined;
  }
  return current ? staticString(current, sourceCode) : undefined;
}

export function outermost(node: Node): Node {
  let current: Node = node;
  while (current.parent && wrapperTypes.has(current.parent.type)) current = current.parent;
  return current;
}

export function valueReference(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.type === 'MemberExpression') return parent.object === node || parent.computed;
  if (parent.type === 'Property' || parent.type === 'PropertyDefinition')
    return parent.value === node || parent.computed;
  return !nonValueParents.has(parent.type);
}

export type ModuleExportName = NodeOf<'ImportSpecifier'>['imported'];

export function specifierName(name: ModuleExportName): string {
  return name.type === 'Identifier' ? name.name : String(name.value);
}

export function globalIdentifier(
  node: Node | null | undefined,
  names: readonly string[],
  sourceCode: SourceCode,
): boolean {
  if (node?.type !== 'Identifier' || !names.includes(node.name)) return false;
  const variable = binding(node, sourceCode);
  return variable === undefined || variable.defs.length === 0;
}

const urlModules: ReadonlySet<unknown> = new Set(['url', 'node:url']);

function importedFileUrlMaker(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  if (node?.type !== 'Identifier') return false;
  const definition = binding(node, sourceCode)?.defs[0];
  if (definition?.type !== 'ImportBinding' || definition.node.type !== 'ImportSpecifier')
    return false;
  return (
    specifierName(definition.node.imported) === 'pathToFileURL' &&
    definition.parent?.type === 'ImportDeclaration' &&
    urlModules.has(definition.parent.source.value)
  );
}

export function fileUrl(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type !== 'MemberExpression' || memberName(current, sourceCode) !== 'href')
    return false;
  const made = unwrapped(current.object);
  return (
    made?.type === 'CallExpression' && importedFileUrlMaker(unwrapped(made.callee), sourceCode)
  );
}

export function calleePath(node: Node | null | undefined): string | undefined {
  const callee = unwrapped(node);
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type !== 'MemberExpression' || callee.computed) return undefined;
  const object = unwrapped(callee.object);
  if (object?.type !== 'Identifier' || callee.property.type !== 'Identifier') return undefined;
  return `${object.name}.${callee.property.name}`;
}

export function calleeName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): string | undefined {
  const callee = unwrapped(node);
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type !== 'MemberExpression') return undefined;
  return memberName(callee, sourceCode) ?? undefined;
}

export function namedCall(
  node: Node | null | undefined,
  name: string,
  sourceCode: SourceCode,
): NodeOf<'CallExpression'> | undefined {
  const current = unwrapped(node);
  return current?.type === 'CallExpression' && calleeName(current.callee, sourceCode) === name
    ? current
    : undefined;
}

export function boundTo(
  node: NodeOf<'Identifier'>,
  sourceCode: SourceCode,
  holds: (value: Node | null | undefined) => boolean,
): boolean {
  const variable = binding(node, sourceCode);
  if (variable === undefined) return false;
  return (
    variable.defs.some(
      (definition) =>
        definition.type === 'Variable' &&
        definition.node.type === 'VariableDeclarator' &&
        holds(definition.node.init),
    ) || variable.references.some((reference) => holds(reference.writeExpr))
  );
}

const childNodes = (node: Node): Node[] =>
  Object.entries(node).flatMap(([key, value]: [string, unknown]) => {
    if (key === 'parent') return [];
    const values: unknown[] = Array.isArray(value) ? value : [value];
    return values.filter(
      (entry): entry is Node =>
        typeof entry === 'object' && entry !== null && 'type' in entry && 'range' in entry,
    );
  });

export const hasDescendant = (node: Node, holds: (child: Node) => boolean): boolean =>
  holds(node) || childNodes(node).some((child) => hasDescendant(child, holds));

export function decodingCall(fn: Node): NodeOf<'CallExpression'> | undefined {
  const call = fn.parent;
  if (call?.type !== 'CallExpression' || !call.arguments.some((argument) => argument === fn))
    return undefined;
  const callee = unwrapped(call.callee);
  return callee?.type === 'MemberExpression' &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'decode'
    ? call
    : undefined;
}

export function importedName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return false;
  visited.add(current);
  if (current.type === 'MemberExpression') return importedName(current.object, sourceCode, visited);
  if (current.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator')
    return importedName(definition.node.init, sourceCode, visited);
  return definition?.type === 'ImportBinding';
}
