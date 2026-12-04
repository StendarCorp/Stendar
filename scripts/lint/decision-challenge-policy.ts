import { type Node, type Plugin } from './plugin-api.ts';

const settleNames: ReadonlySet<string> = new Set(['spendDecisionChallenge']);

const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const messages = {
  unsettled:
    'This {{what}} leaves the decision challenge open: the same function settles the challenge further down, so a caller refused here keeps its challenge until it expires. A human may hold only a few decision challenges at once, so refusals that keep them stall the next decision. Settle the challenge before the first exit of the function, then report the refusal from the settled result. A suppression comment is not the fix.',
};

function enclosingFunction(node: Node): Node | undefined {
  let current = node.parent;
  while (current) {
    if (functionTypes.has(current.type)) return current;
    current = current.parent;
  }
  return undefined;
}

function settleCall(node: Node): boolean {
  const callee = node.type === 'CallExpression' ? node.callee : undefined;
  if (callee === undefined) return false;
  if (callee.type === 'Identifier') return settleNames.has(callee.name);
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    settleNames.has(callee.property.name)
  );
}

const plugin: Plugin = {
  meta: { name: 'decision-challenge-policy' },
  rules: {
    'settle-before-refusing': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const settled = new Map<Node, number>();
        const exits: { readonly node: Node; readonly owner: Node; readonly what: string }[] = [];
        const noteExit = (node: Node, what: string) => {
          const owner = enclosingFunction(node);
          if (owner !== undefined) exits.push({ node, owner, what });
        };
        return {
          CallExpression(node) {
            if (!settleCall(node)) return;
            const owner = enclosingFunction(node);
            if (owner === undefined) return;
            const first = settled.get(owner);
            if (first === undefined || node.start < first) settled.set(owner, node.start);
          },
          ReturnStatement(node) {
            noteExit(node, 'refusal');
          },
          ThrowStatement(node) {
            noteExit(node, 'raised refusal');
          },
          'Program:exit'() {
            for (const exit of exits) {
              const first = settled.get(exit.owner);
              if (first === undefined || exit.node.start >= first) continue;
              context.report({
                node: exit.node,
                messageId: 'unsettled',
                data: { what: exit.what },
              });
            }
          },
        };
      },
    },
  },
};

export default plugin;
