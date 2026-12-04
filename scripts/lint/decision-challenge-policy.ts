import { type Node, type Plugin } from './plugin-api.ts';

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
};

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
        const owners = new Map<Node, string | undefined>();
        const reads = new Map<Node, Set<string>>();
        const inside = new Map<Node, Set<string>>();
        const exits: { readonly node: Node; readonly owner: Node; readonly what: string }[] = [];
        const noteExit = (node: Node, what: string) => {
          const owner = enclosingFunction(node);
          if (owner !== undefined) exits.push({ node, owner, what });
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
            noteExit(node, 'raised refusal');
          },
          YieldExpression(node) {
            if (raisedFailure(node)) noteExit(node, 'failed effect');
          },
          AwaitExpression(node) {
            if (raisedFailure(node)) noteExit(node, 'failed effect');
          },
          'Program:exit'() {
            let grown = true;
            while (grown) {
              grown = false;
              for (const call of calls) {
                if (!settles.has(call.name)) continue;
                const name = owners.get(call.owner);
                if (name === undefined || settles.has(name)) continue;
                settles.add(name);
                grown = true;
              }
            }
            const firstSettle = new Map<Node, number>();
            for (const call of calls) {
              if (!settles.has(call.name)) continue;
              const first = firstSettle.get(call.owner);
              if (first === undefined || call.node.start < first) {
                firstSettle.set(call.owner, call.node.start);
              }
            }
            for (const call of calls) {
              if (!call.bare || !never.has(call.name)) continue;
              exits.push({
                node: call.node,
                owner: call.owner,
                what: 'refusal raised by a helper that never returns',
              });
            }
            const settling = (exit: Node): boolean =>
              calls.some(
                (call) =>
                  settles.has(call.name) &&
                  call.node.start >= exit.start &&
                  call.node.end <= exit.end,
              );
            for (const exit of exits) {
              if (exit.what === 'silent return') continue;
              const first = firstSettle.get(exit.owner);
              if (first === undefined || exit.node.start >= first) continue;
              if (settling(exit.node)) continue;
              context.report({
                node: exit.node,
                messageId: 'unsettled',
                data: { what: exit.what },
              });
            }
            for (const [owner, names] of reads) {
              if (firstSettle.has(owner)) continue;
              const ownName = owners.get(owner);
              if (ownName !== undefined && settles.has(ownName)) continue;
              if (![...challengeReadNames].every((name) => names.has(name))) continue;
              if (!takesTransaction(owner) || !refuses(owner)) continue;
              const within = inside.get(owner);
              if (within !== undefined && [...within].some((name) => settles.has(name))) continue;
              context.report({ node: owner, messageId: 'missing' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
