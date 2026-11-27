import type { Node, NodeOf, Plugin } from './plugin-api.ts';
import { nameOrValue } from './scope-binding.ts';

const orderedFields: ReadonlySet<unknown> = new Set(['observedAt', 'sourceSequence']);
const comparingOperators: ReadonlySet<string> = new Set(['<', '>', '<=', '>=', '-']);
type Wrapper = NodeOf<
  | 'TSNonNullExpression'
  | 'ChainExpression'
  | 'TSAsExpression'
  | 'TSSatisfiesExpression'
  | 'ParenthesizedExpression'
>;

const wrappers: ReadonlySet<unknown> = new Set([
  'TSNonNullExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'ParenthesizedExpression',
]);
const conversions: ReadonlySet<string> = new Set(['String', 'Number', 'BigInt']);

function wrapper(node: Node | null | undefined): node is Wrapper {
  return wrappers.has(node?.type);
}

function fieldName(node: Node | null | undefined): unknown {
  if (wrapper(node)) return fieldName(node.expression);
  if (node?.type === 'Identifier') return node.name;
  if (node?.type !== 'MemberExpression') return undefined;
  if (!node.computed) return node.property.name;
  return node.property.type === 'Literal' ? node.property.value : undefined;
}

function orderedField(node: Node | null | undefined): boolean {
  if (wrapper(node)) return orderedField(node.expression);
  if (node?.type === 'LogicalExpression') {
    return [node.left, node.right].some((branch) => orderedField(branch));
  }
  if (node?.type === 'ConditionalExpression') {
    return [node.consequent, node.alternate].some((branch) => orderedField(branch));
  }
  if (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    conversions.has(node.callee.name)
  ) {
    return orderedField(node.arguments[0]);
  }
  return orderedFields.has(fieldName(node));
}

function calleeName(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed) {
    const object = node.object.type === 'Identifier' ? `${node.object.name}.` : '';
    return `${object}${node.property.name}`;
  }
  return undefined;
}

function digestsEvidence(argument: Node | undefined): boolean {
  return (
    argument?.type === 'ObjectExpression' &&
    argument.properties.some(
      (property) =>
        property.type === 'Property' &&
        !property.computed &&
        orderedFields.has(nameOrValue(property.key)),
    )
  );
}

const plugin: Plugin = {
  meta: { name: 'evidence-order' },
  rules: {
    'one-owner': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          order:
            'Compare evidence times and source sequences with compareObservationInstants or compareEvidenceSource from @stendar/control/contracts.',
          identity:
            'Identify provider evidence with providerEvidenceFactDigest or providerEvidenceDigest from @stendar/control/actions.',
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const name = calleeName(node.callee);
            if (name === 'Date.parse' && orderedField(node.arguments[0])) {
              context.report({ node, messageId: 'order' });
            }
            if (
              node.callee.type === 'MemberExpression' &&
              fieldName(node.callee) === 'localeCompare' &&
              orderedField(node.callee.object)
            ) {
              context.report({ node, messageId: 'order' });
            }
            if (name?.startsWith('canonicalJson') && digestsEvidence(node.arguments[0])) {
              context.report({ node, messageId: 'identity' });
            }
          },
          NewExpression(node) {
            if (calleeName(node.callee) === 'Date' && orderedField(node.arguments[0])) {
              context.report({ node, messageId: 'order' });
            }
          },
          BinaryExpression(node) {
            if (
              comparingOperators.has(node.operator) &&
              (orderedField(node.left) || orderedField(node.right))
            ) {
              context.report({ node, messageId: 'order' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
