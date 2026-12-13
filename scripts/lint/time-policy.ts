import { liveClockFindings, type Span } from './live-clock-expiry.ts';
import { listedOwner, reasonedOwners, repositoryPath } from './owner-modules.ts';
import {
  firstOption,
  isJsonObject,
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

const liveClockMessage =
  'Found a fixed calendar date in {{key}} in a test that reaches a running daemon. The daemon reads the real clock, so this expiry passes until that date and fails every run after it. Leave the expiry out so the daemon applies its default lifetime, or compute it from Date.now() plus a duration. A test that needs a fixed date runs on a controlled clock in a file that reaches no running daemon. The fixedDates list of this rule does not cover a file that reaches one.';

const importedExpiryMessage =
  'Found a fixed calendar date in {{key}} in {{file}}, which this test uses through this import while it reaches a running daemon. The daemon reads the real clock, so that expiry passes until the date and fails every run after it. Leave the expiry out of {{file}} so the daemon applies its default lifetime, or compute it from Date.now() plus a duration. A file that holds a fixed date on purpose and reaches no running daemon goes in the fixedDates list of this rule in .oxlintrc.json, with its reason.';

const liveClockEntries = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      exports: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      reason: { type: 'string', minLength: 1 },
    },
    required: ['path', 'reason'],
    additionalProperties: false,
  },
  uniqueItems: true,
} as const;

const liveClockSchema = {
  type: 'object',
  properties: { liveClocks: liveClockEntries, fixedDates: reasonedOwners },
  required: ['liveClocks'],
  additionalProperties: false,
} as const;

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

const plugin: Plugin = {
  meta: { name: 'time-policy' },
  rules: {
    'live-clock-expiry': {
      meta: {
        type: 'problem',
        schema: [liveClockSchema],
        messages: { fixed: liveClockMessage, imported: importedExpiryMessage },
      },
      create(context) {
        const options = firstOption(context);
        const sourceCode = context.sourceCode;
        const findings = liveClockFindings(context.filename, sourceCode.text, {
          liveClocks: isJsonObject(options) ? options.liveClocks : undefined,
          fixedDates: isJsonObject(options) ? options.fixedDates : undefined,
        });
        if (findings === undefined) return {};
        const loc = (span: Span) => ({
          start: sourceCode.getLocFromIndex(span.start),
          end: sourceCode.getLocFromIndex(span.end),
        });
        for (const { key, ...span } of findings.own)
          context.report({ loc: loc(span), messageId: 'fixed', data: { key } });
        for (const { at, file, expiry } of findings.imported)
          context.report({
            loc: loc(at),
            messageId: 'imported',
            data: { key: expiry.key, file: repositoryPath(file) },
          });
        return {};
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
