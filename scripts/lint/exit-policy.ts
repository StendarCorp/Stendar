import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import {
  firstOption,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
  type Variable,
} from './plugin-api.ts';
import {
  binding,
  globalIdentifier,
  memberName as staticMemberName,
  nameOrValue,
  specifierName,
  staticString,
  unwrapped,
} from './scope-binding.ts';

const exitCodeTable = 'integrationExitCodes';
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

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const endingMembers: ReadonlySet<unknown> = new Set(['exit', 'reallyExit', 'abort']);
const endingCallText = /\bprocess\s*\.\s*(?:exit|reallyExit|abort)\s*\(/u;

function processObject(
  node: Node | null | undefined,
  aliases: ReadonlySet<Variable>,
  sourceCode: SourceCode,
): boolean {
  const current = unwrapped(node);
  if (current?.type === 'Identifier') {
    if (globalIdentifier(current, ['process'], sourceCode)) return true;
    const variable = binding(current, sourceCode);
    return variable !== undefined && aliases.has(variable);
  }
  return (
    current?.type === 'MemberExpression' &&
    staticMemberName(current, sourceCode) === 'process' &&
    globalIdentifier(current.object, ['globalThis', 'global'], sourceCode)
  );
}

function endingKey(property: Node, sourceCode: SourceCode): boolean {
  if (property.type !== 'Property') return false;
  const key = property.computed
    ? staticString(property.key, sourceCode)
    : nameOrValue(property.key);
  return endingMembers.has(key);
}

const plugin: Plugin = {
  meta: { name: 'exit-policy' },
  rules: {
    'natural-exit': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: {
          exit: 'process.exit, process.reallyExit or process.abort in test code, or in a program that test code writes, ends the process even while a handle still keeps it alive, so a hang that the test should catch cannot show. Throw for a usage error, or set process.exitCode and let the process end by itself. A stand-in that must stop at once, such as one that imitates a crash, goes in the exit-policy owners in .oxlintrc.json with its reason. A suppression comment is not the fix.',
        },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const aliases = new Set<Variable>();
        const report = (node: Node) => context.report({ node, messageId: 'exit' });
        const destructured = (pattern: Node, from: Node | null | undefined) => {
          if (pattern.type !== 'ObjectPattern' || !processObject(from, aliases, sourceCode)) return;
          if (pattern.properties.some((property) => endingKey(property, sourceCode)))
            report(pattern);
        };
        const embedded = (node: Node, text: string | null | undefined) => {
          if (typeof text === 'string' && endingCallText.test(text)) report(node);
        };
        return {
          ImportDeclaration(node) {
            if (!processModules.has(node.source.value) || node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier') {
                const named = specifierName(specifier.imported);
                if (endingMembers.has(named)) report(specifier);
                if (named !== 'default') continue;
              }
              for (const variable of sourceCode.getDeclaredVariables(specifier))
                aliases.add(variable);
            }
          },
          VariableDeclarator(node) {
            destructured(node.id, node.init);
            if (node.id.type === 'Identifier' && processObject(node.init, aliases, sourceCode))
              for (const variable of sourceCode.getDeclaredVariables(node)) aliases.add(variable);
          },
          AssignmentExpression(node) {
            destructured(node.left, node.right);
          },
          MemberExpression(node) {
            if (
              endingMembers.has(staticMemberName(node, sourceCode)) &&
              processObject(node.object, aliases, sourceCode)
            )
              report(node);
          },
          Literal(node) {
            if (typeof node.value === 'string') embedded(node, node.value);
          },
          TemplateElement(node) {
            embedded(node, node.value.cooked);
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
    'shared-exit-codes': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          shared:
            'This module keeps its own number for an exit code. Take it from integrationExitCodes in interfaces/cli/src/integration/execute.ts, so each exit code has one writer.',
        },
      },
      create(context) {
        const numeric = (node: Node | null | undefined): boolean => {
          const value = unwrapped(node);
          return value?.type === 'Literal' && typeof value.value === 'number';
        };
        const exitCodeName = (node: Node): boolean =>
          node.type === 'Identifier' && /exitcodes?$/iu.test(node.name);
        return {
          VariableDeclarator(node) {
            const init = unwrapped(node.init);
            if (!exitCodeName(node.id)) return;
            if (numeric(init)) context.report({ node, messageId: 'shared' });
            if (
              init?.type === 'ObjectExpression' &&
              !(node.id.type === 'Identifier' && node.id.name === exitCodeTable)
            ) {
              for (const property of init.properties) {
                if (property.type === 'Property' && numeric(property.value))
                  context.report({ node: property, messageId: 'shared' });
              }
            }
          },
          Property(node) {
            if (exitCodeName(node.key) && numeric(node.value))
              context.report({ node, messageId: 'shared' });
          },
        };
      },
    },
  },
};

export default plugin;
