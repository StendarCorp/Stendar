import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import { binding, nameOrValue, staticString, unwrapped } from './scope-binding.ts';

const globalObjects: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self']);

function unboundGlobal(
  node: Node | null | undefined,
  names: ReadonlySet<string>,
  sourceCode: SourceCode,
): boolean {
  const current = unwrapped(node);
  return (
    current?.type === 'Identifier' &&
    names.has(current.name) &&
    !binding(current, sourceCode)?.defs.length
  );
}

function memberName(
  node: NodeOf<'MemberExpression'>,
  sourceCode: SourceCode,
): string | null | undefined {
  return node.computed ? staticString(node.property, sourceCode) : node.property.name;
}

function jsonObject(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (unboundGlobal(current, new Set(['JSON']), sourceCode)) return true;
  return (
    current?.type === 'MemberExpression' &&
    memberName(current, sourceCode) === 'JSON' &&
    unboundGlobal(current.object, globalObjects, sourceCode)
  );
}

const plugin: Plugin = {
  meta: { name: 'stored-json' },
  rules: {
    'one-owner': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          owner:
            'Parse JSON in control with parseCanonicalJson or parseJsonAnySpelling from @stendar/control/contracts. Use parseCanonicalJson for stored text whose value a digest, hash or signature binds, so that a re-spelled copy of the same value fails to read. Use parseJsonAnySpelling only for text whose spelling nothing binds.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'parse' && jsonObject(node.object, sourceCode))
              context.report({ node, messageId: 'owner' });
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'ObjectPattern' || !jsonObject(node.init, sourceCode)) return;
            for (const property of node.id.properties) {
              if (property.type !== 'Property') continue;
              const name = property.computed
                ? staticString(property.key, sourceCode)
                : nameOrValue(property.key);
              if (name === 'parse') context.report({ node: property, messageId: 'owner' });
            }
          },
          Identifier(node) {
            if (node.name !== 'JSON' || node.parent?.type === 'MemberExpression') return;
            const scope = sourceCode.getScope(node);
            if (!scope.references.some((reference) => reference.identifier === node)) return;
            if (!binding(node, sourceCode)?.defs.length)
              context.report({ node, messageId: 'owner' });
          },
        };
      },
    },
  },
};

export default plugin;
