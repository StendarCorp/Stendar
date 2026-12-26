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

const clockMessages = {
  host: 'Found a host clock reading outside the modules that own it: {{what}}. A record, an audit entry or an expiry takes its time from the trusted clock. Accept a TrustedClockResource, observe it with readTrustedTime or readTrustedTimeOnContext, and write recordedInstant of that observation. If this module must read the host clock, add it to the owned-clock-readings owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
  unchecked:
    'Found a clock reading that no trusted time observation checked: {{what}}. Observe the clock once with readTrustedTime, readTrustedTimeWithStoredStatus or readTrustedTimeOnContext, and take the time and the clock status from that observation. If this module must take the reading itself, add it to the owned-clock-readings owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
  checkpoint:
    'Found a time taken from the checkpoint of a trusted time observation: {{what}}. While the clock is uncertain the checkpoint keeps the time at which the uncertainty began. Write recordedInstant of the observation, or judge a deadline by its decisionMilliseconds.',
};

const clockSchema = {
  type: 'object',
  properties: { observedReadings: { type: 'boolean' }, owners: reasonedOwners },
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

const dateNamespaceMembers: ReadonlySet<unknown> = new Set(['parse', 'UTC', 'prototype']);
const hostClockMembers: Readonly<Record<string, string>> = {
  Temporal: 'Now',
  performance: 'timeOrigin',
};
const observedMembers: ReadonlySet<unknown> = new Set(['wallClockNow', 'readCheckpoint']);
const effectClocks: Readonly<Record<string, ReadonlySet<unknown>>> = {
  Clock: new Set(['clockWith', 'currentTimeMillis', 'currentTimeNanos']),
  DateTime: new Set(['now', 'nowAsDate', 'nowInCurrentZone']),
  Effect: new Set(['clock', 'clockWith']),
};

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
    'TSTypeReference',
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

function effectModule(node: Node, sourceCode: SourceCode): string | undefined {
  if (node.type !== 'Identifier') return undefined;
  const definition = binding(node, sourceCode)?.defs[0]?.node;
  return definition?.type === 'ImportSpecifier' && definition.imported.type === 'Identifier'
    ? definition.imported.name
    : node.name;
}

function readsEffectClock(module: string | undefined, name: string | undefined): boolean {
  return (
    module !== undefined &&
    Object.hasOwn(effectClocks, module) &&
    effectClocks[module]?.has(name) === true
  );
}

function propertyName(node: NodeOf<'Property'>): string | undefined {
  if (!node.computed && node.key.type === 'Identifier') return node.key.name;
  return node.key.type === 'Literal' && typeof node.key.value === 'string'
    ? node.key.value
    : undefined;
}

function takenCheckpoint(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  if (node?.type === 'MemberExpression') return memberName(node) === 'checkpoint';
  if (node?.type !== 'Identifier') return false;
  const definition = binding(node, sourceCode)?.defs[0];
  const holder = definition?.name.parent;
  if (holder?.type === 'Property') return propertyName(holder) === 'checkpoint';
  return (
    definition?.node.type === 'VariableDeclarator' &&
    definition.node.init?.type === 'MemberExpression' &&
    memberName(definition.node.init) === 'checkpoint'
  );
}

function takenFromCheckpoint(pattern: Node, sourceCode: SourceCode): boolean {
  const holder = pattern.parent;
  if (holder?.type === 'Property') return propertyName(holder) === 'checkpoint';
  return holder?.type === 'VariableDeclarator' && takenCheckpoint(holder.init, sourceCode);
}

function hostDate(node: Node, sourceCode: SourceCode): boolean {
  if (node.type === 'MemberExpression') {
    return (
      memberName(node) === 'Date' &&
      node.object.type === 'Identifier' &&
      globalObjects.has(node.object.name) &&
      unbound(node.object, sourceCode)
    );
  }
  return node.type === 'Identifier' && node.name === 'Date' && unbound(node, sourceCode);
}

const plugin: Plugin = {
  meta: { name: 'time-policy' },
  rules: {
    'owned-clock-readings': {
      meta: { type: 'problem', schema: [clockSchema], messages: clockMessages },
      create(context) {
        const options: JsonObject = firstOption(context) ?? {};
        if (listedOwner(options.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const report = (node: Node, messageId: keyof typeof clockMessages, what: string) =>
          context.report({ node, messageId, data: { what } });
        const checkHostDate = (node: Node) => {
          if (!hostDate(node, sourceCode) || !valueReference(node)) return;
          const parent = node.parent;
          if (parent?.type === 'MemberExpression' && parent.object === node) {
            const name = memberName(parent);
            if (!dateNamespaceMembers.has(name))
              report(
                parent,
                'host',
                name === undefined ? 'a computed Date member' : `Date.${name}`,
              );
          } else if (parent?.type === 'NewExpression' && parent.callee === node) {
            if (parent.arguments.length === 0) report(parent, 'host', 'new Date()');
          } else if (parent?.type === 'CallExpression' && parent.callee === node) {
            report(parent, 'host', 'Date()');
          } else if (parent?.type !== 'BinaryExpression') {
            report(node, 'host', 'a reference to Date');
          }
        };
        return {
          Identifier: checkHostDate,
          MemberExpression(node) {
            checkHostDate(node);
            const name = memberName(node);
            if (options.observedReadings === true && observedMembers.has(name))
              report(node, 'unchecked', String(name));
            if (name === 'wallClockMilliseconds' && takenCheckpoint(node.object, sourceCode))
              report(node, 'checkpoint', 'checkpoint.wallClockMilliseconds');
            const module = effectModule(node.object, sourceCode);
            if (readsEffectClock(module, name)) report(node, 'host', `${module}.${name}`);
            if (
              node.object.type === 'Identifier' &&
              Object.hasOwn(hostClockMembers, node.object.name) &&
              hostClockMembers[node.object.name] === name &&
              unbound(node.object, sourceCode)
            )
              report(node, 'host', `${node.object.name}.${name}`);
          },
          Property(node) {
            if (node.parent?.type !== 'ObjectPattern') return;
            const name = propertyName(node);
            const holder = node.parent.parent;
            const source = holder?.type === 'VariableDeclarator' ? holder.init : undefined;
            if (options.observedReadings === true && observedMembers.has(name))
              report(node, 'unchecked', String(name));
            if (name === 'wallClockMilliseconds' && takenFromCheckpoint(node.parent, sourceCode))
              report(node, 'checkpoint', 'checkpoint.wallClockMilliseconds');
            const module = source ? effectModule(source, sourceCode) : undefined;
            if (readsEffectClock(module, name)) report(node, 'host', `${module}.${name}`);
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
