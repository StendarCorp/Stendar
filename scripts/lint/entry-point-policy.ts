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

function staticIndex(node: Node | null | undefined, sourceCode: SourceCode): number | undefined {
  const current = unwrapped(node);
  if (current?.type === 'Literal' && typeof current.value === 'number') return current.value;
  const text = staticString(current, sourceCode);
  return typeof text === 'string' && /^\d+$/u.test(text) ? Number(text) : undefined;
}

function restElementOrigin(
  node: NodeOf<'Identifier'>,
  sourceCode: SourceCode,
): { readonly source: Node | null | undefined; readonly position: number } | undefined {
  const definition = binding(node, sourceCode)?.defs[0];
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
    return undefined;
  const pattern = definition.node.id;
  if (pattern.type !== 'ArrayPattern') return undefined;
  const position = pattern.elements.findIndex(
    (element) => element?.type === 'RestElement' && element.argument === definition.name,
  );
  return position === -1 ? undefined : { source: definition.node.init, position };
}

function argvIndexOfFirstElement(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  depth = 0,
): number | undefined {
  const current = unwrapped(node);
  if (!current || depth > aliasDepth) return undefined;
  if (current.type === 'MemberExpression')
    return memberName(current, sourceCode) === 'argv' && isProcess(current.object, sourceCode)
      ? 0
      : undefined;
  if (current.type === 'Identifier') {
    if (importFromProcess(current, sourceCode) === 'argv') return 0;
    const rest = restElementOrigin(current, sourceCode);
    if (rest !== undefined) {
      const offset = argvIndexOfFirstElement(rest.source, sourceCode, depth + 1);
      return offset === undefined ? undefined : offset + rest.position;
    }
    return argvIndexOfFirstElement(constInit(current, sourceCode), sourceCode, depth + 1);
  }
  if (current.type !== 'CallExpression') return undefined;
  const callee = unwrapped(current.callee);
  if (callee?.type !== 'MemberExpression' || memberName(callee, sourceCode) !== 'slice')
    return undefined;
  const offset = argvIndexOfFirstElement(callee.object, sourceCode, depth + 1);
  if (offset === undefined) return undefined;
  if (current.arguments.length === 0) return offset;
  const start = staticIndex(current.arguments[0], sourceCode);
  return start === undefined ? undefined : offset + start;
}

function patternSource(pattern: Node): Node | null | undefined {
  const parent = pattern.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id === pattern) return parent.init;
  if (parent?.type === 'AssignmentExpression' && parent.left === pattern) return parent.right;
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'entry-point-policy' },
  rules: {
    'import-meta-main': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const sourceCode = context.sourceCode;
        const reads = (offset: number | undefined, index: number | undefined): boolean =>
          offset !== undefined && index !== undefined && offset + index === 1;
        const report = (node: Node, what: string): void => {
          context.report({ node, messageId: 'invokedPath', data: { what } });
        };
        return {
          MemberExpression(node) {
            if (
              node.computed &&
              reads(
                argvIndexOfFirstElement(node.object, sourceCode),
                staticIndex(node.property, sourceCode),
              )
            )
              report(node, 'a read of process.argv[1]');
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            if (
              callee?.type === 'MemberExpression' &&
              memberName(callee, sourceCode) === 'at' &&
              reads(
                argvIndexOfFirstElement(callee.object, sourceCode),
                staticIndex(node.arguments[0], sourceCode),
              )
            )
              report(node, 'a read of process.argv[1]');
          },
          ArrayPattern(node) {
            const offset = argvIndexOfFirstElement(patternSource(node), sourceCode);
            if (offset === undefined) return;
            node.elements.forEach((element, index) => {
              if (element !== null && element.type !== 'RestElement' && offset + index === 1)
                report(element, 'a binding of process.argv[1]');
            });
          },
          ObjectPattern(node) {
            const offset = argvIndexOfFirstElement(patternSource(node), sourceCode);
            if (offset === undefined) return;
            for (const property of node.properties)
              if (
                property.type === 'Property' &&
                (property.computed || property.key.type !== 'Identifier') &&
                reads(offset, staticIndex(property.key, sourceCode))
              )
                report(property, 'a binding of process.argv[1]');
          },
        };
      },
    },
  },
};

export default plugin;
