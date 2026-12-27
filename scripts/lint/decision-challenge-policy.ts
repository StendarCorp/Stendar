import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { importedName } from './scope-binding.ts';

const settleNames: ReadonlySet<string> = new Set([
  'spendDecisionChallenge',
  'consumeDecisionChallenge',
  'settleProposalDecisionChallenge',
]);

const failNames: ReadonlySet<string> = new Set(['fail', 'die', 'failSync', 'dieSync']);

const challengeReadNames: ReadonlySet<string> = new Set(['challengeId', 'signature']);

const transactionNames: ReadonlySet<string> = new Set(['context', 'transaction']);

function takesTransaction(node: Node): boolean {
  const first = 'params' in node ? node.params[0] : undefined;
  return first?.type === 'Identifier' && transactionNames.has(first.name);
}

const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const messages = {
  unsettled:
    'This {{what}} leaves the decision challenge open: the same function settles the challenge further down, so a caller refused here keeps its challenge until it expires. A human may hold only a few decision challenges at once, so refusals that keep them stall the next decision. Settle the challenge before the first exit of the function, then report the refusal from the settled result. A suppression comment is not the fix.',
  missing:
    'This function reads a decision challenge id and its signature and never settles the challenge: every caller it refuses keeps its challenge until it expires, and a human may hold only a few at once. Call spendDecisionChallenge or consumeDecisionChallenge before the first exit, or let a helper in this module do it, and report the refusal from the settled result. A suppression comment is not the fix.',
  branched:
    'This {{what}} comes after a settle that runs on only some paths, so on the others the caller is refused with its decision challenge still open. Settle the challenge in a statement every path runs, before the first exit, and report the refusal from the settled result. A suppression comment is not the fix.',
  caught:
    'This refuse call runs inside the try of Effect.try, whose catch turns the rollback into a storage failure, so the write re-opens the challenge the caller proved it holds. Call refuse outside Effect.try, from the write callback itself. A suppression comment is not the fix.',
  unrouted:
    "This {{what}} comes after the decision challenge is settled, so it fails the write and the rollback re-opens the challenge the caller already proved it holds. Return the refusal through the write callback's refuse argument, or catch the error in a try whose catch passes the refusal to refuse. A bare rethrow and a built-in Error for a defect may stay. A suppression comment is not the fix.",
};

const builtinErrors: ReadonlySet<string> = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
]);

const effectFailNames: ReadonlySet<string> = new Set(['fail', 'failSync']);

const inPlaceKeys: ReadonlySet<string> = new Set(['try']);

function passedTo(node: Node): boolean {
  const owner = node.parent;
  return (
    (owner?.type === 'CallExpression' || owner?.type === 'NewExpression') &&
    owner.arguments.some((argument) => argument === node)
  );
}

function isCallback(fn: Node): boolean {
  if (passedTo(fn)) return true;
  const property = fn.parent;
  if (property?.type !== 'Property' || property.value !== fn || property.computed) return false;
  if (property.key.type !== 'Identifier' || !inPlaceKeys.has(property.key.name)) return false;
  const object = property.parent;
  return object?.type === 'ObjectExpression' && passedTo(object);
}

const iterationNames: ReadonlySet<string> = new Set([
  'forEach',
  'map',
  'flatMap',
  'filter',
  'find',
  'findIndex',
  'some',
  'every',
  'reduce',
]);

const callingMethods: ReadonlySet<string> = new Set(['decode', ...iterationNames]);

const loopTypes: ReadonlySet<string> = new Set([
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'SwitchCase',
  'CatchClause',
]);

function branches(parent: Node, child: Node): boolean {
  if (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') {
    return parent.test !== child;
  }
  if (parent.type === 'LogicalExpression') return parent.right === child;
  if (loopTypes.has(parent.type)) return true;
  if (parent.type !== 'CallExpression') return false;
  const name = calleeName(parent);
  return name !== undefined && iterationNames.has(name) && parent.callee !== child;
}

interface Reach {
  readonly fn: Node;
  readonly always: boolean;
  readonly viaTry: boolean;
  readonly viaWrite: boolean;
}

function reaching(node: Node): readonly Reach[] {
  const reached: Reach[] = [];
  let always = true;
  let viaTry = false;
  let viaWrite = false;
  let child: Node = node;
  let current: Node | null = node.parent;
  while (current) {
    if (functionTypes.has(current.type)) {
      reached.push({ fn: current, always, viaTry, viaWrite });
      if (!isCallback(current)) break;
      if (current.parent?.type === 'Property') viaTry = true;
      if (current.parent !== null && calleeName(current.parent) === 'write') viaWrite = true;
    } else if (branches(current, child)) {
      always = false;
    }
    child = current;
    current = current.parent;
  }
  return reached;
}

function reachingFunctions(node: Node): readonly Node[] {
  return reaching(node).map((reach) => reach.fn);
}

function thrownClass(node: Node): string | undefined {
  if (node.type !== 'ThrowStatement') return undefined;
  const thrown = node.argument;
  if (thrown.type === 'Identifier') return undefined;
  if (thrown.type === 'NewExpression' && thrown.callee.type === 'Identifier') {
    return builtinErrors.has(thrown.callee.name) ? undefined : thrown.callee.name;
  }
  return 'a computed error';
}

function effectMethod(node: Node): string | undefined {
  if (node.type !== 'CallExpression') return undefined;
  const callee = node.callee;
  return callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Effect' &&
    callee.property.type === 'Identifier'
    ? callee.property.name
    : undefined;
}

function effectFailure(node: Node): boolean {
  const method = effectMethod(node);
  return method !== undefined && effectFailNames.has(method);
}

function enclosingFunction(node: Node): Node | undefined {
  let current = node.parent;
  while (current) {
    if (functionTypes.has(current.type)) return current;
    current = current.parent;
  }
  return undefined;
}

function calleeName(node: Node): string | undefined {
  const callee = node.type === 'CallExpression' ? node.callee : undefined;
  if (callee === undefined) return undefined;
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
  return callee.property.type === 'Identifier' ? callee.property.name : undefined;
}

function memberName(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name;
  if (node.type !== 'MemberExpression' || node.computed) return undefined;
  return node.property.type === 'Identifier' ? node.property.name : undefined;
}

function raisedFailure(node: Node): boolean {
  const call =
    node.type === 'YieldExpression' && node.delegate && node.argument !== null
      ? node.argument
      : node.type === 'AwaitExpression'
        ? node.argument
        : undefined;
  if (call?.type !== 'CallExpression') return false;
  const name = calleeName(call);
  return name !== undefined && failNames.has(name);
}

function neverReturning(node: Node): boolean {
  const annotation = 'returnType' in node ? node.returnType : undefined;
  return annotation?.typeAnnotation?.type === 'TSNeverKeyword';
}

function neverReturningType(node: Node): boolean {
  if (node.type !== 'Identifier') return false;
  const declared = node.typeAnnotation?.typeAnnotation;
  if (declared?.type !== 'TSFunctionType') return false;
  return declared.returnType?.typeAnnotation.type === 'TSNeverKeyword';
}

function runsArguments(node: Node, sourceCode: SourceCode): boolean {
  if (node.type !== 'CallExpression') return false;
  const name = calleeName(node);
  if (name === undefined || !callingMethods.has(name)) return false;
  return name === 'decode' || !importedName(node.callee, sourceCode);
}

function runsInPlace(fn: Node, sourceCode: SourceCode): boolean {
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  if (fn.async || fn.generator) return false;
  return passedTo(fn) && fn.parent !== null && runsArguments(fn.parent, sourceCode);
}

function runningFunctions(node: Node, sourceCode: SourceCode): readonly Node[] {
  const fn = enclosingFunction(node);
  if (fn === undefined) return [];
  return runsInPlace(fn, sourceCode) ? [fn, ...runningFunctions(fn, sourceCode)] : [fn];
}

function functionName(node: Node): string | undefined {
  if (node.type === 'FunctionDeclaration' && node.id !== null) return node.id.name;
  const owner = node.parent;
  if (owner?.type === 'VariableDeclarator' && owner.id.type === 'Identifier') return owner.id.name;
  return undefined;
}

const plugin: Plugin = {
  meta: { name: 'decision-challenge-policy' },
  rules: {
    'settle-before-refusing': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const settles = new Set(settleNames);
        const never = new Set<string>();
        const calls: {
          readonly node: Node;
          readonly owner: Node;
          readonly name: string;
          readonly bare: boolean;
        }[] = [];
        const handed: { readonly node: Node; readonly name: string }[] = [];
        const owners = new Map<Node, string | undefined>();
        const reads = new Map<Node, Set<string>>();
        const inside = new Map<Node, Set<string>>();
        const exits: { readonly node: Node; readonly owner: Node; readonly what: string }[] = [];
        const raised: { readonly node: Node; readonly owner: Node; readonly what: string }[] = [];
        const tries: Node[] = [];
        const firstEffects = new Map<Node, number>();
        const noteEffect = (node: Node) => {
          const owner = enclosingFunction(node);
          if (owner === undefined) return;
          const first = firstEffects.get(owner);
          if (first === undefined || node.start < first) firstEffects.set(owner, node.start);
        };
        const noteExit = (node: Node, what: string) => {
          const running = runningFunctions(node, context.sourceCode);
          const leaving = node.type === 'ReturnStatement' ? running.slice(0, 1) : running;
          for (const owner of leaving) exits.push({ node, owner, what });
        };
        const refuses = (owner: Node): boolean =>
          exits.some((exit) => exit.owner === owner && exit.what !== 'silent return');
        const noteOwner = (node: Node) => {
          const name = functionName(node);
          owners.set(node, name);
          if (name !== undefined && neverReturning(node)) never.add(name);
        };
        const noteRead = (node: Node, name: string) => {
          let current: Node | null = node.parent;
          while (current) {
            if (functionTypes.has(current.type)) {
              const seen = reads.get(current);
              if (seen === undefined) reads.set(current, new Set([name]));
              else seen.add(name);
            }
            current = current.parent;
          }
        };
        const within = (outer: Node | null | undefined, node: Node): boolean =>
          outer !== null &&
          outer !== undefined &&
          node.start >= outer.start &&
          node.end <= outer.end;
        return {
          FunctionDeclaration: noteOwner,
          FunctionExpression: noteOwner,
          ArrowFunctionExpression: noteOwner,
          VariableDeclarator(node) {
            if (node.id.type === 'Identifier' && neverReturningType(node.id)) {
              never.add(node.id.name);
            }
            if (node.init === null) return;
            if (node.id.type === 'Identifier') {
              const source = memberName(node.init);
              if (source !== undefined && settles.has(source)) settles.add(node.id.name);
              return;
            }
            if (node.id.type !== 'ObjectPattern') return;
            for (const property of node.id.properties) {
              if (property.type !== 'Property' || property.computed) continue;
              if (property.key.type !== 'Identifier' || property.value.type !== 'Identifier') {
                continue;
              }
              if (settles.has(property.key.name)) settles.add(property.value.name);
            }
          },
          CallExpression(node) {
            const name = calleeName(node);
            const owner = enclosingFunction(node);
            if (runsArguments(node, context.sourceCode)) {
              for (const argument of node.arguments) {
                if (argument.type === 'Identifier')
                  handed.push({ node: argument, name: argument.name });
              }
            }
            if (owner !== undefined && effectFailure(node)) {
              raised.push({ node, owner, what: 'failed effect' });
            }
            if (name === undefined || owner === undefined) return;
            calls.push({ node, owner, name, bare: node.callee.type === 'Identifier' });
            let current: Node | null = owner;
            while (current) {
              if (functionTypes.has(current.type)) {
                const seen = inside.get(current);
                if (seen === undefined) inside.set(current, new Set([name]));
                else seen.add(name);
              }
              current = current.parent;
            }
          },
          Identifier(node) {
            if (challengeReadNames.has(node.name)) noteRead(node, node.name);
          },
          ReturnStatement(node) {
            noteExit(node, node.argument === null ? 'silent return' : 'refusal');
          },
          ThrowStatement(node) {
            const thrown = thrownClass(node);
            if (thrown !== undefined) noteExit(node, 'raised refusal');
            const owner = enclosingFunction(node);
            if (owner !== undefined && thrown !== undefined) {
              raised.push({ node, owner, what: `throw of ${thrown}` });
            }
          },
          TryStatement(node) {
            if (node.handler !== null) tries.push(node);
          },
          YieldExpression(node) {
            if (node.delegate) noteEffect(node);
            if (raisedFailure(node)) noteExit(node, 'failed effect');
          },
          AwaitExpression(node) {
            noteEffect(node);
            if (raisedFailure(node)) noteExit(node, 'failed effect');
          },
          'Program:exit'() {
            const settlePoints = new Map<Node, number>();
            const dominating = new Map<Node, number>();
            const branched = new Map<Node, number>();
            const ownSettles = new Set<Node>();
            const earliest = (points: Map<Node, number>, fn: Node, at: number): void => {
              const first = points.get(fn);
              if (first === undefined || at < first) points.set(fn, at);
            };
            const exitOf = (node: Node, fn: Node): boolean => {
              let current: Node | null = node.parent;
              while (current && current !== fn) {
                if (current.type === 'ReturnStatement' || current.type === 'ThrowStatement') {
                  return true;
                }
                current = current.parent;
              }
              return false;
            };
            const findSettles = (): void => {
              settlePoints.clear();
              dominating.clear();
              branched.clear();
              ownSettles.clear();
              for (const call of calls) {
                if (!settles.has(call.name)) continue;
                for (const reached of reaching(call.node)) {
                  if (!reached.viaWrite) ownSettles.add(reached.fn);
                  earliest(settlePoints, reached.fn, call.node.start);
                  if (reached.always) earliest(dominating, reached.fn, call.node.start);
                  else if (!exitOf(call.node, reached.fn)) {
                    earliest(branched, reached.fn, call.node.start);
                  }
                }
              }
            };
            let grown = true;
            while (grown) {
              grown = false;
              findSettles();
              for (const owner of settlePoints.keys()) {
                const name = owners.get(owner);
                if (name === undefined || settles.has(name)) continue;
                settles.add(name);
                grown = true;
              }
            }
            const raisers = new Set<string>();
            for (const entry of raised) {
              if (entry.node.type !== 'ThrowStatement') continue;
              for (const fn of runningFunctions(entry.node, context.sourceCode)) {
                const name = owners.get(fn);
                if (name !== undefined) raisers.add(name);
              }
            }
            const invoked = [...calls.filter((call) => call.bare), ...handed];
            grown = true;
            while (grown) {
              grown = false;
              for (const call of invoked) {
                if (!raisers.has(call.name)) continue;
                for (const fn of runningFunctions(call.node, context.sourceCode)) {
                  const name = owners.get(fn);
                  if (name === undefined || raisers.has(name)) continue;
                  raisers.add(name);
                  grown = true;
                }
              }
            }
            const writes = new Map<Node, number>();
            for (const call of calls) {
              if (call.name === 'write') writes.set(call.owner, (writes.get(call.owner) ?? 0) + 1);
            }
            for (const call of invoked) {
              if (!never.has(call.name)) continue;
              for (const owner of runningFunctions(call.node, context.sourceCode)) {
                exits.push({
                  node: call.node,
                  owner,
                  what: 'refusal raised by a helper that never returns',
                });
              }
            }
            const settling = (exit: Node): boolean =>
              calls.some((call) => settles.has(call.name) && within(exit, call.node));
            const checked = (exit: { readonly node: Node; readonly owner: Node }): boolean => {
              if ((writes.get(exit.owner) ?? 0) > 1) return false;
              if (ownSettles.has(exit.owner)) return true;
              const first = firstEffects.get(exit.owner);
              return first !== undefined && exit.node.start > first;
            };
            for (const exit of exits) {
              if (exit.what === 'silent return') continue;
              const first = dominating.get(exit.owner) ?? settlePoints.get(exit.owner);
              if (first === undefined || exit.node.start >= first) {
                const branch = branched.get(exit.owner);
                const settledFirst = dominating.get(exit.owner);
                if (branch === undefined || exit.node.start <= branch) continue;
                if (settledFirst !== undefined && settledFirst < exit.node.start) continue;
                if (settling(exit.node) || !checked(exit)) continue;
                context.report({
                  node: exit.node,
                  messageId: 'branched',
                  data: { what: exit.what },
                });
                continue;
              }
              if (settling(exit.node) || !checked(exit)) continue;
              context.report({
                node: exit.node,
                messageId: 'unsettled',
                data: { what: exit.what },
              });
            }
            for (const call of calls) {
              if (call.name !== 'refuse') continue;
              if (!reaching(call.node).some((reach) => reach.viaTry)) continue;
              context.report({ node: call.node, messageId: 'caught' });
            }
            const refusedInCatch = (node: Node, settled: Node): boolean =>
              tries.some(
                (attempt) =>
                  attempt.type === 'TryStatement' &&
                  within(settled, attempt) &&
                  within(attempt.block, node) &&
                  calls.some(
                    (call) => call.name === 'refuse' && within(attempt.handler, call.node),
                  ),
              );
            const afterSettle = (node: Node): Node | undefined => {
              for (const reached of reachingFunctions(node)) {
                const first = settlePoints.get(reached);
                if (first !== undefined && node.start > first) return reached;
              }
              return undefined;
            };
            const unrouted = [
              ...raised,
              ...invoked
                .filter((call) => raisers.has(call.name))
                .map((call) => ({
                  node: call.node,
                  what: `call to ${call.name}, which throws a refusal`,
                })),
            ];
            for (const entry of unrouted) {
              const settled = afterSettle(entry.node);
              if (settled === undefined) continue;
              if (refusedInCatch(entry.node, settled)) continue;
              context.report({
                node: entry.node,
                messageId: 'unrouted',
                data: { what: entry.what },
              });
            }
            for (const [owner, names] of reads) {
              if (settlePoints.has(owner)) continue;
              const ownName = owners.get(owner);
              if (ownName !== undefined && settles.has(ownName)) continue;
              if (![...challengeReadNames].every((name) => names.has(name))) continue;
              if (!takesTransaction(owner) || !refuses(owner)) continue;
              const inner = inside.get(owner);
              if (inner !== undefined && [...inner].some((name) => settles.has(name))) continue;
              context.report({ node: owner, messageId: 'missing' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
