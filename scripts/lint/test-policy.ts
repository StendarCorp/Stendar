import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { importedSourceFile } from './owner-modules.ts';
import type { Context, Definition, Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import {
  binding,
  calleeName,
  calleePath,
  globalIdentifier,
  hasDescendant,
  namedCall,
  nameOrValue,
  staticString,
  unwrapped,
} from './scope-binding.ts';

const applicabilityModule = resolve(import.meta.dirname, '../../tests/applicability');
const testContext = Symbol('test context');
const contextHooks: ReadonlySet<unknown> = new Set(['beforeEach', 'afterEach']);
const matchersModule = resolve(import.meta.dirname, '../../tests/matchers');
const asymmetricMatchers: ReadonlySet<unknown> = new Set([
  'any',
  'anything',
  'arrayContaining',
  'closeTo',
  'objectContaining',
  'schemaMatching',
  'stringContaining',
  'stringMatching',
]);

const testNames: ReadonlySet<unknown> = new Set([
  'it',
  'test',
  'describe',
  'xit',
  'xtest',
  'xdescribe',
  'fit',
  'fdescribe',
]);
const conditionalMethods: ReadonlySet<unknown> = new Set(['skipIf', 'runIf']);
const childProcessCalls: ReadonlySet<unknown> = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
]);
const forbiddenMethods: ReadonlySet<unknown> = new Set(['only', 'skip', 'todo']);

const testCallees: ReadonlySet<unknown> = new Set(['it', 'test']);

function functionExpression(
  node: Node | null | undefined,
): node is NodeOf<'ArrowFunctionExpression' | 'FunctionExpression'> {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function importedName(node: Node): string | undefined {
  return node.type === 'ImportSpecifier' && node.imported.type === 'Identifier'
    ? node.imported.name
    : undefined;
}
function memberName(node: NodeOf<'MemberExpression'>): unknown {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.property.type === 'Literal') return node.property.value;
  return undefined;
}

function reference(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): unknown[] {
  if (!node || visited.has(node)) return [];
  visited.add(node);
  if (node.type === 'CallExpression') return reference(node.callee, sourceCode, visited);
  if (node.type === 'MemberExpression') {
    const object = reference(node.object, sourceCode, visited);
    if (object.length === 1 && object[0] === testContext && memberName(node) === 'expect')
      return ['expect'];
    return object.length === 0 ? [] : [...object, memberName(node)];
  }
  if (node.type !== 'Identifier') return [];
  const variable = binding(node, sourceCode);
  const definition = variable?.defs[0];
  if (!definition) return [node.name];
  if (
    definition.type === 'ImportBinding' &&
    definition.parent?.type === 'ImportDeclaration' &&
    definition.parent.source.value === 'vitest'
  ) {
    if (definition.node.type === 'ImportNamespaceSpecifier') return ['vitest'];
    return [importedName(definition.node)];
  }
  if (
    definition.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.node.id.type === 'Identifier'
  ) {
    return reference(definition.node.init, sourceCode, visited);
  }
  if (testContextParameter(definition.name, definition.name.parent, sourceCode))
    return [testContext];
  return expectFromTestContext(definition.name, sourceCode, visited) ? ['expect'] : [];
}

function testContextParameter(
  parameter: Node,
  callback: Node | null | undefined,
  sourceCode: SourceCode,
): boolean {
  return (
    functionExpression(callback) &&
    callback.params.some((candidate) => candidate === parameter) &&
    (testCallback(callback, sourceCode) ||
      (callback.parent?.type === 'CallExpression' &&
        contextHooks.has(frameworkReference(callback.parent.callee, sourceCode)[0])))
  );
}

function expectFromTestContext(name: Node, sourceCode: SourceCode, visited: Set<Node>): boolean {
  const property = name.parent;
  const pattern = property?.parent;
  if (
    property?.type !== 'Property' ||
    property.value !== name ||
    property.computed ||
    nameOrValue(property.key) !== 'expect' ||
    pattern?.type !== 'ObjectPattern'
  )
    return false;
  const owner = pattern.parent;
  if (owner?.type === 'VariableDeclarator' && owner.id === pattern) {
    const source = reference(owner.init, sourceCode, visited);
    return source.length === 1 && source[0] === testContext;
  }
  return testContextParameter(pattern, owner, sourceCode);
}

function frameworkReference(node: Node, sourceCode: SourceCode): unknown[] {
  const names = reference(node, sourceCode);
  return names[0] === 'vitest' ? names.slice(1) : names;
}

function literalValue(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  if (node.type === 'Literal') return true;
  if (node.type === 'UnaryExpression') return literalValue(node.argument, sourceCode, visited);
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  if (node.type === 'Identifier') {
    const definition = binding(node, sourceCode)?.defs[0];
    return (
      definition?.type === 'Variable' &&
      definition.parent?.type === 'VariableDeclaration' &&
      definition.parent.kind === 'const' &&
      definition.node.type === 'VariableDeclarator' &&
      literalValue(definition.node.init, sourceCode, visited)
    );
  }
  return false;
}

function hasObservedMatcherArgument(node: Node, sourceCode: SourceCode): boolean {
  let current = node;
  while (current.parent?.type === 'MemberExpression' && current.parent.object === current) {
    current = current.parent;
  }
  const matcher = current.parent;
  return (
    matcher?.type === 'CallExpression' &&
    matcher.callee === current &&
    matcher.arguments.some((argument) => !literalValue(argument, sourceCode))
  );
}

function laneRequirement(node: Node, context: Context): node is NodeOf<'CallExpression'> {
  if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return false;
  const definition = binding(node.callee, context.sourceCode)?.defs[0];
  if (definition?.type !== 'ImportBinding' || importedName(definition.node) !== 'requireLane')
    return false;
  if (definition.parent?.type !== 'ImportDeclaration') return false;
  const specifier = definition.parent.source.value;
  return (
    specifier.startsWith('.') &&
    resolve(dirname(context.filename), specifier).replace(/\.(?:js|ts)$/u, '') ===
      applicabilityModule
  );
}

function declaredApplicability(node: NodeOf<'CallExpression'>, context: Context): boolean {
  const statement = node.parent;
  const body = statement?.parent;
  const callback = body?.parent;
  const requirement = node.arguments[1];
  const lane =
    requirement?.type === 'ObjectExpression'
      ? requirement.properties.find(
          (property) =>
            property.type === 'Property' &&
            !property.computed &&
            nameOrValue(property.key) === 'lane',
        )
      : undefined;
  return (
    statement?.type === 'ExpressionStatement' &&
    body?.type === 'BlockStatement' &&
    body.body[0] === statement &&
    testCallback(callback, context.sourceCode) &&
    requirement?.type === 'ObjectExpression' &&
    requirement.properties.every((property) => property.type === 'Property') &&
    lane?.type === 'Property' &&
    lane.value.type === 'Literal' &&
    typeof lane.value.value === 'string'
  );
}

function testCallback(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  return (
    functionExpression(node) &&
    node.parent?.type === 'CallExpression' &&
    testCallees.has(frameworkReference(node.parent.callee, sourceCode)[0])
  );
}

function testContextSkip(node: NodeOf<'MemberExpression'>, sourceCode: SourceCode): boolean {
  if (memberName(node) !== 'skip' || node.object.type !== 'Identifier') return false;
  const definition = binding(node.object, sourceCode)?.defs[0];
  return (
    definition?.type === 'Parameter' &&
    'params' in definition.node &&
    definition.node.params[0] === definition.name &&
    testCallback(definition.node, sourceCode)
  );
}

function validOptions(
  node: Node | null | undefined,
  context: Context,
  visited: Set<Node> = new Set(),
): boolean {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  if (node.type === 'Identifier') {
    const definition = binding(node, context.sourceCode)?.defs[0];
    return (
      definition?.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      validOptions(definition.node.init, context, visited)
    );
  }
  if (node.type !== 'ObjectExpression') return false;
  return node.properties.every((property) => {
    if (property.type === 'SpreadElement')
      return validOptions(property.argument, context, new Set(visited));
    if (property.type !== 'Property' || (property.computed && property.key.type !== 'Literal'))
      return false;
    return !forbiddenMethods.has(nameOrValue(property.key));
  });
}

function numericTimeout(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  if (node.type === 'Literal') return typeof node.value === 'number';
  if (node.type === 'Identifier') {
    const definition = binding(node, sourceCode)?.defs[0];
    return (
      definition?.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      numericTimeout(definition.node.init, sourceCode, visited)
    );
  }
  if (node.type === 'ConditionalExpression')
    return (
      numericTimeout(node.consequent, sourceCode, new Set(visited)) &&
      numericTimeout(node.alternate, sourceCode, new Set(visited))
    );
  return (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'Number' &&
    !binding(node.callee, sourceCode)?.defs.length
  );
}

function isCallback(node: Node, sourceCode: SourceCode): boolean {
  if (functionExpression(node)) return true;
  if (node.type !== 'Identifier') return false;
  const definition = binding(node, sourceCode)?.defs[0];
  return (
    definition?.type === 'FunctionName' ||
    (definition?.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      functionExpression(definition.node.init))
  );
}

const rowCallbackMethods: ReadonlySet<unknown> = new Set([
  'map',
  'flatMap',
  'forEach',
  'filter',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'reduce',
  'reduceRight',
  'from',
]);
const unreferencedKeys: ReadonlySet<string> = new Set([
  'parent',
  'typeAnnotation',
  'typeArguments',
  'typeParameters',
]);

type FunctionNode = NodeOf<
  'ArrowFunctionExpression' | 'FunctionExpression' | 'FunctionDeclaration'
>;

interface RowCall {
  readonly call: NodeOf<'CallExpression'>;
  readonly region: Node;
  readonly sourceCode: SourceCode;
}

function functionNode(node: Node | null | undefined): node is FunctionNode {
  return functionExpression(node) || node?.type === 'FunctionDeclaration';
}

function identifierNode(value: object): value is NodeOf<'Identifier'> {
  return 'type' in value && value.type === 'Identifier';
}

interface ImportedFunction {
  readonly accepts: (definition: Definition, name: unknown) => boolean;
  readonly exposesMembers: (definition: Definition) => boolean;
}

function destructuredName(definition: Definition): unknown {
  if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
    return undefined;
  const pattern = definition.node.id;
  if (pattern.type !== 'ObjectPattern') return undefined;
  const property = pattern.properties.find(
    (candidate) =>
      candidate.type === 'Property' &&
      (candidate.value === definition.name ||
        (candidate.value.type === 'AssignmentPattern' && candidate.value.left === definition.name)),
  );
  return property?.type === 'Property' && !property.computed && property.key.type === 'Identifier'
    ? property.key.name
    : undefined;
}

function heldFunction(
  object: Node,
  name: unknown,
  sourceCode: SourceCode,
  wanted: ImportedFunction,
): boolean {
  if (object.type !== 'Identifier') return false;
  const definition = binding(object, sourceCode)?.defs[0];
  return (
    definition !== undefined &&
    wanted.exposesMembers(definition) &&
    wanted.accepts(definition, name)
  );
}

function importedFunctionReference(
  callee: Node,
  sourceCode: SourceCode,
  wanted: ImportedFunction,
  visited: Set<Node> = new Set(),
): boolean {
  if (visited.has(callee)) return false;
  visited.add(callee);
  if (callee.type === 'Identifier') {
    const definition = binding(callee, sourceCode)?.defs[0];
    if (definition === undefined) return false;
    if (definition.type === 'ImportBinding')
      return wanted.accepts(definition, importedName(definition.node));
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
      return false;
    const init = definition.node.init;
    if (definition.node.id.type === 'ObjectPattern')
      return init !== null && heldFunction(init, destructuredName(definition), sourceCode, wanted);
    return (
      definition.node.id.type === 'Identifier' &&
      (init?.type === 'Identifier' || init?.type === 'MemberExpression') &&
      importedFunctionReference(init, sourceCode, wanted, visited)
    );
  }
  return (
    callee.type === 'MemberExpression' &&
    heldFunction(callee.object, memberName(callee), sourceCode, wanted)
  );
}

const createCli: ImportedFunction = {
  accepts: (_definition, name) => name === 'createCli',
  exposesMembers: (definition) => definition.node.type === 'ImportNamespaceSpecifier',
};

const programMethods: ReadonlySet<unknown> = new Set([
  'getTypeChecker',
  'getSemanticDiagnostics',
  'getDeclarationDiagnostics',
  'getGlobalDiagnostics',
]);
const compilerNames: ReadonlySet<unknown> = new Set(['createProgram', 'getPreEmitDiagnostics']);
const compilerCall = /\b(?:createProgram|getPreEmitDiagnostics)\s*\(/u;
const typescriptImport = /(?:\bfrom|\bimport)\s*\(?\s*['"]typescript['"]/u;
const relativeImports = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/gu;
interface SourceModule {
  readonly builds: boolean;
  readonly imports: readonly string[];
}

const importSource = (definition: Definition): unknown =>
  definition.parent?.type === 'ImportDeclaration' ? definition.parent.source.value : undefined;

type SourceModules = Map<string, SourceModule | undefined>;

function sourceModule(file: string, sourceModules: SourceModules): SourceModule | undefined {
  if (sourceModules.has(file)) return sourceModules.get(file);
  const read = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const found =
    read === undefined
      ? undefined
      : {
          builds: typescriptImport.test(read) && compilerCall.test(read),
          imports: [...read.matchAll(relativeImports)].flatMap(
            ([, specifier]) => importedSourceFile(specifier, file) ?? [],
          ),
        };
  sourceModules.set(file, found);
  return found;
}

function programModule(
  importer: string,
  specifier: unknown,
  sourceModules: SourceModules,
): boolean {
  const first = importedSourceFile(specifier, importer);
  const pending = first === undefined ? [] : [first];
  const visited = new Set<string>();
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (visited.has(file)) continue;
    visited.add(file);
    const found = sourceModule(file, sourceModules);
    if (found?.builds) return true;
    pending.push(...(found?.imports ?? []));
  }
  return false;
}

function compilerFunctions(importer: string): ImportedFunction {
  const sourceModules: SourceModules = new Map();
  return {
    accepts: (definition, name) => {
      const specifier = importSource(definition);
      return specifier === 'typescript'
        ? compilerNames.has(name)
        : programModule(importer, specifier, sourceModules);
    },
    exposesMembers: (definition) =>
      definition.node.type === 'ImportNamespaceSpecifier' ||
      definition.node.type === 'ImportDefaultSpecifier',
  };
}

function within(node: Node, region: Node): boolean {
  return node.start >= region.start && node.end <= region.end;
}

function referencedIdentifiers(
  node: unknown,
  found: NodeOf<'Identifier'>[] = [],
): NodeOf<'Identifier'>[] {
  if (typeof node !== 'object' || node === null || !('type' in node)) return found;
  if (typeof node.type !== 'string') return found;
  if (identifierNode(node)) {
    found.push(node);
    return found;
  }
  const computed = 'computed' in node && node.computed === true;
  const member = node.type === 'MemberExpression';
  Object.entries(node).forEach(([key, value]: [string, unknown]) => {
    if (unreferencedKeys.has(key)) return;
    if (key === 'property' && member && !computed) return;
    if (key === 'key' && !computed) return;
    for (const child of Array.isArray(value) ? value : [value]) referencedIdentifiers(child, found);
  });
  return found;
}

function changesPerRow({
  identifier,
  call,
  region,
  sourceCode,
}: RowCall & { readonly identifier: NodeOf<'Identifier'> }): boolean {
  const variable = binding(identifier, sourceCode);
  const declared = variable?.defs[0]?.name;
  if (declared && within(declared, region) && !within(declared, call)) return true;
  return (variable?.references ?? []).some(
    (reference) => reference.isWrite() && within(reference.identifier, region),
  );
}

function sameTreeEveryRow({ call, region, sourceCode }: RowCall): boolean {
  if (!importedFunctionReference(call.callee, sourceCode, createCli)) return false;
  return !call.arguments
    .flatMap((argument) => referencedIdentifiers(argument))
    .some((identifier) => changesPerRow({ identifier, call, region, sourceCode }));
}

function calledFunction(
  callee: Node,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): FunctionNode | undefined {
  if (callee.type !== 'Identifier' || visited.has(callee)) return undefined;
  visited.add(callee);
  const definition = binding(callee, sourceCode)?.defs[0];
  if (definition?.type === 'FunctionName')
    return functionNode(definition.node) ? definition.node : undefined;
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
    return undefined;
  const init = definition.node.init;
  if (functionNode(init)) return init;
  return init?.type === 'Identifier' ? calledFunction(init, sourceCode, visited) : undefined;
}

function enclosingFunction(node: Node): FunctionNode | undefined {
  for (let current = node.parent; current; current = current.parent)
    if (functionNode(current)) return current;
  return undefined;
}

function builtBy(builders: ReadonlySet<FunctionNode>, called: FunctionNode | undefined): boolean {
  return called !== undefined && builders.has(called);
}

function buildingFunctions(
  calls: readonly NodeOf<'CallExpression'>[],
  sourceCode: SourceCode,
  builds: (call: NodeOf<'CallExpression'>, owner: FunctionNode) => boolean,
): ReadonlySet<FunctionNode> {
  const builders = new Set<FunctionNode>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const call of calls) {
      const owner = enclosingFunction(call);
      if (!owner || builders.has(owner)) continue;
      if (builds(call, owner) || builtBy(builders, calledFunction(call.callee, sourceCode))) {
        builders.add(owner);
        grew = true;
      }
    }
  }
  return builders;
}

function rowMethodCall(call: NodeOf<'CallExpression'>): boolean {
  return call.callee.type === 'MemberExpression' && rowCallbackMethods.has(memberName(call.callee));
}

function rowCallback(node: Node): boolean {
  const parent = node.parent;
  return (
    functionExpression(node) &&
    parent?.type === 'CallExpression' &&
    rowMethodCall(parent) &&
    parent.arguments.some((argument) => argument === node)
  );
}

function repeatedPart(loop: Node, child: Node): boolean {
  if (loop.type === 'ForStatement') return child !== loop.init;
  if (loop.type === 'ForInStatement' || loop.type === 'ForOfStatement') return child !== loop.right;
  return loop.type === 'WhileStatement' || loop.type === 'DoWhileStatement';
}

function perRowRegion(node: Node, sourceCode: SourceCode): Node | undefined {
  for (
    let child: Node = node, parent = node.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (testCallback(parent, sourceCode)) return undefined;
    if (rowCallback(parent) || repeatedPart(parent, child)) return parent;
  }
  return undefined;
}

const testCallNames: ReadonlySet<unknown> = new Set(['it', 'test']);
const hookNames: ReadonlySet<unknown> = new Set([
  'beforeAll',
  'beforeEach',
  'afterAll',
  'afterEach',
]);
const minimumCompilerTimeout = 30_000;

function constantNumber(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): number | undefined {
  if (!node || visited.has(node)) return undefined;
  visited.add(node);
  if (node.type === 'Literal') return typeof node.value === 'number' ? node.value : undefined;
  if (node.type !== 'Identifier') return undefined;
  const definition = binding(node, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const'
    ? constantNumber(definition.node.init, sourceCode, visited)
    : undefined;
}

function declaredTimeout(
  call: NodeOf<'CallExpression'>,
  sourceCode: SourceCode,
): number | undefined {
  for (const argument of call.arguments) {
    if (argument.type !== 'ObjectExpression') {
      const value = constantNumber(argument, sourceCode);
      if (value !== undefined) return value;
      continue;
    }
    const timeout = argument.properties.find(
      (property) =>
        property.type === 'Property' &&
        !property.computed &&
        property.key.type === 'Identifier' &&
        property.key.name === 'timeout',
    );
    if (timeout?.type === 'Property') return constantNumber(timeout.value, sourceCode) ?? 0;
  }
  return undefined;
}

function unbudgetedCompile(node: Node, sourceCode: SourceCode): boolean {
  let enclosing: 'test' | 'hook' | undefined;
  for (let current = node.parent; current; current = current.parent) {
    if (!functionExpression(current) || current.parent?.type !== 'CallExpression') continue;
    const call = current.parent;
    const name = frameworkReference(call.callee, sourceCode)[0];
    const declared = declaredTimeout(call, sourceCode);
    if (enclosing === undefined && (testCallNames.has(name) || hookNames.has(name))) {
      if (declared !== undefined) return declared < minimumCompilerTimeout;
      enclosing = hookNames.has(name) ? 'hook' : 'test';
    } else if (enclosing === 'test' && name === 'describe' && declared !== undefined) {
      return declared < minimumCompilerTimeout;
    }
  }
  return enclosing !== undefined;
}

interface Matcher {
  readonly negated: boolean;
  readonly name: unknown;
  readonly arguments: readonly Node[];
}

function matcherOf(assertion: NodeOf<'CallExpression'>): Matcher | undefined {
  let current: Node = assertion;
  const names: unknown[] = [];
  while (current.parent?.type === 'MemberExpression' && current.parent.object === current) {
    current = current.parent;
    names.push(memberName(current));
  }
  const call = current.parent;
  if (call?.type !== 'CallExpression' || call.callee !== current) return undefined;
  const negated = names.slice(0, -1).filter((name) => name === 'not').length % 2 === 1;
  return { negated, name: names.at(-1), arguments: call.arguments };
}

const equalityMatchers: ReadonlySet<unknown> = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
]);

const setupHooks: ReadonlySet<unknown> = new Set(['beforeAll', 'beforeEach']);

function hookedSuite(test: Node, sourceCode: SourceCode): boolean {
  for (let current = test.parent; current; current = current.parent) {
    const body =
      current.type === 'Program'
        ? current.body
        : functionExpression(current) && current.body.type === 'BlockStatement'
          ? current.body.body
          : [];
    const hooked = body.some(
      (statement) =>
        statement.type === 'ExpressionStatement' &&
        statement.expression.type === 'CallExpression' &&
        setupHooks.has(frameworkReference(statement.expression.callee, sourceCode)[0]),
    );
    if (hooked) return true;
  }
  return false;
}

function enclosingTest(node: Node, sourceCode: SourceCode): Node | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (testCallback(current, sourceCode)) return current;
  }
  return undefined;
}

function moduleNamespace(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'ImportBinding')
    return definition.node.type === 'ImportNamespaceSpecifier';
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
    return false;
  const init = unwrapped(definition.node.init);
  return init?.type === 'AwaitExpression' && unwrapped(init.argument)?.type === 'ImportExpression';
}

function booleanLiteral(node: Node | undefined): unknown {
  return node?.type === 'Literal' && typeof node.value === 'boolean' ? node.value : undefined;
}

function assertsFalse(matcher: Matcher): boolean {
  if (matcher.name === 'toBeFalsy') return !matcher.negated;
  if (matcher.name === 'toBeTruthy') return matcher.negated;
  if (matcher.name !== 'toBe' && matcher.name !== 'toEqual' && matcher.name !== 'toStrictEqual')
    return false;
  return booleanLiteral(matcher.arguments[0]) === matcher.negated;
}

const inspectionCalls: ReadonlySet<unknown> = new Set(['Object.keys', 'Reflect.has']);

function inspectionCall(
  node: Node | null | undefined,
  name: string,
): NodeOf<'CallExpression'> | undefined {
  const current = unwrapped(node);
  return current?.type === 'CallExpression' && calleePath(current.callee) === name
    ? current
    : undefined;
}

function assertsAbsence(assertion: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const matcher = matcherOf(assertion);
  const subject = unwrapped(assertion.arguments[0]);
  if (!matcher || !subject) return false;
  if (namedCall(subject, 'existsSync', sourceCode)) return assertsFalse(matcher);
  const has = inspectionCall(subject, 'Reflect.has');
  if (has) return moduleNamespace(has.arguments[0], sourceCode) && assertsFalse(matcher);
  if (subject.type === 'BinaryExpression' && subject.operator === 'in')
    return moduleNamespace(subject.right, sourceCode) && assertsFalse(matcher);
  if (matcher.name === 'toContain')
    return (
      matcher.negated &&
      moduleNamespace(inspectionCall(subject, 'Object.keys')?.arguments[0], sourceCode)
    );
  if (matcher.name === 'toHaveProperty')
    return matcher.negated && moduleNamespace(subject, sourceCode);
  if (matcher.name === 'toBeUndefined')
    return (
      !matcher.negated &&
      subject.type === 'MemberExpression' &&
      moduleNamespace(subject.object, sourceCode)
    );
  return false;
}

function assertionHelper(node: NodeOf<'CallExpression'>, names: readonly unknown[]): boolean {
  const path = calleePath(node.callee) ?? names[0];
  return typeof path === 'string' && /^(?:assert|expect)/u.test(path);
}

const pathModules: ReadonlySet<unknown> = new Set(
  ['fs', 'fs/promises', 'path', 'url'].flatMap((name) => [name, `node:${name}`]),
);

function inspection(callee: Node, sourceCode: SourceCode): boolean {
  if (inspectionCalls.has(calleePath(callee))) return true;
  const root = callee.type === 'MemberExpression' ? unwrapped(callee.object) : callee;
  if (root?.type !== 'Identifier') return false;
  const definition = binding(root, sourceCode)?.defs[0];
  return (
    definition?.type === 'ImportBinding' &&
    definition.parent?.type === 'ImportDeclaration' &&
    pathModules.has(definition.parent.source.value)
  );
}

function productionImport(definition: Definition, filename: string): boolean {
  if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration')
    return false;
  const specifier = definition.parent.source.value;
  if (specifier.startsWith('@stendar/')) return true;
  return /[/\\]src[/\\]/u.test(importedSourceFile(specifier, filename) ?? '');
}

function productionVariable(node: Node | null | undefined, context: Context) {
  const callee = unwrapped(node);
  if (callee?.type !== 'Identifier') return undefined;
  const variable = binding(callee, context.sourceCode);
  const definition = variable?.defs[0];
  return definition && productionImport(definition, context.filename) ? variable : undefined;
}

function productionCall(
  node: Node | null | undefined,
  context: Context,
  visited: Set<Node> = new Set(),
) {
  let current = unwrapped(node);
  if (current?.type === 'AwaitExpression') current = unwrapped(current.argument);
  if (!current || visited.has(current)) return undefined;
  visited.add(current);
  if (current.type === 'Identifier') {
    const definition = binding(current, context.sourceCode)?.defs[0];
    if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
      return undefined;
    if (definition.parent?.type !== 'VariableDeclaration' || definition.parent.kind !== 'const')
      return undefined;
    return productionCall(definition.node.init, context, visited);
  }
  if (current.type !== 'CallExpression') return undefined;
  const variable = productionVariable(current.callee, context);
  return variable ? { variable, call: current } : undefined;
}

function sameArguments(
  left: NodeOf<'CallExpression'>,
  right: NodeOf<'CallExpression'>,
  sourceCode: SourceCode,
): boolean {
  return (
    left.arguments.length === right.arguments.length &&
    left.arguments.every(
      (argument, index) =>
        sourceCode.getText(argument) === sourceCode.getText(right.arguments[index]),
    )
  );
}

function sourceStem(specifier: unknown, filename: string): string | undefined {
  return importedSourceFile(specifier, filename)?.replace(/\.[cm]?[jt]sx?$/u, '');
}

function testSubject(filename: string): string {
  return basename(filename).replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, '');
}

const vitestUtilities: ReadonlySet<unknown> = new Set(['vi', 'vitest']);

function vitestReceiver(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): 'vi' | 'namespace' | undefined {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return undefined;
  visited.add(current);
  if (current.type === 'MemberExpression')
    return vitestUtilities.has(memberName(current)) &&
      vitestReceiver(current.object, sourceCode, visited) === 'namespace'
      ? 'vi'
      : undefined;
  if (current.type !== 'Identifier') return undefined;
  const definition = binding(current, sourceCode)?.defs[0];
  if (!definition) return vitestUtilities.has(current.name) ? 'vi' : undefined;
  if (definition.type === 'ImportBinding' && importSource(definition) === 'vitest') {
    if (definition.node.type === 'ImportNamespaceSpecifier') return 'namespace';
    return vitestUtilities.has(importedName(definition.node)) ? 'vi' : undefined;
  }
  if (
    definition.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.node.id.type === 'Identifier'
  )
    return vitestReceiver(definition.node.init, sourceCode, visited);
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'test-policy' },
  rules: {
    'mocked-subject': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          mocked:
            'Found vi.{{method}} of {{specifier}}, the module this test file is named for, while the file imports it. The test then checks the mock, not the code. Drive the real module through its interface, and replace only a declared boundary it depends on, such as the clock, the file system or the network. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const subject = testSubject(context.filename);
        const imported = new Set<string>();
        const mocks: {
          node: NodeOf<'CallExpression'>;
          method: 'mock' | 'doMock';
          specifier: string;
          stem: string;
        }[] = [];
        const remember = (specifier: unknown) => {
          const stem = sourceStem(specifier, context.filename);
          if (stem !== undefined) imported.add(stem);
        };
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') remember(node.source.value);
          },
          ImportExpression(node) {
            remember(staticString(node.source, context.sourceCode));
          },
          CallExpression(node) {
            const names = frameworkReference(node.callee, context.sourceCode);
            const method = names[1];
            if (names[0] !== 'vi' || (method !== 'mock' && method !== 'doMock')) return;
            const specifier = staticString(node.arguments[0], context.sourceCode);
            const stem = sourceStem(specifier, context.filename);
            if (typeof specifier === 'string' && stem !== undefined)
              mocks.push({ node, method, specifier, stem });
          },
          'Program:exit'() {
            for (const mock of mocks) {
              if (!imported.has(mock.stem) || basename(mock.stem) !== subject) continue;
              context.report({
                node: mock.node,
                messageId: 'mocked',
                data: { method: mock.method, specifier: mock.specifier },
              });
            }
          },
        };
      },
    },
    'wait-for-timeout': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          missing:
            "Vitest's one-second default can expire before the daemon or relay responds. Give vi.waitFor an explicit timeout within the test deadline.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const { callee, arguments: args } = node;
            if (callee.type !== 'MemberExpression' || memberName(callee) !== 'waitFor') return;
            if (vitestReceiver(callee.object, context.sourceCode) !== 'vi') return;
            if (args[0]?.type === 'SpreadElement') return;
            const options = unwrapped(args[1]);
            if (
              !options ||
              globalIdentifier(options, ['undefined'], context.sourceCode) ||
              (options.type === 'ObjectExpression' &&
                options.properties.every(
                  (property) =>
                    property.type === 'Property' &&
                    !property.computed &&
                    (nameOrValue(property.key) !== 'timeout' ||
                      globalIdentifier(
                        unwrapped(property.value),
                        ['undefined'],
                        context.sourceCode,
                      )),
                ))
            )
              context.report({ node, messageId: 'missing' });
          },
        };
      },
    },
    'absence-only': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          absent:
            'Found a test that runs no code under test and only asserts that a path, export or module member does not exist. Bringing removed code back would be a decision, not a regression, so this test guards nothing. Delete it, or assert the behavior that callers rely on instead, such as the result of the code that replaced it. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const tests = new Map<Node, { absent: number; other: number; actions: number }>();
        return {
          CallExpression(node) {
            const test = enclosingTest(node, context.sourceCode);
            if (!test) return;
            const counts = tests.get(test) ?? { absent: 0, other: 0, actions: 0 };
            tests.set(test, counts);
            const names = frameworkReference(node.callee, context.sourceCode);
            if (names[0] === 'expect') {
              if (names.length > 2 || (names.length === 2 && names[1] !== 'soft')) return;
              if (assertsAbsence(node, context.sourceCode)) counts.absent += 1;
              else counts.other += 1;
            } else if (assertionHelper(node, names)) counts.other += 1;
            else if (!inspection(node.callee, context.sourceCode)) counts.actions += 1;
          },
          'Program:exit'() {
            for (const [test, counts] of tests) {
              if (counts.absent === 0 || counts.other > 0 || counts.actions > 0) continue;
              if (!hookedSuite(test, context.sourceCode))
                context.report({ node: test, messageId: 'absent' });
            }
          },
        };
      },
    },
    'expected-from-subject': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          derived:
            'Found an expected value that calls {{name}} with the same arguments as the asserted value. A wrong result then matches itself. Write the expected value out as a literal from the contract, a protocol or an independent example. To prove a relation such as order independence, compare calls on different inputs. A suppression comment is not the fix.',
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const names = frameworkReference(node.callee, context.sourceCode);
            if (names[0] !== 'expect' || names.length !== 1) return;
            const matcher = matcherOf(node);
            if (!matcher || matcher.negated || !equalityMatchers.has(matcher.name)) return;
            const actual = productionCall(node.arguments[0], context);
            if (!actual) return;
            const recomputes = (current: Node) => {
              const expected = productionCall(current, context);
              return (
                expected !== undefined &&
                expected.call !== actual.call &&
                expected.variable === actual.variable &&
                sameArguments(expected.call, actual.call, context.sourceCode)
              );
            };
            const argument = matcher.arguments.find((entry) => hasDescendant(entry, recomputes));
            if (!argument) return;
            context.report({
              node: argument,
              messageId: 'derived',
              data: { name: context.sourceCode.getText(actual.call.callee) },
            });
          },
        };
      },
    },
    'cli-tree-once': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          perRow:
            'Found a createCli call that builds the same command tree for every row of a loop or an array callback, directly or through a function in this file: none of its arguments change from row to row. A busy runner can push the test past its time limit. Build the tree once before the loop and read every row from it. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const calls: NodeOf<'CallExpression'>[] = [];
        return {
          CallExpression(node) {
            calls.push(node);
          },
          'Program:exit'() {
            const { sourceCode } = context;
            const builders = buildingFunctions(calls, sourceCode, (call, owner) =>
              sameTreeEveryRow({ call, region: owner, sourceCode }),
            );
            for (const call of calls) {
              const region = perRowRegion(call, sourceCode);
              if (
                region &&
                (sameTreeEveryRow({ call, region, sourceCode }) ||
                  builtBy(builders, calledFunction(call.callee, sourceCode)))
              )
                context.report({ node: call, messageId: 'perRow' });
              if (!rowMethodCall(call)) continue;
              for (const argument of call.arguments)
                if (builtBy(builders, calledFunction(argument, sourceCode)))
                  context.report({ node: argument, messageId: 'perRow' });
            }
          },
        };
      },
    },
    'compiler-at-module-scope': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          timedCompile:
            'Found TypeScript compiler work inside a test or a test hook with no time budget for it: a createProgram or getPreEmitDiagnostics call, a getTypeChecker, getSemanticDiagnostics, getDeclarationDiagnostics or getGlobalDiagnostics method call, or a function from a module that makes one of the first two calls or reaches such a module through its relative imports, directly or through a function in this file. Compiler work counts against the test or hook time limit, and coverage slows the compiler several times over. Build the program and read its answers at module scope, where only collection waits for them, or pass the test, its describe block or the hook a timeout of at least {{minimum}} ms. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const calls: NodeOf<'CallExpression'>[] = [];
        return {
          CallExpression(node) {
            calls.push(node);
          },
          'Program:exit'() {
            const { sourceCode } = context;
            const compiler = compilerFunctions(context.filename);
            const compiles = (call: NodeOf<'CallExpression'>) =>
              (call.callee.type === 'MemberExpression' &&
                programMethods.has(memberName(call.callee))) ||
              importedFunctionReference(call.callee, sourceCode, compiler);
            const builders = buildingFunctions(calls, sourceCode, compiles);
            for (const call of calls) {
              if (!unbudgetedCompile(call, sourceCode)) continue;
              if (compiles(call) || builtBy(builders, calledFunction(call.callee, sourceCode)))
                context.report({
                  node: call,
                  messageId: 'timedCompile',
                  data: { minimum: String(minimumCompilerTimeout) },
                });
            }
          },
        };
      },
    },
    'typed-matchers': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          untyped:
            "Found Vitest's expect.{{name}}, which Vitest types as any, so a value a test stores next to it hides from no-unsafe-assignment. Import matching from tests/matchers and call matching.{{name}} instead; add the matcher there if it is missing. A suppression comment is not the fix.",
        },
      },
      create(context) {
        if (context.filename.replace(/\.(?:js|ts)$/u, '') === matchersModule) return {};
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            const names = frameworkReference(node, sourceCode);
            const modifiers = names.slice(1, -1);
            if (
              names[0] !== 'expect' ||
              names.length < 2 ||
              !modifiers.every((modifier) => modifier === 'not') ||
              !asymmetricMatchers.has(names.at(-1))
            )
              return;
            context.report({
              node,
              messageId: 'untyped',
              data: { name: [...modifiers, names.at(-1)].join('.') },
            });
          },
        };
      },
    },
    'child-home': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          homeless:
            "Found a child process environment that sets neither HOME nor a spread environment. The child then finds the developer's real home from the account database, outside the temporary home that tests/isolated-home.ts gives the run, and can reach the real Stendar install. Spread isolatedChildEnvironment() from tests/isolated-home.ts into it. A suppression comment is not the fix.",
          inherited:
            "Found an object that spreads process.env. A test that hands it to a child process, itself or through a helper, gives the child every variable of the developer's environment, the ones the test never names included. Spread isolatedChildEnvironment() from tests/isolated-home.ts instead, and name beside it the variables the child needs, such as PATH. A suppression comment is not the fix.",
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const environments = (node: Node | null | undefined, seen: Set<Node>): Node[] => {
          const current = unwrapped(node);
          if (!current || seen.has(current)) return [];
          seen.add(current);
          if (current.type === 'ObjectExpression') return [current];
          if (current.type === 'LogicalExpression')
            return [...environments(current.left, seen), ...environments(current.right, seen)];
          if (current.type === 'ConditionalExpression')
            return [
              ...environments(current.consequent, seen),
              ...environments(current.alternate, seen),
            ];
          if (current.type !== 'Identifier') return [];
          const definition = binding(current, sourceCode)?.defs[0];
          return definition?.type === 'Variable' &&
            definition.parent?.type === 'VariableDeclaration' &&
            definition.parent.kind === 'const' &&
            definition.node.type === 'VariableDeclarator' &&
            definition.node.id.type === 'Identifier'
            ? environments(definition.node.init, seen)
            : [];
        };
        const homeless = (environment: Node): boolean =>
          environment.type === 'ObjectExpression' &&
          environment.properties.every(
            (property) =>
              property.type !== 'SpreadElement' &&
              (property.computed || nameOrValue(property.key) !== 'HOME'),
          );
        return {
          ObjectExpression(node) {
            for (const property of node.properties) {
              if (
                property.type === 'SpreadElement' &&
                calleePath(property.argument) === 'process.env'
              )
                context.report({ node: property, messageId: 'inherited' });
            }
          },
          CallExpression(node) {
            if (!childProcessCalls.has(calleeName(node.callee, context.sourceCode))) return;
            for (const argument of node.arguments) {
              const options = unwrapped(argument);
              if (options?.type !== 'ObjectExpression') continue;
              for (const property of options.properties) {
                if (property.type === 'SpreadElement' || property.computed) continue;
                if (nameOrValue(property.key) !== 'env') continue;
                const value = property.shorthand ? property.key : property.value;
                for (const environment of environments(value, new Set())) {
                  if (homeless(environment))
                    context.report({ node: environment, messageId: 'homeless' });
                }
              }
            }
          },
        };
      },
    },
    'runtime-contract': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          conditional:
            "Found a conditional test without a declared lane. Make requireLane from tests/applicability, with a string-literal lane, the test's first statement, or state the applicability rule in the test instead. Do not skip the test; a suppression comment is not the fix.",
          disabled:
            'Found a focused, skipped, todo or empty test, which cannot prove a contract. Remove .only, .skip or .todo and give the test a body that drives the interface and asserts the promised end state; delete it if it proves nothing. A suppression comment is not the fix.',
          placeholder:
            'Found an assertion on a literal or constant placeholder. Pass the value the code under test produced to expect, and compare it with an expected value from the contract. A suppression comment is not the fix.',
          replacedTick:
            'Found process.nextTick replaced in a test. Vitest swaps process.nextTick whenever the worker reports to its parent, so the replacement can vanish while the test waits, and the test hangs on a busy machine. To see an error thrown on a later tick, run the code in a child process and compare how that process ended, as control/tests/termination.test.ts does. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const isProcess = (node: Node | null | undefined) =>
          globalIdentifier(unwrapped(node), ['process'], sourceCode);
        return {
          AssignmentExpression(node) {
            const target = unwrapped(node.left);
            if (
              target?.type === 'MemberExpression' &&
              memberName(target) === 'nextTick' &&
              isProcess(target.object)
            )
              context.report({ node, messageId: 'replacedTick' });
          },
          MemberExpression(node) {
            if (testContextSkip(node, sourceCode)) {
              context.report({ node, messageId: 'conditional' });
            }
            const names = frameworkReference(node, sourceCode);
            if (!testNames.has(names[0])) return;
            const method = names.at(-1);
            if (forbiddenMethods.has(method)) context.report({ node, messageId: 'disabled' });
            if (conditionalMethods.has(method)) {
              context.report({ node, messageId: 'conditional' });
            }
          },
          CallExpression(node) {
            const names = frameworkReference(node.callee, sourceCode);
            if (
              names[0] === 'vi' &&
              names[1] === 'spyOn' &&
              isProcess(node.arguments[0]) &&
              staticString(node.arguments[1], sourceCode) === 'nextTick'
            )
              context.report({ node, messageId: 'replacedTick' });
            if (laneRequirement(node, context) && !declaredApplicability(node, context)) {
              context.report({ node, messageId: 'conditional' });
            }
            if (
              names[0] === 'expect' &&
              names.length === 1 &&
              literalValue(node.arguments[0], sourceCode) &&
              !hasObservedMatcherArgument(node, sourceCode)
            ) {
              context.report({ node, messageId: 'placeholder' });
            }
            if (!testNames.has(names[0])) return;
            if (names[0] === 'it' || names[0] === 'test') {
              for (const argument of node.arguments) {
                if (
                  functionExpression(argument) &&
                  argument.body?.type === 'BlockStatement' &&
                  argument.body.body.length === 0
                ) {
                  context.report({ node: argument, messageId: 'disabled' });
                }
              }
            }
            if (
              node.callee.type === 'CallExpression' ||
              (names.at(-1) !== 'each' && names.at(-1) !== 'for')
            ) {
              for (const [index, argument] of node.arguments.entries()) {
                if (index === 0) continue;
                if (isCallback(argument, sourceCode) || numericTimeout(argument, sourceCode))
                  continue;
                if (!validOptions(argument, context))
                  context.report({ node: argument, messageId: 'conditional' });
              }
            }
            for (let parent: Node | null = node.parent; parent; parent = parent.parent) {
              if (
                [
                  'IfStatement',
                  'ConditionalExpression',
                  'LogicalExpression',
                  'SwitchCase',
                ].includes(parent.type)
              ) {
                context.report({ node, messageId: 'conditional' });
                break;
              }
            }
          },
        };
      },
    },
  },
};

export default plugin;
