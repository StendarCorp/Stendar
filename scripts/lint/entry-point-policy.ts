import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import {
  binding,
  globalIdentifier,
  memberName,
  specifierName,
  staticString,
  unwrapped,
} from './scope-binding.ts';

const messages = {
  invokedPath:
    'Found {{what}}. A script that compares the invoked path with its own module to decide whether it is the entry point does nothing and exits 0 when it is run through a symlink, because Node loads the main module from its real path. Decide with import.meta.main, which Node sets on the module it loaded as the entry point. A suppression comment is not the fix.',
  mutableArgv:
    'Found process.argv, or a slice of it that still holds the invoked path, kept in a binding that can be reassigned. This rule follows argv only through const bindings, so a later read of the invoked path through this binding could decide the entry point unseen and exit 0 when the script is run through a symlink. Keep it in a const, or slice off the entry path first with process.argv.slice(2). A suppression comment is not the fix.',
};

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const globalObjects = ['globalThis', 'global'];
const aliasDepth = 8;

function importFromProcess(node: NodeOf<'Identifier'>, sourceCode: SourceCode): string | undefined {
  const definition = binding(node, sourceCode)?.defs[0];
  if (
    definition?.type !== 'ImportBinding' ||
    definition.parent?.type !== 'ImportDeclaration' ||
    !processModules.has(definition.parent.source.value)
  )
    return undefined;
  if (definition.node.type === 'ImportSpecifier') return specifierName(definition.node.imported);
  return 'default';
}

function constInit(node: NodeOf<'Identifier'>, sourceCode: SourceCode): Node | null | undefined {
  const definition = binding(node, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.node.id === definition.name &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const'
    ? definition.node.init
    : undefined;
}

function isProcess(node: Node | null | undefined, sourceCode: SourceCode, depth = 0): boolean {
  const current = unwrapped(node);
  if (!current || depth > aliasDepth) return false;
  if (current.type === 'Identifier') {
    if (globalIdentifier(current, ['process'], sourceCode)) return true;
    if (importFromProcess(current, sourceCode) === 'default') return true;
    return isProcess(constInit(current, sourceCode), sourceCode, depth + 1);
  }
  return (
    current.type === 'MemberExpression' &&
    memberName(current, sourceCode) === 'process' &&
    globalIdentifier(unwrapped(current.object), globalObjects, sourceCode)
  );
}

function staticIndex(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  depth = 0,
): number | undefined {
  const current = unwrapped(node);
  if (!current || depth > aliasDepth) return undefined;
  if (current.type === 'Literal' && typeof current.value === 'number') return current.value;
  if (current.type === 'Identifier') {
    const init = constInit(current, sourceCode);
    if (init) return staticIndex(init, sourceCode, depth + 1);
  }
  const text = staticString(current, sourceCode);
  return typeof text === 'string' && /^\d+$/u.test(text) ? Number(text) : undefined;
}

function propertyName(
  property: NodeOf<'Property'>,
  sourceCode: SourceCode,
): string | null | undefined {
  if (!property.computed && property.key.type === 'Identifier') return property.key.name;
  return staticString(property.key, sourceCode);
}

function destructuresProcess(pattern: Node, sourceCode: SourceCode, depth: number): boolean {
  const parent = pattern.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id === pattern)
    return isProcess(parent.init, sourceCode, depth);
  if (parent?.type === 'AssignmentExpression' && parent.left === pattern)
    return isProcess(parent.right, sourceCode, depth);
  return false;
}

interface ArgvRange {
  readonly start: number;
  readonly end: number | undefined;
}

const wholeArgv: ArgvRange = { start: 0, end: undefined };
const assigningOperators: ReadonlySet<string> = new Set(['=', '||=', '&&=', '??=']);
const targetWrappers: ReadonlySet<Node['type']> = new Set([
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ParenthesizedExpression',
]);

function shifted(range: ArgvRange | undefined, by: number): ArgvRange | undefined {
  return range === undefined ? undefined : { start: range.start + by, end: range.end };
}

function holds(range: ArgvRange | undefined, position: number): boolean {
  return (
    range !== undefined &&
    range.start <= position &&
    (range.end === undefined || position < range.end)
  );
}

function patternArgvRange(
  pattern: Node,
  sourceCode: SourceCode,
  depth: number,
): ArgvRange | undefined {
  const parent = pattern.parent;
  if (!parent || depth > aliasDepth) return undefined;
  if (parent.type === 'AssignmentPattern' && parent.left === pattern)
    return patternArgvRange(parent, sourceCode, depth);
  if (targetWrappers.has(parent.type)) return patternArgvRange(parent, sourceCode, depth);
  if (parent.type === 'VariableDeclarator' && parent.id === pattern)
    return argvRange(parent.init, sourceCode, depth);
  if (
    parent.type === 'AssignmentExpression' &&
    parent.left === pattern &&
    assigningOperators.has(parent.operator)
  )
    return argvRange(parent.right, sourceCode, depth);
  if (
    parent.type === 'Property' &&
    parent.value === pattern &&
    parent.parent?.type === 'ObjectPattern' &&
    propertyName(parent, sourceCode) === 'argv' &&
    destructuresProcess(parent.parent, sourceCode, depth)
  )
    return wholeArgv;
  return undefined;
}

function targetArgvRange(
  target: Node,
  sourceCode: SourceCode,
  depth: number,
): ArgvRange | undefined {
  const parent = target.parent;
  if (!parent || depth > aliasDepth) return undefined;
  if (targetWrappers.has(parent.type)) return targetArgvRange(parent, sourceCode, depth);
  if (parent.type === 'AssignmentPattern' && parent.left === target)
    return targetArgvRange(parent, sourceCode, depth) ?? argvRange(parent.right, sourceCode, depth);
  if (parent.type !== 'RestElement') return patternArgvRange(target, sourceCode, depth);
  if (parent.parent?.type !== 'ArrayPattern') return undefined;
  const position = parent.parent.elements.findIndex((element) => element === parent);
  return shifted(patternArgvRange(parent.parent, sourceCode, depth), position);
}

function constArgvRange(
  node: NodeOf<'Identifier'>,
  sourceCode: SourceCode,
  depth: number,
): ArgvRange | undefined {
  const definition = binding(node, sourceCode)?.defs[0];
  if (
    definition?.type !== 'Variable' ||
    definition.parent?.type !== 'VariableDeclaration' ||
    definition.parent.kind !== 'const'
  )
    return undefined;
  return targetArgvRange(definition.name, sourceCode, depth);
}

function boundNames(pattern: Node | null | undefined): NodeOf<'Identifier'>[] {
  if (!pattern) return [];
  if (pattern.type === 'Identifier') return [pattern];
  if (targetWrappers.has(pattern.type)) return boundNames(unwrapped(pattern));
  if (pattern.type === 'ObjectPattern')
    return pattern.properties.flatMap((property) =>
      boundNames(property.type === 'Property' ? property.value : property.argument),
    );
  if (pattern.type === 'ArrayPattern')
    return pattern.elements.flatMap((element) => boundNames(element));
  if (pattern.type === 'RestElement') return boundNames(pattern.argument);
  if (pattern.type === 'AssignmentPattern') return boundNames(pattern.left);
  return [];
}

function sliced(
  range: ArgvRange,
  call: NodeOf<'CallExpression'>,
  sourceCode: SourceCode,
): ArgvRange | undefined {
  const [first, second] = call.arguments;
  if (first === undefined) return range;
  const begin = staticIndex(first, sourceCode);
  if (begin === undefined) return undefined;
  const start = range.start + begin;
  if (second === undefined) return { start, end: range.end };
  const stop = staticIndex(second, sourceCode);
  if (stop === undefined) return { start, end: range.end };
  const end = range.start + stop;
  return { start, end: range.end === undefined ? end : Math.min(end, range.end) };
}

function argvRange(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  depth = 0,
): ArgvRange | undefined {
  const current = unwrapped(node);
  if (!current || depth > aliasDepth) return undefined;
  if (current.type === 'MemberExpression')
    return memberName(current, sourceCode) === 'argv' && isProcess(current.object, sourceCode)
      ? wholeArgv
      : undefined;
  if (current.type === 'Identifier') {
    if (importFromProcess(current, sourceCode) === 'argv') return wholeArgv;
    return constArgvRange(current, sourceCode, depth + 1);
  }
  if (current.type !== 'CallExpression') return undefined;
  const callee = unwrapped(current.callee);
  if (callee?.type !== 'MemberExpression' || memberName(callee, sourceCode) !== 'slice')
    return undefined;
  const range = argvRange(callee.object, sourceCode, depth + 1);
  return range === undefined ? undefined : sliced(range, current, sourceCode);
}

function isParameterDefault(node: NodeOf<'AssignmentPattern'>): boolean {
  const owner = node.parent;
  return (
    (owner?.type === 'FunctionDeclaration' ||
      owner?.type === 'FunctionExpression' ||
      owner?.type === 'ArrowFunctionExpression') &&
    owner.params.some((parameter) => parameter === node)
  );
}

const plugin: Plugin = {
  meta: { name: 'entry-point-policy' },
  rules: {
    'import-meta-main': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const sourceCode = context.sourceCode;
        const reads = (range: ArgvRange | undefined, index: number | undefined): boolean =>
          range !== undefined &&
          index !== undefined &&
          range.start + index === 1 &&
          holds(range, 1);
        const report = (node: Node, what: string): void => {
          context.report({ node, messageId: 'invokedPath', data: { what } });
        };
        const reportMutable = (names: readonly NodeOf<'Identifier'>[]): void => {
          for (const name of names)
            if (holds(targetArgvRange(name, sourceCode, 0), 1))
              context.report({ node: name, messageId: 'mutableArgv' });
        };
        return {
          VariableDeclaration(node) {
            if (node.kind === 'const') return;
            for (const declarator of node.declarations) reportMutable(boundNames(declarator.id));
          },
          AssignmentExpression(node) {
            if (assigningOperators.has(node.operator)) reportMutable(boundNames(node.left));
          },
          AssignmentPattern(node) {
            if (isParameterDefault(node)) reportMutable(boundNames(node.left));
          },
          MemberExpression(node) {
            if (
              node.computed &&
              reads(argvRange(node.object, sourceCode), staticIndex(node.property, sourceCode))
            )
              report(node, 'a read of process.argv[1]');
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            if (
              callee?.type === 'MemberExpression' &&
              memberName(callee, sourceCode) === 'at' &&
              reads(
                argvRange(callee.object, sourceCode),
                staticIndex(node.arguments[0], sourceCode),
              )
            )
              report(node, 'a read of process.argv[1]');
          },
          ArrayPattern(node) {
            const range = patternArgvRange(node, sourceCode, 0);
            if (range === undefined) return;
            node.elements.forEach((element, index) => {
              if (element !== null && element.type !== 'RestElement' && reads(range, index))
                report(element, 'a binding of process.argv[1]');
            });
          },
          ObjectPattern(node) {
            const range = patternArgvRange(node, sourceCode, 0);
            if (range === undefined) return;
            for (const property of node.properties)
              if (
                property.type === 'Property' &&
                (property.computed || property.key.type !== 'Identifier') &&
                reads(range, staticIndex(property.key, sourceCode))
              )
                report(property, 'a binding of process.argv[1]');
          },
        };
      },
    },
  },
};

export default plugin;
