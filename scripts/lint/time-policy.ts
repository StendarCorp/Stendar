import { listedOwner, reasonedOwners } from './owner-modules.ts';
import {
  firstOption,
  type JsonObject,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import { binding } from './scope-binding.ts';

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

function typeOnlyExport(node: NodeOf<'ExportNamedDeclaration'>): boolean {
  return (
    node.exportKind === 'type' ||
    (node.specifiers.length > 0 &&
      node.specifiers.every((specifier) => specifier.exportKind === 'type'))
  );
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

const plugin: Plugin = {
  meta: { name: 'time-policy' },
  rules: {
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
          },
          ExportNamedDeclaration(node) {
            if (timerModules.has(node.source?.value) && !typeOnlyExport(node))
              report(node, `an export from ${node.source?.value}`);
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== 'type' && timerModules.has(node.source.value))
              report(node, `an export from ${node.source.value}`);
          },
          ImportExpression(node) {
            if (node.source.type === 'Literal' && timerModules.has(node.source.value))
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
