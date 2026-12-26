import type { Node, Plugin } from './plugin-api.ts';

const reserved = 'argv';
const firstArgument = 2;

const messages = {
  reservedName:
    'Found the name {{name}} in {{where}}. Element 1 of process.argv is the invoked path, and a script that compares it with its own module to decide whether it is the entry point does nothing and exits 0 when it is run through a symlink, because Node loads the main module from its real path. In scripts and formal, the name argv may appear only as process.argv.slice(N) called with one argument, a literal N of 2 or more, process.argv[N] with a literal N of 2 or more, or process.argv.length, where process is written as that plain name. Decide the entry point with import.meta.main and give any other value another name. This rule reads names, not values, so it cannot see a property name built at run time, such as process[key], and it takes a plain name process to be the process object of Node. A suppression comment is not the fix.',
};

function argumentIndex(node: Node | undefined): boolean {
  return node?.type === 'Literal' && typeof node.value === 'number' && node.value >= firstArgument;
}

function plainRead(node: Node): boolean {
  const property = node.parent;
  if (
    property?.type !== 'MemberExpression' ||
    property.computed ||
    property.object.type !== 'Identifier' ||
    property.object.name !== 'process'
  )
    return false;
  const use = property.parent;
  if (use?.type !== 'MemberExpression') return false;
  if (use.computed) return argumentIndex(use.property);
  if (use.property.type !== 'Identifier') return false;
  if (use.property.name === 'length') return true;
  const call = use.parent;
  return (
    use.property.name === 'slice' &&
    call?.type === 'CallExpression' &&
    call.callee === use &&
    call.arguments.length === 1 &&
    argumentIndex(call.arguments[0])
  );
}

function reservedText(node: Node): string | undefined {
  if (node.type === 'Identifier')
    return node.name === reserved && !plainRead(node) ? 'an identifier' : undefined;
  if (node.type === 'Literal') return node.value === reserved ? 'a string' : undefined;
  if (node.type === 'TemplateLiteral')
    return node.quasis.some((quasi) => quasi.value.cooked === reserved)
      ? 'a template string'
      : undefined;
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'entry-point-policy' },
  rules: {
    'import-meta-main': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const check = (node: Node): void => {
          const where = reservedText(node);
          if (where !== undefined)
            context.report({ node, messageId: 'reservedName', data: { name: reserved, where } });
        };
        return { Identifier: check, Literal: check, TemplateLiteral: check };
      },
    },
  },
};

export default plugin;
