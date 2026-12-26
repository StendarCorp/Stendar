import { listedOwner, reasonedOwners, reasonedOwnerSchema } from './owner-modules.ts';
import {
  firstOption,
  type JsonObject,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import {
  binding,
  calleePath,
  childNodes,
  globalIdentifier,
  hasDescendant,
  specifierName,
  unwrapped,
} from './scope-binding.ts';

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

const sharedWait = /(?:^|\/)wait(?:\.[jt]s)?$/u;
const settlingTimers: ReadonlySet<unknown> = new Set([...timerFunctions, 'setImmediate']);
const effectPauses: ReadonlySet<unknown> = new Set(['Effect.sleep', 'Effect.delay']);
const continuations: ReadonlySet<unknown> = new Set(['then', 'catch', 'finally']);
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

const handedOnMessage =
  'Found a pause handed on to other code, which can then build a loop that the time policy cannot see. Call delay where the pause is needed, or give the look, the pause, and a time or a number of tries to lookUntil in tooling/verify-stendar/src/wait.ts. A suppression comment is not the fix.';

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

type Function = NodeOf<'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression'>;

const isFunction = (node: Node | null | undefined): node is Function =>
  node !== null && node !== undefined && functions.has(node.type);

function runsInPlace(node: Function): boolean {
  const parent = node.parent;
  if (parent?.type === 'NewExpression') return calleePath(parent.callee) === 'Promise';
  if (parent?.type !== 'CallExpression') return false;
  const callee = unwrapped(parent.callee);
  return (
    callee === node ||
    (callee?.type === 'MemberExpression' && continuations.has(memberName(callee)))
  );
}

const leaves: ReadonlySet<Node['type']> = new Set(['BreakStatement', 'ReturnStatement']);

const leavesEarly = (node: Node): boolean =>
  leaves.has(node.type) ||
  (!functions.has(node.type) && childNodes(node).some((child) => leavesEarly(child)));

const repeatsAsPlanned = (loop: Node): boolean =>
  ((loop.type === 'ForStatement' && loop.test?.type === 'BinaryExpression') ||
    (loop.type === 'ForOfStatement' && !loop.await) ||
    loop.type === 'ForInStatement') &&
  !leavesEarly(loop.body);

function insideLoop(node: Node): boolean {
  let current = node.parent;
  while (current && (!isFunction(current) || runsInPlace(current))) {
    if (loops.has(current.type) && !repeatsAsPlanned(current)) return true;
    current = current.parent;
  }
  return false;
}

function runningFunction(node: Node): Function | undefined {
  let current = node.parent;
  while (current && (!isFunction(current) || runsInPlace(current))) current = current.parent;
  return current ?? undefined;
}

function enclosed(node: Node, outer: Node): boolean {
  let current = node.parent;
  while (current && current !== outer) current = current.parent;
  return current === outer;
}

function localFunction(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): Function | undefined {
  const current = unwrapped(node);
  if (isFunction(current)) return current;
  if (current?.type !== 'Identifier') return undefined;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type !== 'Variable' && definition?.type !== 'FunctionName') return undefined;
  const { node: declared } = definition;
  const held = declared.type === 'VariableDeclarator' ? unwrapped(declared.init) : declared;
  return isFunction(held) ? held : undefined;
}

function resolver(node: Node, sourceCode: SourceCode): boolean {
  if (node.type !== 'Identifier') return false;
  const definition = binding(node, sourceCode)?.defs[0];
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
    const made = unwrapped(definition.node.init);
    return made?.type === 'CallExpression' && calleePath(made.callee) === 'Promise.withResolvers';
  }
  if (definition?.type !== 'Parameter' || !isFunction(definition.node)) return false;
  const [settle] = definition.node.params;
  return (
    settle === definition.name &&
    definition.node.parent?.type === 'NewExpression' &&
    calleePath(definition.node.parent.callee) === 'Promise'
  );
}

const sharedWaitModule = (specifier: unknown): boolean =>
  typeof specifier === 'string' && sharedWait.test(specifier);

function takesPause(node: NodeOf<'ImportDeclaration'>): boolean {
  return (
    !typeOnlyImport(node) &&
    sharedWaitModule(node.source.value) &&
    node.specifiers.some(
      (specifier) =>
        specifier.type !== 'ImportSpecifier' || specifierName(specifier.imported) === 'delay',
    )
  );
}

interface Seen {
  readonly calls: readonly NodeOf<'CallExpression'>[];
  readonly methods: ReadonlyMap<string, readonly Function[]>;
  readonly imported: readonly NodeOf<'ImportDeclaration'>[];
}

function pauseFinder(sourceCode: SourceCode, { calls, methods, imported }: Seen) {
  const importedPause = (node: Node | null | undefined): boolean => {
    if (node?.type !== 'Identifier') return false;
    const definition = binding(node, sourceCode)?.defs[0];
    if (definition?.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration')
      return false;
    const { source } = definition.parent;
    return (
      timerModules.has(source.value) ||
      (sharedWaitModule(source.value) &&
        definition.node.type === 'ImportSpecifier' &&
        specifierName(definition.node.imported) === 'delay')
    );
  };

  const settles = (callback: Node | undefined, seen: ReadonlySet<Node>): boolean => {
    if (callback === undefined) return false;
    if (resolver(callback, sourceCode)) return true;
    const run = localFunction(callback, sourceCode);
    if (run === undefined || seen.has(run)) return false;
    const visited = new Set([...seen, run]);
    return hasDescendant(
      run.body ?? run,
      (part) => part.type === 'CallExpression' && settles(part.callee, visited),
    );
  };

  const limits = (node: NodeOf<'CallExpression'>): boolean => {
    let made: Node | null | undefined = node.parent;
    while (made && !(isFunction(made) && made.parent?.type === 'NewExpression'))
      made = isFunction(made) && !runsInPlace(made) ? undefined : made.parent;
    return (
      isFunction(made) &&
      hasDescendant(
        made.body ?? made,
        (part) =>
          part !== node &&
          part.type === 'Identifier' &&
          resolver(part, sourceCode) &&
          !enclosed(part, node),
      )
    );
  };

  const raced = (node: Node): boolean => {
    let current = node.parent;
    while (current && (!isFunction(current) || runsInPlace(current))) {
      if (current.type === 'CallExpression' && calleePath(current.callee) === 'Promise.race')
        return true;
      current = current.parent;
    }
    return false;
  };

  const settlingTimer = (node: NodeOf<'CallExpression'>): boolean => {
    const callee = unwrapped(node.callee);
    const name =
      callee?.type === 'Identifier'
        ? callee.name
        : callee?.type === 'MemberExpression'
          ? memberName(callee)
          : undefined;
    return settlingTimers.has(name) && settles(node.arguments[0], new Set()) && !limits(node);
  };

  const sleepCommand = ({ arguments: [command] }: NodeOf<'CallExpression'>): boolean =>
    command?.type === 'Literal' &&
    typeof command.value === 'string' &&
    /^(?:\/(?:usr\/)?bin\/)?sleep(?: |$)/u.test(command.value);

  const pausesHere = (node: NodeOf<'CallExpression'>): boolean => {
    const callee = unwrapped(node.callee);
    return (
      settlingTimer(node) ||
      sleepCommand(node) ||
      effectPauses.has(calleePath(callee)) ||
      importedPause(callee) ||
      (callee?.type === 'MemberExpression' && importedPause(unwrapped(callee.object)))
    );
  };

  const called = (node: NodeOf<'CallExpression'>): readonly Function[] => {
    const callee = unwrapped(node.callee);
    if (callee?.type === 'MemberExpression') return methods.get(memberName(callee) ?? '') ?? [];
    const run = localFunction(callee, sourceCode);
    return run === undefined ? [] : [run];
  };

  const pausing = new Set<Function>();
  const known = calls.map((call) => ({
    within: runningFunction(call),
    pauses: pausesHere(call) && !raced(call),
    runs: called(call),
  }));
  let settled = false;
  while (!settled) {
    const before = pausing.size;
    for (const { within, pauses, runs } of known)
      if (within !== undefined && (pauses || runs.some((run) => pausing.has(run))))
        pausing.add(within);
    settled = pausing.size === before;
  }

  const pauses = (node: Node): boolean =>
    node.type === 'CallExpression' &&
    (pausesHere(node) || called(node).some((run) => pausing.has(run)));

  const repeats = ({ parent, name }: NodeOf<'Identifier'>, run: Function): boolean =>
    pausing.has(run) ||
    (parent?.type === 'CallExpression' &&
      parent.arguments[0]?.type === 'Identifier' &&
      parent.arguments[0].name === name &&
      (globalIdentifier(parent.callee, ['setTimeout', 'setImmediate'], sourceCode) ||
        importedPause(parent.callee)));

  const named = new Set(
    calls.flatMap(({ callee, arguments: given }) =>
      [callee, ...given].filter((part) => part.type === 'Identifier'),
    ),
  );
  const repeatsItself = [...named].filter((node) => {
    const run = localFunction(node, sourceCode);
    return run !== undefined && enclosed(node, run) && repeats(node, run);
  });

  const handedOn = imported
    .flatMap((statement) => sourceCode.getDeclaredVariables(statement))
    .flatMap(({ references }) => references.map(({ identifier }) => identifier))
    .filter(
      (node) =>
        node.type === 'Identifier' &&
        importedPause(node) &&
        valueReference(node) &&
        node.parent?.type !== 'MemberExpression' &&
        !(node.parent?.type === 'CallExpression' && node.parent.callee === node),
    );

  const onlyPauses = (run: Function): boolean => {
    const [first, ...more] = run.body?.type === 'BlockStatement' ? run.body.body : [];
    const held =
      run.body?.type !== 'BlockStatement'
        ? run.body
        : first?.type === 'ReturnStatement'
          ? first.argument
          : first?.type === 'ExpressionStatement'
            ? first.expression
            : undefined;
    const value = held?.type === 'AwaitExpression' ? held.argument : held;
    if (value === null || value === undefined || more.length > 0) return false;
    if (value.type === 'NewExpression') return hasDescendant(value, pauses);
    return pauses(value);
  };

  return {
    waits: [
      ...calls.filter(
        (node) =>
          (settlingTimer(node) &&
            globalIdentifier(unwrapped(node.callee), ['setInterval'], sourceCode)) ||
          (pauses(node) && insideLoop(node)),
      ),
      ...repeatsItself,
    ],
    onlyPauses,
    handedOn,
  };
}

const plugin: Plugin = {
  meta: { name: 'time-policy' },
  rules: {
    'shared-wait': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: { wait: waitMessage, handedOn: handedOnMessage },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const calls: NodeOf<'CallExpression'>[] = [];
        const methods = new Map<string, Function[]>();
        const imported: NodeOf<'ImportDeclaration'>[] = [];
        const exported: NodeOf<'ExportNamedDeclaration'>[] = [];
        const method = (node: Node) => {
          if (
            (node.type === 'Property' ||
              node.type === 'MethodDefinition' ||
              node.type === 'PropertyDefinition') &&
            node.key.type === 'Identifier' &&
            isFunction(node.value)
          )
            methods.set(node.key.name, [...(methods.get(node.key.name) ?? []), node.value]);
        };
        const handOn = (node: Node) => context.report({ node, messageId: 'handedOn' });
        const holdsPause = (source: unknown) =>
          timerModules.has(source) || sharedWaitModule(source);
        return {
          CallExpression: (node) => void calls.push(node),
          Property: method,
          MethodDefinition: method,
          PropertyDefinition: method,
          ImportDeclaration(node) {
            if (holdsPause(node.source.value)) imported.push(node);
          },
          ExportAllDeclaration(node) {
            if (holdsPause(node.source.value)) handOn(node);
          },
          ExportNamedDeclaration(node) {
            if (holdsPause(node.source?.value)) handOn(node);
            else exported.push(node);
          },
          'Program:exit'() {
            const find = pauseFinder(context.sourceCode, { calls, methods, imported });
            for (const node of find.waits) context.report({ node, messageId: 'wait' });
            for (const node of find.handedOn) handOn(node);
            for (const node of exported) {
              const { declaration } = node;
              const declared =
                declaration?.type === 'VariableDeclaration'
                  ? declaration.declarations.map(({ init }) => unwrapped(init))
                  : [declaration];
              if (declared.some((value) => isFunction(value) && find.onlyPauses(value)))
                handOn(node);
            }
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
              (timerModules.has(node.source.value) || sharedWaitModule(node.source.value))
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
