import { listedOwner, reasonedOwners, reasonedOwnerSchema } from './owner-modules.ts';
import {
  firstOption,
  type JsonObject,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import { binding, hasDescendant, specifierName, unwrapped } from './scope-binding.ts';

const timerFunctions: ReadonlySet<unknown> = new Set(['setTimeout', 'setInterval']);
const timerModules: ReadonlySet<unknown> = new Set([
  'timers',
  'node:timers',
  'timers/promises',
  'node:timers/promises',
]);
const globalObjects: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self']);
const effectTimers: ReadonlySet<unknown> = new Set([
  'sleep',
  'delay',
  'timeout',
  'timeoutFail',
  'timeoutFailCause',
  'timeoutTo',
  'timeoutOption',
  'timeoutOrElse',
]);
const scheduleTimers: ReadonlySet<unknown> = new Set([
  'spaced',
  'fixed',
  'exponential',
  'fibonacci',
  'linear',
  'windowed',
  'duration',
  'during',
  'delayed',
  'addDelay',
]);

const waitModule = /(?:^|\/)verify-stendar\/src\/wait(?:\.[jt]s)?$/u;
const pauses: ReadonlySet<string> = new Set(['delay', 'holdFor']);
const loops: ReadonlySet<Node['type']> = new Set([
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
]);
const functions: ReadonlySet<Node['type']> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const waitMessage =
  'Found a loop that pauses by itself. Such a loop can stop without a last look and miss what arrived during its last pause. Give the look, the pause, and a time or a number of tries to lookUntil in tooling/verify-stendar/src/wait.ts, which always looks once at or after the end. A suppression comment is not the fix.';

const messages = {
  test: 'Found a real timer in a test: {{what}}. A test must not pass or fail because of how long something took. Wait for the event that the code emits (a promise, an exit, an output line, a server event), or install a fake clock (TestClock with Effect, or vi.useFakeTimers) and advance it. A setTimeout or setInterval written in the test file itself needs a test owner entry with its reason, even under vi.useFakeTimers. When only polling can see the state, such as a file or /proc, poll it with vi.waitFor. Let the test runner own the overall timeout. Do not sleep for a set time, and a suppression comment is not the fix.',
  source:
    'Found a timer outside the modules that own time: {{what}}. Take the wait from a module listed in the time-policy owners in .oxlintrc.json, or wait on the event the timer stands for. If this module must own a timer, add it to those owners with its reason in a reviewed change. A suppression comment is not the fix.',
};

const ownerSchema = {
  type: 'object',
  properties: { context: { enum: ['test', 'source'] }, owners: reasonedOwners },
  required: ['context'],
  additionalProperties: false,
} as const;

function memberName(node: NodeOf<'MemberExpression'>): string | undefined {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.property.type === 'Literal' && typeof node.property.value === 'string')
    return node.property.value;
  return undefined;
}

function unbound(node: Node, sourceCode: SourceCode): boolean {
  return node.type === 'Identifier' && (binding(node, sourceCode)?.defs.length ?? 0) === 0;
}

function typeOnlyImport(node: NodeOf<'ImportDeclaration'>): boolean {
  return (
    node.importKind === 'type' ||
    (node.specifiers.length > 0 &&
      node.specifiers.every(
        (specifier) => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type',
      ))
  );
}

function valueReference(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.type === 'MemberExpression') return parent.object === node || parent.computed;
  if (parent.type === 'Property' || parent.type === 'PropertyDefinition')
    return parent.value === node || parent.computed;
  return ![
    'MethodDefinition',
    'TSPropertySignature',
    'TSMethodSignature',
    'TSTypeQuery',
    'TSQualifiedName',
    'ImportSpecifier',
    'ImportDefaultSpecifier',
    'ImportNamespaceSpecifier',
    'ExportSpecifier',
    'LabeledStatement',
    'BreakStatement',
    'ContinueStatement',
  ].includes(parent.type);
}

function importsTestClock(program: NodeOf<'Program'>): boolean {
  return program.body.some(
    (statement) =>
      statement.type === 'ImportDeclaration' &&
      !typeOnlyImport(statement) &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          specifier.imported.type === 'Identifier' &&
          specifier.imported.name === 'TestClock',
      ),
  );
}

function insideLoop(node: Node): boolean {
  let current = node.parent;
  while (current && !functions.has(current.type)) {
    if (loops.has(current.type)) return true;
    current = current.parent;
  }
  return false;
}

const timerCall = (node: Node): boolean => {
  if (node.type !== 'CallExpression') return false;
  const callee = unwrapped(node.callee);
  if (callee?.type === 'Identifier') return timerFunctions.has(callee.name);
  return callee?.type === 'MemberExpression' && timerFunctions.has(memberName(callee));
};

const bareTimer = (node: Node): boolean =>
  timerCall(node) && node.type === 'CallExpression' && node.arguments[0]?.type === 'Identifier';

function pauseCall(node: Node, sourceCode: SourceCode): boolean {
  if (timerCall(node)) return true;
  if (node.type !== 'CallExpression') return false;
  const callee = unwrapped(node.callee);
  if (callee?.type !== 'Identifier') return false;
  const definition = binding(callee, sourceCode)?.defs[0];
  if (definition?.type !== 'ImportBinding')
    return definition !== undefined && hasDescendant(definition.node, bareTimer);
  return (
    (definition.parent?.type === 'ImportDeclaration' &&
      timerModules.has(definition.parent.source.value)) ||
    (definition.node.type === 'ImportSpecifier' &&
      pauses.has(specifierName(definition.node.imported)))
  );
}

function takesPause(node: NodeOf<'ImportDeclaration'>): boolean {
  return (
    typeof node.source.value === 'string' &&
    waitModule.test(node.source.value) &&
    node.specifiers.some(
      (specifier) =>
        specifier.type !== 'ImportSpecifier' || pauses.has(specifierName(specifier.imported)),
    )
  );
}

const plugin: Plugin = {
  meta: { name: 'time-policy' },
  rules: {
    'shared-wait': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages: { wait: waitMessage } },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return {
          AwaitExpression(node) {
            if (
              insideLoop(node) &&
              hasDescendant(node.argument, (part) => pauseCall(part, context.sourceCode))
            )
              context.report({ node, messageId: 'wait' });
          },
        };
      },
    },
    'owned-timers': {
      meta: { type: 'problem', schema: [ownerSchema], messages },
      create(context) {
        const options: JsonObject = firstOption(context) ?? { context: 'source' };
        if (listedOwner(options.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const testClock = options.context === 'test' && importsTestClock(sourceCode.ast);
        const messageId = typeof options.context === 'string' ? options.context : undefined;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId, data: { what } });
        const effectNamespace = (node: Node) =>
          node.type === 'Identifier' && node.name === 'Effect' && !testClock;
        const scheduleNamespace = (node: Node) =>
          node.type === 'Identifier' && node.name === 'Schedule' && !testClock;
        return {
          ImportDeclaration(node) {
            if (timerModules.has(node.source.value) && !typeOnlyImport(node))
              report(node, `an import from ${node.source.value}`);
            if (takesPause(node)) report(node, `an import of a pause from ${node.source.value}`);
          },
          ImportExpression(node) {
            if (
              node.source.type === 'Literal' &&
              (timerModules.has(node.source.value) || waitModule.test(String(node.source.value)))
            )
              report(node, `an import from ${node.source.value}`);
          },
          CallExpression(node) {
            const callee = node.callee;
            if (
              callee.type === 'Identifier' &&
              callee.name === 'require' &&
              node.arguments[0]?.type === 'Literal' &&
              timerModules.has(node.arguments[0].value)
            )
              report(node, `a require of ${node.arguments[0].value}`);
          },
          Identifier(node) {
            if (timerFunctions.has(node.name) && valueReference(node) && unbound(node, sourceCode))
              report(node, node.name);
          },
          MemberExpression(node) {
            const name = memberName(node);
            if (
              timerFunctions.has(name) &&
              node.object.type === 'Identifier' &&
              globalObjects.has(node.object.name) &&
              unbound(node.object, sourceCode)
            )
              report(node, `${node.object.name}.${name}`);
            else if (
              name === 'wait' &&
              node.object.type === 'Identifier' &&
              node.object.name === 'Atomics' &&
              unbound(node.object, sourceCode)
            )
              report(node, 'Atomics.wait');
            else if (effectNamespace(node.object) && effectTimers.has(name))
              report(node, `Effect.${name}`);
            else if (scheduleNamespace(node.object) && scheduleTimers.has(name))
              report(node, `Schedule.${name}`);
          },
        };
      },
    },
  },
};

export default plugin;
