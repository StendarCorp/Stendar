import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type NodeOf, type Plugin, type SourceCode } from './plugin-api.ts';
import { binding, unwrapped } from './scope-binding.ts';

const exitTests: ReadonlySet<unknown> = new Set(['isSuccess', 'isFailure']);
const runCalls: ReadonlySet<unknown> = new Set(['runPromise', 'runSync', 'runFork']);

type Use = 'test' | 'cause' | 'value' | 'handed-on';

function memberName(node: Node | null | undefined, objectName: string): string | undefined {
  const current = unwrapped(node);
  return current?.type === 'MemberExpression' &&
    !current.computed &&
    current.object.type === 'Identifier' &&
    current.object.name === objectName &&
    current.property.type === 'Identifier'
    ? current.property.name
    : undefined;
}

function propertyName(node: NodeOf<'MemberExpression'>): unknown {
  return 'name' in node.property ? node.property.name : undefined;
}

function isRunCall(node: Node | null | undefined): boolean {
  return node?.type === 'CallExpression' && runCalls.has(memberName(node.callee, 'Effect'));
}

function exitResult(node: Node): Node | undefined {
  const parent = node.parent;
  if (parent?.type === 'CallExpression' && parent.callee === node) return parent;
  if (
    parent?.type === 'CallExpression' &&
    parent.arguments.at(-1) === node &&
    parent.callee.type === 'MemberExpression' &&
    !parent.callee.computed &&
    propertyName(parent.callee) === 'pipe'
  )
    return parent;
  return undefined;
}

function wrapsResult(parent: Node | null | undefined, current: Node): boolean {
  if (!parent) return false;
  if (
    parent.type === 'YieldExpression' ||
    parent.type === 'AwaitExpression' ||
    parent.type === 'ParenthesizedExpression'
  )
    return true;
  return parent.type === 'CallExpression' && isRunCall(parent) && parent.arguments[0] === current;
}

function boundDeclarator(result: Node): NodeOf<'VariableDeclarator'> | undefined {
  let current: Node = result;
  let parent: Node | null | undefined = current.parent;
  while (parent && wrapsResult(parent, current)) {
    current = parent;
    parent = current.parent;
  }
  if (parent?.type !== 'VariableDeclarator' || parent.init !== current) return undefined;
  const bound: NodeOf<'VariableDeclarator'> = parent;
  return bound.id.type === 'Identifier' ? bound : undefined;
}

function referenceUse(identifier: Node): Use {
  const parent = identifier.parent;
  if (
    parent?.type === 'CallExpression' &&
    parent.arguments.some((argument) => argument === identifier) &&
    exitTests.has(memberName(parent.callee, 'Exit'))
  )
    return 'test';
  if (parent?.type === 'MemberExpression' && parent.object === identifier && !parent.computed) {
    const name = propertyName(parent);
    if (name === 'cause') return 'cause';
    if (name === 'value') return 'value';
    if (name === '_tag') return 'test';
  }
  return 'handed-on';
}

function globalProcess(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type === 'Identifier')
    return current.name === 'process' && (binding(current, sourceCode)?.defs.length ?? 0) === 0;
  return (
    current?.type === 'MemberExpression' &&
    !current.computed &&
    current.object.type === 'Identifier' &&
    current.object.name === 'globalThis' &&
    (binding(current.object, sourceCode)?.defs.length ?? 0) === 0 &&
    current.property.type === 'Identifier' &&
    current.property.name === 'process'
  );
}

function namedExit(node: NodeOf<'MemberExpression'>): boolean {
  if (!node.computed) return node.property.type === 'Identifier' && node.property.name === 'exit';
  return node.property.type === 'Literal' && node.property.value === 'exit';
}

function exitKey(node: Node): boolean {
  return (
    node.type === 'Property' &&
    ((!node.computed && node.key.type === 'Identifier' && node.key.name === 'exit') ||
      (node.key.type === 'Literal' && node.key.value === 'exit'))
  );
}

const plugin: Plugin = {
  meta: { name: 'exit-policy' },
  rules: {
    'natural-exit': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: {
          exit: 'process.exit in test code ends the process even while a handle still keeps it alive, so a hang that the test should catch cannot show. Throw for a usage error, or set process.exitCode and let the process end by itself. A stand-in that must stop at once, such as one that imitates a crash, goes in the exit-policy owners in .oxlintrc.json with its reason. A suppression comment is not the fix.',
        },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            if (namedExit(node) && globalProcess(node.object, sourceCode))
              context.report({ node, messageId: 'exit' });
          },
          VariableDeclarator(node) {
            if (
              node.id.type === 'ObjectPattern' &&
              globalProcess(node.init, sourceCode) &&
              node.id.properties.some(exitKey)
            )
              context.report({ node, messageId: 'exit' });
          },
        };
      },
    },
    'inspect-cause': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          cause:
            'This Effect.exit result is tested only with Exit.isSuccess or Exit.isFailure, so a defect or an interruption reads as an ordinary failure. Catch the typed errors with Effect.catchTag or Effect.catchTags and let defects propagate, or read the exit cause before treating the failure as expected.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          MemberExpression(node) {
            if (memberName(node, 'Effect') !== 'exit') return;
            const result = exitResult(node);
            if (result === undefined) return;
            const declarator = boundDeclarator(result);
            if (declarator === undefined) return;
            const [variable] = sourceCode.getDeclaredVariables(declarator);
            if (variable === undefined) return;
            const uses = variable.references
              .filter((reference) => reference.identifier !== declarator.id)
              .map((reference) => referenceUse(reference.identifier));
            if (uses.includes('test') && uses.every((use) => use === 'test' || use === 'value'))
              context.report({ node, messageId: 'cause' });
          },
        };
      },
    },
  },
};

export default plugin;
