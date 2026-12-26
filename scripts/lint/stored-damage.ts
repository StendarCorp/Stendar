import { repositoryPath } from './owner-modules.ts';
import { firstOption, isJsonObject, stringArray } from './plugin-api.ts';
import type { Context, Node, Plugin } from './plugin-api.ts';
import { unwrapped } from './scope-binding.ts';

const tablesOwnedElsewhere = (context: Context): readonly string[] => {
  const owners = firstOption(context)?.owners;
  const path = repositoryPath(context.filename);
  return (Array.isArray(owners) ? owners : []).flatMap((owner) =>
    isJsonObject(owner) && typeof owner.module === 'string' && !path.startsWith(`${owner.module}/`)
      ? (stringArray(owner.tables) ?? [])
      : [],
  );
};

const plugin: Plugin = {
  meta: { name: 'stored-damage' },
  rules: {
    'table-through-owner': {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: {
              owners: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    module: { type: 'string' },
                    tables: { type: 'array', items: { type: 'string' }, uniqueItems: true },
                  },
                  required: ['module', 'tables'],
                  additionalProperties: false,
                },
              },
            },
            required: ['owners'],
            additionalProperties: false,
          },
        ],
        messages: {
          foreign:
            'Only the module that owns {{table}} names it, so that every reader finds the same rows in the same order and treats a damaged one alike. Call a function of that module, or add one there.',
        },
      },
      create(context) {
        const tables = tablesOwnedElsewhere(context);
        const check = (node: Node, text: string): void => {
          const words = new Set(text.match(/\w+/gu));
          for (const table of tables) {
            if (words.has(table)) context.report({ node, messageId: 'foreign', data: { table } });
          }
        };
        return {
          Literal(node) {
            if (typeof node.value === 'string') check(node, node.value);
          },
          TemplateElement(node) {
            check(node, node.value.raw);
          },
        };
      },
    },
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
