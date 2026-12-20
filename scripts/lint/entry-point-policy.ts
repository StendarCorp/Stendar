import type { Node, Plugin } from './plugin-api.ts';
import { unwrapped } from './scope-binding.ts';

const messages = {
  invokedPath:
    'Found {{what}}. A script that compares the invoked path with its own module to decide whether it is the entry point does nothing and exits 0 when it is run through a symlink, because Node loads the main module from its real path. Decide with import.meta.main, which Node sets on the module it loaded as the entry point. A suppression comment is not the fix.',
};

function isProcessArgv(node: Node | null | undefined): boolean {
  const member = unwrapped(node);
  if (member?.type !== 'MemberExpression' || member.computed) return false;
  const object = unwrapped(member.object);
  return (
    object?.type === 'Identifier' &&
    object.name === 'process' &&
    member.property.type === 'Identifier' &&
    member.property.name === 'argv'
  );
}

const isOne = (node: Node | null | undefined): boolean => {
  const value = unwrapped(node);
  return value?.type === 'Literal' && value.value === 1;
};

const plugin: Plugin = {
  meta: { name: 'entry-point-policy' },
  rules: {
    'import-meta-main': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        return {
          MemberExpression(node) {
            if (!isProcessArgv(node.object)) return;
            if (node.computed && isOne(node.property))
              context.report({ node, messageId: 'invokedPath', data: { what: 'process.argv[1]' } });
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            if (
              callee?.type === 'MemberExpression' &&
              !callee.computed &&
              callee.property.type === 'Identifier' &&
              callee.property.name === 'at' &&
              isProcessArgv(callee.object) &&
              isOne(node.arguments[0])
            )
              context.report({
                node,
                messageId: 'invokedPath',
                data: { what: 'process.argv.at(1)' },
              });
          },
          VariableDeclarator(node) {
            if (node.id.type === 'ArrayPattern' && node.id.elements[1] && isProcessArgv(node.init))
              context.report({
                node,
                messageId: 'invokedPath',
                data: { what: 'a binding of process.argv[1]' },
              });
          },
        };
      },
    },
  },
};

export default plugin;
