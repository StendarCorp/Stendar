import { type Node, type Plugin } from './plugin-api.ts';

const cursorName = /cursor/iu;

const messages = {
  uncounted:
    'Found a cursor read inside a loop that counts no pages: {{what}}. Every page of a daemon answer can name another cursor, so a daemon that keeps naming them keeps this loop asking and the command never finishes. Page with walkCursorPages from the curated support module, which stops at its page limit and reports the endless cursors as malformed, or count the pages in the loop itself and report when the count runs out. A suppression comment is not the fix.',
};

function uncountedLoop(node: Node): Node | undefined {
  let current = node.parent;
  while (current) {
    if (current.type === 'WhileStatement' || current.type === 'DoWhileStatement') return current;
    if (current.type === 'ForStatement') return current.test === null ? current : undefined;
    if (current.type === 'ForOfStatement' || current.type === 'ForInStatement') return undefined;
    current = current.parent;
  }
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'pagination-policy' },
  rules: {
    'counted-cursor-pages': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const reported = new Set<Node>();
        const report = (node: Node, what: string) => {
          const loop = uncountedLoop(node);
          if (loop === undefined || reported.has(loop)) return;
          reported.add(loop);
          context.report({ node: loop, messageId: 'uncounted', data: { what } });
        };
        return {
          Identifier(node) {
            if (cursorName.test(node.name)) report(node, node.name);
          },
          Literal(node) {
            if (typeof node.value === 'string' && cursorName.test(node.value))
              report(node, node.value);
          },
        };
      },
    },
  },
};

export default plugin;
