import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { staticString, unwrapped } from './scope-binding.ts';

const processRunner = /^(?:spawn|exec|fork|run)/iu;

function versionRead(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const list = unwrapped(node);
  return (
    list?.type === 'ArrayExpression' &&
    list.elements.length === 1 &&
    staticString(list.elements[0], sourceCode) === '--version'
  );
}

function calleeName(node: Node): string | undefined {
  const callee = unwrapped(node);
  if (callee?.type === 'Identifier') return callee.name;
  if (callee?.type === 'MemberExpression' && !callee.computed && 'name' in callee.property)
    return callee.property.name;
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'pnpm-policy' },
  rules: {
    'pinned-pnpm': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          pinned:
            "Run pnpm through corepack: pass 'corepack' as the command and put 'pnpm' first in its arguments, or start a command string with 'corepack pnpm'. A bare 'pnpm' runs the first pnpm on PATH, which under a corepack parent can be a different version than the packageManager pin in package.json.",
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          CallExpression(node) {
            const [command, args] = node.arguments;
            if (!processRunner.test(calleeName(node.callee) ?? '')) return;
            if (versionRead(args, sourceCode)) return;
            const text = command ? staticString(command, sourceCode) : undefined;
            if (command && (text === 'pnpm' || text?.startsWith('pnpm ')))
              context.report({ node: command, messageId: 'pinned' });
          },
        };
      },
    },
  },
};

export default plugin;
