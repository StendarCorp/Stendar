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

const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const effectLoopNames: ReadonlySet<string> = new Set(['iterate', 'loop']);

const messages = {
  uncounted:
    'This loop carries {{what}} from one page of an answer to the next request and counts no pages. Every page of an answer from another process can name another cursor, so a process that keeps naming them keeps this loop asking and the command never finishes. A loop counts its pages when its test compares a number the loop raises or lowers against a bound it can reach, as in for (let page = 0; page < limit; page += 1). A command in interfaces/cli pages with findInCursorPages or collectCursorPages from interfaces/cli/src/integration/curated-support.ts, which count the pages for it, or counts the pages in its own loop against a limit it names; a provider in sdk, an agent interface in ai and the verifier in tooling/verify-stendar count the pages in the loop against a limit the module names and fail with its own error when the count runs out. A suppression comment is not the fix.',
  recursive:
    'This call passes {{what}} to the function it sits in, and nothing counts the pages: a process that keeps naming cursors keeps this recursion going. Carry a page number into each call and report when the count runs out. A command in interfaces/cli pages with findInCursorPages or collectCursorPages from interfaces/cli/src/integration/curated-support.ts, which count the pages for it, or counts the pages in its own loop against a limit it names; a provider in sdk, an agent interface in ai and the verifier in tooling/verify-stendar count the pages in the loop against a limit the module names and fail with its own error when the count runs out. A suppression comment is not the fix.',
  stepped:
    'This loop calls {{what}}, which carries a cursor from one page of an answer to the next request, and counts no pages. A process that keeps naming cursors keeps this loop asking and the command never finishes. A command in interfaces/cli pages with findInCursorPages or collectCursorPages from interfaces/cli/src/integration/curated-support.ts, which count the pages for it, or counts the pages in its own loop against a limit it names; a provider in sdk, an agent interface in ai and the verifier in tooling/verify-stendar count the pages in the loop against a limit the module names and fail with its own error when the count runs out. A suppression comment is not the fix.',
};
type Direction = 'up' | 'down';

function loopClause(child: Node, parent: Node): boolean {
  if (parent.type === 'WhileStatement' || parent.type === 'DoWhileStatement') {
    return parent.test === child;
  }
  if (parent.type !== 'ForStatement') return false;
  return parent.test === child || parent.update === child;
}

function bumped(node: Node): { readonly name: string; readonly direction: Direction } | undefined {
  if (node.type === 'UpdateExpression') {
    if (node.argument.type !== 'Identifier') return undefined;
    return { name: node.argument.name, direction: node.operator === '++' ? 'up' : 'down' };
  }
  if (node.type !== 'AssignmentExpression') return undefined;
  if (node.operator !== '+=' && node.operator !== '-=') return undefined;
  if (node.left.type !== 'Identifier') return undefined;
  return { name: node.left.name, direction: node.operator === '+=' ? 'up' : 'down' };
}

function pagingSource(node: Node): string | undefined {
  if (node.type === 'Identifier') {
    return pagingText.test(normalized(node.name)) ? node.name : undefined;
  }
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return paging(node.property.name) ? node.property.name : undefined;
  }
  if (node.type === 'LogicalExpression' || node.type === 'AssignmentExpression') {
    return pagingSource(node.left) ?? pagingSource(node.right);
  }
  if (node.type === 'ConditionalExpression') {
    return pagingSource(node.consequent) ?? pagingSource(node.alternate);
  }
  if (node.type === 'AwaitExpression') return pagingSource(node.argument);
  if (node.type === 'TSNonNullExpression') return pagingSource(node.expression);
  if (node.type === 'CallExpression') {
    return node.arguments.reduce<string | undefined>(
      (found, argument) => found ?? pagingSource(argument),
      undefined,
    );
  }
  if (node.type === 'ObjectExpression') {
    return node.properties.reduce<string | undefined>((found, property) => {
      if (found !== undefined) return found;
      if (property.type !== 'Property') return undefined;
      if (!property.computed && property.key.type === 'Identifier' && paging(property.key.name)) {
        return property.key.name;
      }
      return pagingSource(property.value);
    }, undefined);
  }
  if (node.type === 'ArrayExpression') {
    return node.elements.reduce<string | undefined>(
      (found, element) => found ?? (element === null ? undefined : pagingSource(element)),
      undefined,
    );
  }
  if (node.type === 'Literal') {
    return typeof node.value === 'string' && paging(node.value) ? node.value : undefined;
  }
  return undefined;
}

function assignedVariable(node: Node): string | undefined {
  if (node.type !== 'AssignmentExpression' || node.operator !== '=') return undefined;
  if (node.left.type === 'Identifier') return node.left.name;
  if (node.left.type !== 'MemberExpression' || node.left.computed) return undefined;
  return node.left.property.type === 'Identifier' ? node.left.property.name : undefined;
}

function carriedName(node: Node): string | undefined {
  if (node.type !== 'AssignmentExpression' || node.operator !== '=') return undefined;
  const target = assignedVariable(node);
  if (target !== undefined && paging(target)) return target;
  return pagingSource(node.right);
}

function enclosingFunction(node: Node): Node | undefined {
  let current = node.parent;
  while (current) {
    if (functionTypes.has(current.type)) return current;
    current = current.parent;
  }
  return undefined;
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
  if (node.type === 'ObjectExpression') {
    return node.properties.some(
      (property) => property.type === 'Property' && countsPages(property.value),
    );
  }
  if (node.type === 'ArrayExpression') {
    return node.elements.some((element) => element !== null && countsPages(element));
  }
  if (node.type === 'UpdateExpression') return true;
  return false;
}

function calledName(node: Node): string | undefined {
  const callee = node.type === 'CallExpression' ? node.callee : undefined;
  if (callee === undefined) return undefined;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
  return callee.property.type === 'Identifier' ? callee.property.name : undefined;
}

function effectLoop(node: Node): boolean {
  const callee = node.type === 'CallExpression' ? node.callee : undefined;
  if (callee?.type !== 'MemberExpression' || callee.computed) return false;
  if (callee.object.type !== 'Identifier' || callee.object.name !== 'Effect') return false;
  return callee.property.type === 'Identifier' && effectLoopNames.has(callee.property.name);
}

const plugin: Plugin = {
  meta: { name: 'pagination-policy' },
  rules: {
    'counted-cursor-pages': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const clauseNames = new Map<Node, Set<string>>();
        const raised = new Map<Node, Map<string, Set<Direction>>>();
        const declared = new Map<Node, Set<string>>();
        const called = new Map<Node, Set<string>>();
        const stepOwners = new Map<string, Set<Node>>();
        const carried: { readonly node: Node; readonly what: string }[] = [];
        const addName = (map: Map<Node, Set<string>>, loop: Node, name: string) => {
          const names = map.get(loop);
          if (names === undefined) map.set(loop, new Set([name]));
          else names.add(name);
        };
        const noteInsideLoops = (node: Node, visit: (loop: Node) => void) => {
          let current = node.parent;
          while (current) {
            if (loopTypes.has(current.type)) visit(current);
            current = current.parent;
          }
        };
        const noteClauseName = (node: Node, name: string) => {
          let child = node;
          let current = node.parent;
          while (current) {
            if (loopClause(child, current)) addName(clauseNames, current, name);
            child = current;
            current = current.parent;
          }
        };
        const bounded = (test: Node, counters: Map<string, Set<Direction>>): boolean => {
          if (test.type === 'LogicalExpression') {
            return bounded(test.left, counters) || bounded(test.right, counters);
          }
          if (test.type === 'ConditionalExpression') {
            return bounded(test.consequent, counters) || bounded(test.alternate, counters);
          }
          if (test.type !== 'BinaryExpression') return false;
          const sides = [
            { name: test.left, towards: new Set(['<', '<=']), away: new Set(['>', '>=']) },
            { name: test.right, towards: new Set(['>', '>=']), away: new Set(['<', '<=']) },
          ];
          return sides.some((side) => {
            if (side.name.type !== 'Identifier') return false;
            const directions = counters.get(side.name.name);
            if (directions === undefined) return false;
            if (test.operator === '!==' || test.operator === '!=') return true;
            if (directions.has('up') && side.towards.has(test.operator)) return true;
            return directions.has('down') && side.away.has(test.operator);
          });
        };
        const loopTest = (loop: Node): Node | undefined => {
          if (loop.type === 'WhileStatement' || loop.type === 'DoWhileStatement') return loop.test;
          if (loop.type !== 'ForStatement') return undefined;
          return loop.test ?? undefined;
        };
        const counted = (loop: Node): boolean => {
          if (loop.type === 'ForOfStatement' || loop.type === 'ForInStatement') {
            if (loop.type === 'ForOfStatement' && loop.await) return false;
            return pagingSource(loop.right) === undefined;
          }
          const test = loopTest(loop);
          const counters = raised.get(loop);
          if (test === undefined || counters === undefined) return false;
          if (!bounded(test, counters)) return false;
          const names = clauseNames.get(loop);
          return names !== undefined && [...counters.keys()].some((name) => names.has(name));
        };
        const report = (loop: Node, what: string, messageId: 'uncounted' | 'stepped') => {
          context.report({ node: loop, messageId, data: { what } });
        };
        return {
          Identifier(node) {
            noteClauseName(node, node.name);
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'Identifier') return;
            const name = node.id.name;
            noteInsideLoops(node, (loop) => addName(declared, loop, name));
          },
          UpdateExpression(node) {
            const bump = bumped(node);
            if (bump === undefined) return;
            noteInsideLoops(node, (loop) => {
              const counters = raised.get(loop) ?? new Map<string, Set<Direction>>();
              raised.set(loop, counters);
              const directions = counters.get(bump.name) ?? new Set<Direction>();
              directions.add(bump.direction);
              counters.set(bump.name, directions);
            });
          },
          CallExpression(node) {
            const name = calledName(node);
            if (name === undefined) return;
            noteInsideLoops(node, (loop) => addName(called, loop, name));
          },
          AssignmentExpression(node) {
            const bump = bumped(node);
            if (bump !== undefined) {
              noteInsideLoops(node, (loop) => {
                const counters = raised.get(loop) ?? new Map<string, Set<Direction>>();
                raised.set(loop, counters);
                const directions = counters.get(bump.name) ?? new Set<Direction>();
                directions.add(bump.direction);
                counters.set(bump.name, directions);
              });
            }
            const what = carriedName(node);
            if (what !== undefined) carried.push({ node, what });
          },
          'Program:exit'() {
            const reported = new Set<Node>();
            for (const entry of carried) {
              const target = assignedVariable(entry.node);
              let current = entry.node.parent;
              let crossed: string | undefined;
              while (current) {
                if (functionTypes.has(current.type) && crossed === undefined) {
                  crossed = enclosingFunctionName(entry.node);
                  const declaring = enclosingFunction(current);
                  if (crossed !== undefined && declaring !== undefined) {
                    const owners = stepOwners.get(crossed) ?? new Set<Node>();
                    owners.add(declaring);
                    stepOwners.set(crossed, owners);
                  }
                }
                if (loopTypes.has(current.type)) {
                  if (target !== undefined && declared.get(current)?.has(target) === true) break;
                  if (!counted(current)) {
                    if (!reported.has(current)) {
                      reported.add(current);
                      report(current, entry.what, 'uncounted');
                    }
                    break;
                  }
                }
                current = current.parent;
              }
            }
            for (const [loop, names] of called) {
              if (reported.has(loop) || counted(loop)) continue;
              const owner = enclosingFunction(loop);
              const step = [...names].find(
                (name) => owner !== undefined && stepOwners.get(name)?.has(owner) === true,
              );
              if (step === undefined) continue;
              reported.add(loop);
              report(loop, step, 'stepped');
            }
          },
        };
      },
    },
    'counted-cursor-recursion': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const pagingReads: {
          readonly start: number;
          readonly end: number;
          readonly name: string;
        }[] = [];
        const counting: number[] = [];
        const loops: Node[] = [];
        return {
          Identifier(node) {
            if (paging(node.name)) {
              pagingReads.push({ start: node.start, end: node.end, name: node.name });
            }
          },
          UpdateExpression(node) {
            counting.push(node.start);
          },
          BinaryExpression(node) {
            if (node.operator === '+' || node.operator === '-') counting.push(node.start);
          },
          CallExpression(node) {
            if (effectLoop(node)) {
              loops.push(node);
              return;
            }
            const name = calledName(node);
            if (name === undefined || enclosingFunctionName(node) !== name) return;
            if (node.arguments.some((argument) => countsPages(argument))) return;
            const what = node.arguments.reduce<string | undefined>(
              (found, argument) => found ?? pagingSource(argument),
              undefined,
            );
            if (what === undefined) return;
            context.report({ node, messageId: 'recursive', data: { what } });
          },
          'Program:exit'() {
            for (const loop of loops) {
              const read = pagingReads.find(
                (entry) => entry.start >= loop.start && entry.end <= loop.end,
              );
              if (read === undefined) continue;
              if (counting.some((start) => start >= loop.start && start <= loop.end)) continue;
              context.report({ node: loop, messageId: 'recursive', data: { what: read.name } });
            }
          },
        };
      },
    },
  },
};

export default plugin;
