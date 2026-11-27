import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { binding, nameOrValue } from './scope-binding.ts';

const globalObjects: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self']);

function globalObject(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  if (node?.type !== 'Identifier' || visited.has(node)) return false;
  visited.add(node);
  const definition = binding(node, sourceCode)?.defs[0];
  if (!definition) return globalObjects.has(node.name);
  return (
    definition.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.node.id.type === 'Identifier' &&
    globalObject(definition.node.init, sourceCode, visited)
  );
}

function propertyName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): unknown {
  if (!node || visited.has(node)) return undefined;
  visited.add(node);
  if (node.type === 'Literal') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked;
  if (node.type !== 'Identifier') return undefined;
  const definition = binding(node, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator'
    ? propertyName(definition.node.init, sourceCode, visited)
    : undefined;
}

const plugin: Plugin = {
  meta: { name: 'logging-policy' },
  rules: {
    'no-global-console': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          structured:
            'Found global console access in application code. Write diagnostics through the module structured Logger from @stendar/core/logger, and write CLI text or JSON output through interfaces/cli/src/output.ts. Only those two modules may access the global console; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        function reportConsoleModule(node: Node | null | undefined) {
          const name = propertyName(node, sourceCode);
          if ((name === 'console' || name === 'node:console') && node)
            context.report({ node, messageId: 'structured' });
        }
        function reportDestructure(pattern: Node, value: Node | null) {
          if (pattern.type !== 'ObjectPattern' || !globalObject(value, sourceCode)) return;
          for (const property of pattern.properties) {
            if (property.type !== 'Property') continue;
            const name = property.computed
              ? propertyName(property.key, sourceCode)
              : nameOrValue(property.key);
            if (name === 'console') context.report({ node: property, messageId: 'structured' });
          }
        }
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') reportConsoleModule(node.source);
          },
          ExportNamedDeclaration(node) {
            if (node.exportKind !== 'type') reportConsoleModule(node.source);
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== 'type') reportConsoleModule(node.source);
          },
          ImportExpression(node) {
            reportConsoleModule(node.source);
          },
          CallExpression(node) {
            if (
              node.callee.type === 'Identifier' &&
              node.callee.name === 'require' &&
              !binding(node.callee, sourceCode)?.defs.length
            )
              reportConsoleModule(node.arguments[0]);
          },
          Identifier(node) {
            if (node.name !== 'console') return;
            const scope = sourceCode.getScope(node);
            if (!scope.references.some((reference) => reference.identifier === node)) return;
            if (!binding(node, sourceCode)?.defs.length)
              context.report({ node, messageId: 'structured' });
          },
          MemberExpression(node) {
            const name = node.computed
              ? propertyName(node.property, sourceCode)
              : node.property.name;
            if (name === 'console' && globalObject(node.object, sourceCode))
              context.report({ node, messageId: 'structured' });
          },
          VariableDeclarator(node) {
            reportDestructure(node.id, node.init);
          },
          AssignmentExpression(node) {
            reportDestructure(node.left, node.right);
          },
        };
      },
    },
  },
};

export default plugin;
