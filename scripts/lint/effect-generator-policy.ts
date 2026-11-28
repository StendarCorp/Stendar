import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { binding, unwrapped } from './scope-binding.ts';

const effectGeneratorCalls: ReadonlySet<string> = new Set(['gen', 'fn', 'fnUntraced']);

const calleeName = (callee: Node): string | undefined => {
  const current = unwrapped(callee);
  if (!current) return undefined;
  if (current.type === 'Identifier') return current.name;
  if (
    current.type === 'MemberExpression' &&
    !current.computed &&
    current.property.type === 'Identifier'
  )
    return current.property.name;
  if (current.type === 'CallExpression') return calleeName(current.callee);
  return undefined;
};

const functionTypes: ReadonlySet<Node['type']> = new Set([
  'FunctionExpression',
  'FunctionDeclaration',
  'ArrowFunctionExpression',
]);

const generatorFunction = (node: Node | null | undefined): boolean =>
  (node?.type === 'FunctionExpression' || node?.type === 'FunctionDeclaration') && node.generator;

const generatorArgument = (argument: Node, sourceCode: SourceCode): Node | undefined => {
  const current = unwrapped(argument);
  if (!current) return undefined;
  if (generatorFunction(current)) return current;
  if (current.type !== 'Identifier') return undefined;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'FunctionName' && generatorFunction(definition.node))
    return definition.node;
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
    const init = unwrapped(definition.node.init);
    return generatorFunction(init) ? (init ?? undefined) : undefined;
  }
  return undefined;
};

const message =
  'A failed yield* ends an Effect generator without running its catch or finally, so the cleanup or handling there is skipped. Wipe secrets and release resources with Effect.ensuring, Effect.onExit or Effect.acquireRelease, and handle failures with Effect.catch.';

const plugin: Plugin = {
  meta: { name: 'effect-generator-policy' },
  rules: {
    'no-try-around-yield': {
      meta: { type: 'problem', schema: [], messages: { tryAroundYield: message } },
      create(context) {
        const { sourceCode } = context;
        const effectGenerators = new Set<Node>();
        const guardedYields = new Map<Node, Set<Node>>();
        return {
          CallExpression(node) {
            const name = calleeName(node.callee);
            if (name === undefined || !effectGeneratorCalls.has(name)) return;
            for (const argument of node.arguments) {
              const generator = generatorArgument(argument, sourceCode);
              if (generator) effectGenerators.add(generator);
            }
          },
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
            if (!current || guarding.length === 0) return;
            const tries = guardedYields.get(current) ?? new Set<Node>();
            for (const statement of guarding) tries.add(statement);
            guardedYields.set(current, tries);
          },
          'Program:exit'() {
            for (const [generator, tries] of guardedYields) {
              if (!effectGenerators.has(generator)) continue;
              for (const statement of tries)
                context.report({ node: statement, messageId: 'tryAroundYield' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
