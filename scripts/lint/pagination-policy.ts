import { type Node, type Plugin } from './plugin-api.ts';

const pagingText = /cursor|continuation|pagetoken|nexttoken|nextpage|startingafter/u;

const pagingWords: ReadonlySet<string> = new Set(['after', 'next', 'token', 'offset']);

const normalized = (text: string): string => text.toLowerCase().replaceAll('_', '');

function paging(text: string): boolean {
  const name = normalized(text);
  return pagingText.test(name) || pagingWords.has(name);
}

const loopTypes: ReadonlySet<unknown> = new Set([
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ForOfStatement',
  'ForInStatement',
]);

const boundedLoopTypes: ReadonlySet<unknown> = new Set(['ForOfStatement', 'ForInStatement']);

const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const messages = {
  uncounted:
    'This loop carries {{what}} from one page of an answer to the next request and counts no pages. Every page of an answer from another process can name another cursor, so a process that keeps naming them keeps this loop asking and the command never finishes. Page with walkCursorPages from the curated support module, which stops at its page limit and reports the endless cursors as malformed, or count the pages in the loop itself and report when the count runs out. A loop counts its pages when its test or its update reads a number the loop raises or lowers. A suppression comment is not the fix.',
  recursive:
    'This call passes {{what}} to the function it sits in, and nothing counts the pages: a process that keeps naming cursors keeps this recursion going. Carry a page number into each call and report when the count runs out, or page with walkCursorPages from the curated support module. A suppression comment is not the fix.',
};

function loopClause(child: Node, parent: Node): boolean {
  if (parent.type === 'WhileStatement' || parent.type === 'DoWhileStatement') {
    return parent.test === child;
  }
  if (parent.type !== 'ForStatement') return false;
  return parent.test === child || parent.update === child;
}

function bumpedName(node: Node): string | undefined {
  if (node.type === 'UpdateExpression') {
    return node.argument.type === 'Identifier' ? node.argument.name : undefined;
  }
  if (node.type !== 'AssignmentExpression') return undefined;
  if (node.operator !== '+=' && node.operator !== '-=') return undefined;
  return node.left.type === 'Identifier' ? node.left.name : undefined;
}

function carriedName(node: Node): string | undefined {
  if (node.type !== 'AssignmentExpression' || node.operator !== '=') return undefined;
  if (node.left.type === 'Identifier') {
    return paging(node.left.name) ? node.left.name : undefined;
  }
  if (node.left.type !== 'MemberExpression' || node.left.computed) return undefined;
  if (node.left.property.type !== 'Identifier') return undefined;
  return paging(node.left.property.name) ? node.left.property.name : undefined;
}

function enclosingFunctionName(node: Node): string | undefined {
  let current: Node | null = node.parent;
  while (current) {
    if (functionTypes.has(current.type)) {
      if (current.type === 'FunctionDeclaration' && current.id !== null) return current.id.name;
      const owner = current.parent;
      if (owner?.type === 'VariableDeclarator' && owner.id.type === 'Identifier') {
        return owner.id.name;
      }
      if (owner?.type === 'Property' && owner.key.type === 'Identifier') return owner.key.name;
      return undefined;
    }
    current = current.parent;
  }
  return undefined;
}

function countsPages(node: Node): boolean {
  if (node.type === 'BinaryExpression') {
    return node.operator === '+' || node.operator === '-'
      ? true
      : countsPages(node.left) || countsPages(node.right);
  }
  return false;
}

function pagingArgument(node: Node): string | undefined {
  if (node.type === 'Identifier') return paging(node.name) ? node.name : undefined;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return paging(node.property.name) ? node.property.name : undefined;
  }
  if (node.type === 'LogicalExpression') {
    return pagingArgument(node.left) ?? pagingArgument(node.right);
  }
  if (node.type === 'Literal') {
    return typeof node.value === 'string' && paging(node.value) ? node.value : undefined;
  }
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'pagination-policy' },
  rules: {
    'counted-cursor-pages': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const clauseNames = new Map<Node, Set<string>>();
        const bumped = new Map<Node, Set<string>>();
        const declared = new Map<Node, Set<string>>();
        const carried: { readonly node: Node; readonly what: string }[] = [];
        const add = (map: Map<Node, Set<string>>, loop: Node, name: string) => {
          const names = map.get(loop);
          if (names === undefined) map.set(loop, new Set([name]));
          else names.add(name);
        };
        const noteInsideLoops = (
          map: Map<Node, Set<string>>,
          node: Node,
          name: string,
          loop: Node | undefined,
        ) => {
          let current = loop ?? node.parent;
          while (current) {
            if (loopTypes.has(current.type)) add(map, current, name);
            current = current.parent;
          }
        };
        const noteClauseName = (node: Node, name: string) => {
          let child = node;
          let current = node.parent;
          while (current) {
            if (loopClause(child, current)) add(clauseNames, current, name);
            child = current;
            current = current.parent;
          }
        };
        const counted = (loop: Node): boolean => {
          if (boundedLoopTypes.has(loop.type)) return true;
          const names = clauseNames.get(loop);
          const raised = bumped.get(loop);
          if (names === undefined || raised === undefined) return false;
          return [...names].some((name) => raised.has(name));
        };
        return {
          Identifier(node) {
            noteClauseName(node, node.name);
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'Identifier') return;
            noteInsideLoops(declared, node, node.id.name, undefined);
          },
          UpdateExpression(node) {
            const name = bumpedName(node);
            if (name !== undefined) noteInsideLoops(bumped, node, name, undefined);
          },
          AssignmentExpression(node) {
            const bump = bumpedName(node);
            if (bump !== undefined) noteInsideLoops(bumped, node, bump, undefined);
            const what = carriedName(node);
            if (what !== undefined) carried.push({ node, what });
          },
          'Program:exit'() {
            const reported = new Set<Node>();
            for (const entry of carried) {
              let current = entry.node.parent;
              while (current) {
                if (loopTypes.has(current.type)) {
                  if (declared.get(current)?.has(entry.what) === true) break;
                  if (!counted(current)) {
                    if (!reported.has(current)) {
                      reported.add(current);
                      context.report({
                        node: current,
                        messageId: 'uncounted',
                        data: { what: entry.what },
                      });
                    }
                    break;
                  }
                }
                current = current.parent;
              }
            }
          },
        };
      },
    },
    'counted-cursor-recursion': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        return {
          CallExpression(node) {
            if (node.callee.type !== 'Identifier') return;
            if (enclosingFunctionName(node) !== node.callee.name) return;
            if (node.arguments.some((argument) => countsPages(argument))) return;
            const what = node.arguments.reduce<string | undefined>(
              (found, argument) => found ?? pagingArgument(argument),
              undefined,
            );
            if (what === undefined) return;
            context.report({ node, messageId: 'recursive', data: { what } });
          },
        };
      },
    },
  },
};

export default plugin;
