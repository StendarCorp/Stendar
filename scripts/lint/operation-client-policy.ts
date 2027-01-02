import { ownedByConfiguredModule, ownerModulesSchema } from './owner-modules.ts';
import type { Context, Node, Plugin } from './plugin-api.ts';
import { moduleName } from './scope-binding.ts';

const wireClient = '@stendar/client-wire';
const callsByName = '@stendar/operation-client/by-name';

const everyMentionOf = (context: Context, specifier: string, messageId: string) => {
  const check = (node: Node) => {
    const text = moduleName(node, context.sourceCode);
    if (text === specifier || text?.startsWith(`${specifier}/`) === true)
      context.report({ node, messageId });
  };
  return { Literal: check, TemplateLiteral: check, BinaryExpression: check };
};

const plugin: Plugin = {
  meta: { name: 'operation-client-policy' },
  rules: {
    'no-wire-client': {
      meta: {
        type: 'problem',
        schema: ownerModulesSchema,
        messages: {
          wire: "Found the raw daemon client '@stendar/client-wire', whose answers nobody has checked against the operation's contract or the request. Call the operation through the OperationClient from @stendar/operation-client, which releases an answer only after both checks. A type import opens the same door, and a suppression comment is not the fix.",
        },
      },
      create: (context) =>
        ownedByConfiguredModule(context) ? {} : everyMentionOf(context, wireClient, 'wire'),
    },
    'named-call-owner': {
      meta: {
        type: 'problem',
        schema: ownerModulesSchema,
        messages: {
          named:
            "Found '@stendar/operation-client/by-name', which calls any operation by its name and gives back an answer without its type. Only a command or tool whose user names the operation may use it. Import the operation from @stendar/operation-client/operations and call read or change with it, so the compiler makes you handle every result; a suppression comment is not the fix.",
        },
      },
      create: (context) =>
        ownedByConfiguredModule(context) ? {} : everyMentionOf(context, callsByName, 'named'),
    },
  },
};

export default plugin;
