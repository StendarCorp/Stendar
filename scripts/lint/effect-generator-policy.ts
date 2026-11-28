import type { Node, Plugin } from './plugin-api.ts';

const effectGenerators: ReadonlySet<string> = new Set(['gen', 'fn', 'fnUntraced']);

const calleeName = (callee: Node): string | undefined => {
  if (callee.type === 'Identifier') return callee.name;
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  )
    return callee.property.name;
  if (callee.type === 'CallExpression') return calleeName(callee.callee);
  return undefined;
};

const functionTypes: ReadonlySet<Node['type']> = new Set([
  'FunctionExpression',
  'FunctionDeclaration',
  'ArrowFunctionExpression',
]);

const effectGenerator = (node: Node): boolean => {
  if (node.type !== 'FunctionExpression' || !node.generator) return false;
  const parent = node.parent;
  if (parent?.type !== 'CallExpression' || !parent.arguments.includes(node)) return false;
  const name = calleeName(parent.callee);
  return name !== undefined && effectGenerators.has(name);
};

const message =
  'A failed yield* ends an Effect generator without running its catch or finally, so the cleanup or handling there is skipped. Wipe secrets and release resources with Effect.ensuring, Effect.onExit or Effect.acquireRelease, and handle failures with Effect.catch.';

const plugin: Plugin = {
  meta: { name: 'effect-generator-policy' },
  rules: {
    'no-try-around-yield': {
      meta: { type: 'problem', schema: [], messages: { tryAroundYield: message } },
      create(context) {
        const reported = new Set<Node>();
        return {
          YieldExpression(node) {
            const guarding: Node[] = [];
            let child: Node = node;
            let current: Node | null = node.parent;
            while (current && !functionTypes.has(current.type)) {
              if (
                current.type === 'TryStatement' &&
                (current.block === child || (current.handler === child && current.finalizer))
              )
                guarding.push(current);
              child = current;
              current = current.parent;
            }
            if (!current || !effectGenerator(current)) return;
            for (const statement of guarding) {
              if (reported.has(statement)) continue;
              reported.add(statement);
              context.report({ node: statement, messageId: 'tryAroundYield' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
