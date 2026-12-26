import type { Plugin } from './plugin-api.ts';
import { unwrapped } from './scope-binding.ts';

const plugin: Plugin = {
  meta: { name: 'stored-damage' },
  rules: {
    'say-what-is-damaged': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unregistered:
            'A stored record that contradicts another one is damage. Throw damaged(context, kind, error) from @stendar/control/resources, so that only the item it belongs to is left out and the log names it. A bare error stops every other item in the same transaction.',
        },
      },
      create(context) {
        return {
          ThrowStatement(node) {
            const thrown = unwrapped(node.argument);
            if (
              thrown?.type !== 'NewExpression' ||
              thrown.callee.type !== 'Identifier' ||
              !thrown.callee.name.endsWith('StoredFactError')
            )
              return;
            let scope = context.sourceCode.getScope(node);
            for (;;) {
              if (scope.set.has('context')) {
                context.report({ node, messageId: 'unregistered' });
                return;
              }
              if (scope.upper === null) return;
              scope = scope.upper;
            }
          },
        };
      },
    },
  },
};

export default plugin;
