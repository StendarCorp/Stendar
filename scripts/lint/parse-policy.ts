import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import { binding, memberName, specifierName, staticString, unwrapped } from './scope-binding.ts';

const decoders: ReadonlySet<unknown> = new Set([
  'parse',
  'decode',
  'decodeSync',
  'decodeUnknown',
  'decodeUnknownSync',
  'json',
  'parseJsonAnySpelling',
  'parseCanonicalJson',
]);
const fileReaders: ReadonlySet<unknown> = new Set([
  'readFile',
  'readFileSync',
  'readdir',
  'readdirSync',
]);
const readerName = /^(?:parse|decode|read|load)[A-Z]/u;
const parsedConstructors: ReadonlySet<unknown> = new Set(['URL']);
const absentCodeNames = ['ENOENT', 'ENOTDIR', 'ESRCH'] as const;
const absentCodes: ReadonlySet<unknown> = new Set(absentCodeNames);
const absentWords = /absent|missing|notfound|nosuchelement/iu;
const absentKinds = /^(?:absent|missing|not[-_ ]?found)$/iu;
const errorCodes = /\bE[A-Z0-9]{2}[A-Z0-9]*\b/gu;
const loggingMethods: ReadonlySet<unknown> = new Set([
  'warn',
  'warning',
  'info',
  'debug',
  'trace',
  'log',
  'logWarning',
  'logError',
  'logInfo',
  'logDebug',
]);
const loggingObjects = /^(?:console|logger|log)$/u;
const safeDecoders: ReadonlySet<unknown> = new Set([
  'safeParse',
  'safeParseAsync',
  'safeDecode',
  'safeDecodeAsync',
]);
const succeedingHandlers: ReadonlySet<unknown> = new Set([
  'orElse',
  'orElseSucceed',
  'catchAll',
  'catchAllCause',
  'catchCause',
  'catchTags',
  'getOrElse',
]);
const failedReadTag = /parse|decode|read|schema|invalid|malformed/iu;
const matchers: ReadonlySet<unknown> = new Set(['match', 'matchEffect']);
const failureKeys: ReadonlySet<unknown> = new Set(['onFailure', 'onLeft', 'onNone']);
const droppingCombinators: ReadonlyMap<unknown, string> = new Map([
  ['ignore', 'nothing, so the failure is dropped'],
  ['getOrUndefined', 'undefined'],
  ['getOrNull', 'null'],
]);
const effectModules: ReadonlySet<unknown> = new Set(['Effect', 'Option', 'Either']);
const emptyConstructors: ReadonlySet<unknown> = new Set([
  'Map',
  'Set',
  'Array',
  'Object',
  'WeakMap',
  'WeakSet',
]);
const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

type FunctionNode = NodeOf<
  'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression'
>;
type Walk = { readonly intoFunctions: boolean; readonly intoTries: boolean };

function astNode(value: unknown): value is Node {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

function functionNode(node: Node | null | undefined): node is FunctionNode {
  return node !== null && node !== undefined && functionTypes.has(node.type);
}

function some(value: unknown, test: (node: Node) => boolean, options: Walk): boolean {
  if (Array.isArray(value)) return value.some((item: unknown) => some(item, test, options));
  if (!astNode(value)) return false;
  if (test(value)) return true;
  if (!options.intoFunctions && functionNode(value)) return false;
  if (!options.intoTries && value.type === 'TryStatement') return false;
  return Object.entries(value).some(
    ([key, child]: [string, unknown]) => key !== 'parent' && some(child, test, options),
  );
}

function siblings(
  node: Node,
): { readonly body: readonly Node[]; readonly index: number } | undefined {
  const parent = node.parent;
  if (parent?.type !== 'BlockStatement' && parent?.type !== 'Program') return undefined;
  const body: readonly Node[] = parent.body;
  return { body, index: body.indexOf(node) };
}

function policy(sourceCode: SourceCode) {
  const nameOf = (callee: Node | null | undefined): string | null | undefined => {
    const current = unwrapped(callee);
    if (current?.type === 'Identifier') {
      const definition = binding(current, sourceCode)?.defs[0];
      const specifier = definition?.type === 'ImportBinding' ? definition.node : undefined;
      return specifier?.type === 'ImportSpecifier'
        ? specifierName(specifier.imported)
        : current.name;
    }
    if (current?.type === 'MemberExpression') return memberName(current, sourceCode);
    return undefined;
  };

  const isReader = (name: string | null | undefined): boolean =>
    typeof name === 'string' &&
    (decoders.has(name) || fileReaders.has(name) || readerName.test(name));

  const declaredFunction = (identifier: NodeOf<'Identifier'>): Node | null | undefined => {
    const definition = binding(identifier, sourceCode)?.defs[0];
    return definition?.type === 'FunctionName' ? definition.node : constant(identifier);
  };

  const decodesRow = (callee: Node): boolean => {
    const current = unwrapped(callee);
    const named = current?.type === 'Identifier' ? declaredFunction(current) : undefined;
    return (
      functionNode(named) &&
      some(
        named.body,
        (node) => node.type === 'CallExpression' && nameOf(node.callee) === 'decode',
        { intoFunctions: true, intoTries: true },
      )
    );
  };

  const reads = (work: unknown): boolean =>
    some(
      work,
      (node) =>
        (node.type === 'CallExpression' &&
          (isReader(nameOf(node.callee)) || decodesRow(node.callee))) ||
        (node.type === 'NewExpression' &&
          node.callee.type === 'Identifier' &&
          parsedConstructors.has(node.callee.name)),
      { intoFunctions: true, intoTries: true },
    );

  const constant = (identifier: NodeOf<'Identifier'>): Node | null | undefined => {
    const definition = binding(identifier, sourceCode)?.defs[0];
    return definition?.type === 'Variable' &&
      definition.parent?.type === 'VariableDeclaration' &&
      definition.parent.kind === 'const' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.id.type === 'Identifier'
      ? definition.node.init
      : undefined;
  };

  const describe = (
    node: Node | null | undefined,
    seen: Set<Node> = new Set(),
  ): string | undefined => {
    const current = unwrapped(node);
    if (current === null || current === undefined) return 'an early return';
    if (seen.has(current)) return undefined;
    seen.add(current);
    if (current.type === 'ArrayExpression' && current.elements.length === 0) return 'an empty list';
    if (current.type === 'ObjectExpression' && current.properties.length === 0)
      return 'an empty object';
    if (current.type === 'Identifier' && current.name === 'undefined') return 'undefined';
    if (current.type === 'TemplateLiteral' && current.expressions.length === 0)
      return current.quasis[0]?.value.cooked === '' ? 'an empty string' : undefined;
    if (
      current.type === 'CallExpression' &&
      current.callee.type === 'MemberExpression' &&
      memberName(current.callee, sourceCode) === 'freeze' &&
      current.arguments.length === 1
    )
      return describe(current.arguments[0], seen);
    if (current.type === 'Identifier') {
      const value = constant(current);
      return value ? describe(value, seen) : undefined;
    }
    if (current.type === 'UnaryExpression' && current.operator === 'void') return 'undefined';
    if (current.type === 'Literal') {
      if (current.value === null && !('regex' in current && current.regex)) return 'null';
      if (current.value === '') return 'an empty string';
      if (typeof current.value === 'boolean') return String(current.value);
      if (typeof current.value === 'number') return `the number ${String(current.value)}`;
    }
    if (
      current.type === 'NewExpression' &&
      current.callee.type === 'Identifier' &&
      emptyConstructors.has(current.callee.name) &&
      current.arguments.length === 0
    )
      return `an empty ${current.callee.name}`;
    if (current.type === 'MemberExpression' && memberName(current, sourceCode) === 'void')
      return 'a success with no value';
    if (current.type === 'CallExpression' && current.callee.type === 'MemberExpression') {
      const name = memberName(current.callee, sourceCode);
      if (name === 'none' && current.arguments.length === 0) return 'an empty Option';
      if (name === 'succeed' && current.arguments.length <= 1) {
        const inner =
          current.arguments.length === 0 ? 'no value' : describe(current.arguments[0], seen);
        return inner === undefined ? undefined : `a success with ${inner}`;
      }
    }
    return undefined;
  };

  const returned = (statement: Node | undefined): string | undefined =>
    statement?.type === 'ReturnStatement' ? describe(statement.argument) : undefined;

  const operands = (node: Node, operator: '||' | '&&'): readonly Node[] => {
    const current = unwrapped(node);
    if (current?.type === 'LogicalExpression' && current.operator === operator)
      return [...operands(current.left, operator), ...operands(current.right, operator)];
    return current ? [current] : [];
  };

  const absentNamed = (node: Node | null | undefined): boolean => {
    const named = node?.type === 'CallExpression' ? unwrapped(node.callee) : unwrapped(node);
    if (named?.type === 'Identifier') return absentWords.test(named.name);
    if (named?.type !== 'MemberExpression') return false;
    const name = memberName(named, sourceCode);
    return (typeof name === 'string' && absentWords.test(name)) || absentNamed(named.object);
  };

  const onlyAbsentCodes = (node: Node): readonly string[] | undefined => {
    const codes = sourceCode.getText(node).match(errorCodes) ?? [];
    return codes.every((code) => absentCodes.has(code)) ? codes : undefined;
  };

  const booleanLiteral = (node: Node | null | undefined): boolean | undefined => {
    const current = unwrapped(node);
    return current?.type === 'Literal' && typeof current.value === 'boolean'
      ? current.value
      : undefined;
  };

  const comparedBoolean = (
    node: Node,
  ): { readonly subject: Node; readonly holdsWhenTrue: boolean } | undefined => {
    if (node.type !== 'BinaryExpression') return undefined;
    const equal = node.operator === '===' || node.operator === '==';
    if (!equal && node.operator !== '!==' && node.operator !== '!=') return undefined;
    const right = booleanLiteral(node.right);
    const left = booleanLiteral(node.left);
    const literal = right ?? left;
    const subject = right === undefined ? node.right : node.left;
    if (literal === undefined || (right !== undefined && left !== undefined)) return undefined;
    return { subject, holdsWhenTrue: equal === literal };
  };

  const absentCodeComparison = (node: Node): boolean | undefined => {
    if (node.type !== 'BinaryExpression') return undefined;
    const equal = node.operator === '===' || node.operator === '==';
    if (!equal && node.operator !== '!==' && node.operator !== '!=') return undefined;
    const literal = [node.left, node.right]
      .map((side) => unwrapped(side))
      .find(
        (side) =>
          side?.type === 'Literal' &&
          typeof side.value === 'string' &&
          (absentCodes.has(side.value) || absentKinds.test(side.value)),
      );
    return literal === undefined ? undefined : equal;
  };

  const impliesAbsent = (test: Node): boolean => {
    const current = unwrapped(test);
    if (!current) return false;
    if (current.type === 'LogicalExpression' && current.operator === '||')
      return operands(current, '||').every(impliesAbsent);
    if (current.type === 'LogicalExpression' && current.operator === '&&') {
      const parts = operands(current, '&&');
      return (
        parts.some(impliesAbsent) && parts.every((part) => onlyAbsentCodes(part) !== undefined)
      );
    }
    if (current.type === 'UnaryExpression' && current.operator === '!')
      return excludesAbsent(current.argument);
    const compared = comparedBoolean(current);
    if (compared !== undefined)
      return compared.holdsWhenTrue
        ? impliesAbsent(compared.subject)
        : excludesAbsent(compared.subject);
    const coded = absentCodeComparison(current);
    if (coded !== undefined) return coded;
    if (current.type === 'BinaryExpression') return false;
    const codes = onlyAbsentCodes(current);
    if (codes === undefined) return false;
    return codes.length > 0 || absentNamed(current);
  };

  const excludesAbsent = (test: Node): boolean => {
    const current = unwrapped(test);
    if (!current) return false;
    if (current.type === 'LogicalExpression' && current.operator === '||')
      return operands(current, '||').some(excludesAbsent);
    if (current.type === 'LogicalExpression' && current.operator === '&&')
      return operands(current, '&&').every(excludesAbsent);
    if (current.type === 'UnaryExpression' && current.operator === '!')
      return impliesAbsent(current.argument);
    const compared = comparedBoolean(current);
    if (compared !== undefined)
      return compared.holdsWhenTrue
        ? excludesAbsent(compared.subject)
        : impliesAbsent(compared.subject);
    const coded = absentCodeComparison(current);
    return coded === false;
  };

  const throws = (statement: Node | null | undefined): boolean =>
    statement?.type === 'ThrowStatement' ||
    (statement?.type === 'BlockStatement' && statement.body.at(-1)?.type === 'ThrowStatement');

  const rethrownFirst = (statement: Node): boolean => {
    if (statement.parent?.type !== 'BlockStatement') return false;
    const place = siblings(statement);
    return (
      place !== undefined &&
      place.body
        .slice(0, place.index)
        .some(
          (earlier) =>
            earlier.type === 'IfStatement' &&
            !earlier.alternate &&
            throws(earlier.consequent) &&
            excludesAbsent(earlier.test),
        )
    );
  };

  const guardedAsAbsent = (node: Node, root: Node): boolean => {
    for (
      let current: Node | null | undefined = node;
      current && current !== root;
      current = current.parent
    ) {
      const parent: Node | null | undefined = current.parent;
      if (
        parent?.type === 'IfStatement' &&
        parent.consequent === current &&
        impliesAbsent(parent.test)
      )
        return true;
      if (
        parent?.type === 'SwitchCase' &&
        parent.test &&
        parent.consequent.length > 0 &&
        impliesAbsent(parent.test)
      )
        return true;
      if (rethrownFirst(current)) return true;
    }
    return false;
  };

  const loggingCall = (expression: Node | null | undefined): boolean => {
    const call = unwrapped(expression);
    if (call?.type !== 'CallExpression') return false;
    const callee = unwrapped(call.callee);
    if (callee?.type !== 'MemberExpression') return false;
    const object = unwrapped(callee.object);
    const objectName =
      object?.type === 'Identifier'
        ? object.name
        : object?.type === 'MemberExpression'
          ? memberName(object, sourceCode)
          : undefined;
    return (
      loggingMethods.has(memberName(callee, sourceCode)) ||
      (typeof objectName === 'string' && loggingObjects.test(objectName))
    );
  };

  const callsOrSetsExitCode = (statement: Node | undefined): boolean => {
    if (statement?.type !== 'ExpressionStatement') return false;
    let expression = unwrapped(statement.expression);
    if (expression?.type === 'AwaitExpression') expression = unwrapped(expression.argument);
    if (expression?.type === 'CallExpression') return !loggingCall(expression);
    return (
      expression?.type === 'AssignmentExpression' &&
      expression.left.type === 'MemberExpression' &&
      memberName(expression.left, sourceCode) === 'exitCode'
    );
  };

  const handledFirst = (statement: Node): boolean => {
    if (statement.parent?.type !== 'BlockStatement') return false;
    const place = siblings(statement);
    return (
      place !== undefined && place.index > 0 && callsOrSetsExitCode(place.body[place.index - 1])
    );
  };

  const onlyLogs = (body: NodeOf<'BlockStatement'>): boolean =>
    body.body.every(
      (statement) => statement.type === 'ExpressionStatement' && loggingCall(statement.expression),
    );

  const returnDefault = (
    statement: NodeOf<'ReturnStatement'>,
    root: Node,
    absentAllowed: boolean,
  ): string | undefined => {
    if (!statement.argument && handledFirst(statement)) return undefined;
    if (absentAllowed && guardedAsAbsent(statement, root)) return undefined;
    return describe(statement.argument);
  };

  const bodyDefault = (
    body: NodeOf<'BlockStatement'>,
    absentAllowed: boolean,
  ): string | undefined => {
    if (body.body.length === 0) return 'nothing, so the failure is dropped';
    if (onlyLogs(body)) return 'nothing but a log line, so the failure is dropped';
    let found: string | undefined;
    some(
      body,
      (node) => {
        if (found === undefined && node.type === 'ReturnStatement')
          found = returnDefault(node, body, absentAllowed);
        return found !== undefined;
      },
      { intoFunctions: false, intoTries: true },
    );
    return found;
  };

  const branchDefault = (branch: Node | null | undefined): string | undefined => {
    if (branch?.type === 'ReturnStatement') return describe(branch.argument);
    return branch?.type === 'BlockStatement' ? bodyDefault(branch, false) : undefined;
  };

  const handlerDefault = (handler: Node | null | undefined): string | undefined => {
    const current = unwrapped(handler);
    if (!current) return undefined;
    if (!functionNode(current)) return describe(current);
    const body = current.body;
    if (body?.type === 'BlockStatement') return bodyDefault(body, true);
    if (loggingCall(body)) return 'nothing but a log line, so the failure is dropped';
    return astNode(body) ? describe(body) : undefined;
  };

  const safeDecoded = (node: Node | null | undefined, seen: Set<Node> = new Set()): boolean => {
    const current = unwrapped(node);
    if (!current || seen.has(current)) return false;
    seen.add(current);
    if (current.type === 'AwaitExpression') return safeDecoded(current.argument, seen);
    if (current.type === 'CallExpression') return safeDecoders.has(nameOf(current.callee));
    if (current.type !== 'Identifier') return false;
    const value = constant(current);
    return value !== undefined && safeDecoded(value, seen);
  };

  const destructured = (identifier: NodeOf<'Identifier'>, key: string): boolean => {
    const definition = binding(identifier, sourceCode)?.defs[0];
    if (
      definition?.type !== 'Variable' ||
      definition.node.type !== 'VariableDeclarator' ||
      definition.node.id.type !== 'ObjectPattern'
    )
      return false;
    const property = definition.node.id.properties.find(
      (entry) => entry.type === 'Property' && entry.value === definition.name,
    );
    return (
      property?.type === 'Property' &&
      !property.computed &&
      property.key.type === 'Identifier' &&
      property.key.name === key &&
      safeDecoded(definition.node.init)
    );
  };

  const resultMember = (node: Node | null | undefined, key: string): boolean => {
    const current = unwrapped(node);
    if (current?.type === 'Identifier') return destructured(current, key);
    return current?.type === 'MemberExpression' && memberName(current, sourceCode) === key;
  };

  const comparedSuccess = (test: Node | null | undefined): boolean | undefined => {
    const current = unwrapped(test);
    if (current?.type !== 'BinaryExpression') return undefined;
    const compared = comparedBoolean(current);
    return compared !== undefined && resultMember(compared.subject, 'success')
      ? compared.holdsWhenTrue
      : undefined;
  };

  const successTest = (test: Node | null | undefined): boolean => {
    const current = unwrapped(test);
    if (current?.type === 'LogicalExpression' && current.operator === '&&')
      return successTest(current.left) || successTest(current.right);
    return resultMember(current, 'success') || comparedSuccess(current) === true;
  };

  const failedTest = (test: Node | null | undefined): boolean => {
    const current = unwrapped(test);
    if (current?.type === 'LogicalExpression' && current.operator === '&&')
      return failedTest(current.left) || failedTest(current.right);
    if (current?.type === 'UnaryExpression' && current.operator === '!')
      return resultMember(current.argument, 'success');
    if (comparedSuccess(current) === false) return true;
    if (current?.type === 'LogicalExpression' && current.operator === '||')
      return failedTest(current.left) || failedTest(current.right);
    return false;
  };

  const alternateOnFailure = (test: Node | null | undefined): boolean => {
    const current = unwrapped(test);
    return (
      successTest(current) ||
      (current?.type === 'LogicalExpression' &&
        current.operator === '&&' &&
        (failedTest(current.left) || failedTest(current.right)))
    );
  };

  const following = (node: Node): string | undefined => {
    const place = siblings(node);
    if (place === undefined) return undefined;
    const next = place.body[place.index + 1];
    if (next) return returned(next);
    const parent = node.parent;
    return parent?.type === 'BlockStatement' && functionNode(parent.parent)
      ? 'undefined, because the function ends'
      : undefined;
  };

  const completes = (statement: Node | null | undefined): boolean => {
    if (!statement) return true;
    if (
      statement.type === 'ReturnStatement' ||
      statement.type === 'ThrowStatement' ||
      statement.type === 'ContinueStatement' ||
      statement.type === 'BreakStatement'
    )
      return false;
    if (statement.type === 'BlockStatement') return statement.body.every(completes);
    if (statement.type === 'IfStatement')
      return completes(statement.consequent) || completes(statement.alternate);
    if (statement.type === 'SwitchStatement') {
      const last = statement.cases.at(-1);
      return (
        !statement.cases.some((entry) => entry.test === null) ||
        some(statement.cases, (node) => node.type === 'BreakStatement', {
          intoFunctions: false,
          intoTries: true,
        }) ||
        (last?.consequent.every(completes) ?? true)
      );
    }
    if (statement.type === 'TryStatement')
      return completes(statement.block) || completes(statement.handler?.body);
    return true;
  };

  const fallenThrough = (body: NodeOf<'BlockStatement'>, attempt: Node): string | undefined => {
    if (!completes(body) || callsOrSetsExitCode(body.body.at(-1))) return undefined;
    const rethrowsAllButAbsent = body.body.some(
      (statement) =>
        statement.type === 'IfStatement' &&
        !statement.alternate &&
        throws(statement.consequent) &&
        excludesAbsent(statement.test),
    );
    if (rethrowsAllButAbsent) return undefined;
    const place = siblings(attempt);
    const next = place?.body[place.index + 1];
    return next === undefined ? following(attempt) : returned(next);
  };

  const decodedData = (node: Node | null | undefined): boolean => {
    const current = unwrapped(node);
    if (current?.type === 'Identifier') return destructured(current, 'data');
    return (
      current?.type === 'MemberExpression' &&
      memberName(current, sourceCode) === 'data' &&
      safeDecoded(current.object)
    );
  };

  const safelyDecoded = (node: Node | null | undefined): boolean => {
    let current = unwrapped(node);
    if (decodedData(current)) return true;
    while (current?.type === 'CallExpression' || current?.type === 'MemberExpression') {
      const inner = current.type === 'CallExpression' ? current.callee : current.object;
      if (current.optional && decodedData(inner)) return true;
      current = unwrapped(inner);
    }
    return false;
  };

  const zodRooted = (node: Node | null | undefined): boolean => {
    let current = unwrapped(node);
    while (current?.type === 'CallExpression' || current?.type === 'MemberExpression') {
      current = unwrapped(current.type === 'CallExpression' ? current.callee : current.object);
    }
    return current?.type === 'Identifier' && current.name === 'z';
  };

  const failureHandler = (options: Node | null | undefined): Node | undefined => {
    const current = unwrapped(options);
    if (current?.type !== 'ObjectExpression') return undefined;
    for (const property of current.properties) {
      if (
        property.type === 'Property' &&
        !property.computed &&
        property.key.type === 'Identifier' &&
        failureKeys.has(property.key.name)
      )
        return property.value;
    }
    return undefined;
  };

  const earlierArguments = (call: NodeOf<'CallExpression'>, node: Node): readonly Node[] => {
    const all: readonly Node[] = call.arguments;
    return all.slice(0, all.indexOf(node));
  };

  const handledWork = (
    node: NodeOf<'CallExpression'>,
    callee: NodeOf<'MemberExpression'>,
  ): unknown => {
    const receiver = unwrapped(callee.object);
    if (receiver?.type !== 'Identifier' || !effectModules.has(receiver.name)) return receiver;
    const parent = node.parent;
    if (
      parent?.type === 'CallExpression' &&
      parent.callee.type === 'MemberExpression' &&
      memberName(parent.callee, sourceCode) === 'pipe'
    )
      return [parent.callee.object, ...earlierArguments(parent, node)];
    if (parent?.type === 'CallExpression' && nameOf(parent.callee) === 'pipe')
      return earlierArguments(parent, node);
    return node.arguments.length > 1 ? node.arguments[0] : undefined;
  };

  return {
    caught(node: NodeOf<'CatchClause'>): string | undefined {
      const attempt = node.parent;
      if (attempt?.type !== 'TryStatement' || !reads(attempt.block)) return undefined;
      return bodyDefault(node.body, true) ?? fallenThrough(node.body, attempt);
    },
    handled(node: NodeOf<'CallExpression'>): string | undefined {
      const callee = node.callee;
      if (callee.type !== 'MemberExpression') return undefined;
      const name = memberName(callee, sourceCode);
      if (name === 'catch' && node.arguments.length === 1 && zodRooted(callee.object))
        return handlerDefault(node.arguments[0]);
      if (!reads(handledWork(node, callee))) return undefined;
      if (name === 'then')
        return node.arguments.length === 2 ? handlerDefault(node.arguments[1]) : undefined;
      if (name === 'catch')
        return node.arguments.length === 1 ? handlerDefault(node.arguments[0]) : undefined;
      if (name === 'catchTag') {
        const tag = staticString(node.arguments[0], sourceCode);
        return typeof tag === 'string' && failedReadTag.test(tag)
          ? handlerDefault(node.arguments.at(-1))
          : undefined;
      }
      if (matchers.has(name)) return handlerDefault(failureHandler(node.arguments.at(-1)));
      return succeedingHandlers.has(name) ? handlerDefault(node.arguments.at(-1)) : undefined;
    },
    branched(node: NodeOf<'IfStatement'>): string | undefined {
      const consequent = failedTest(node.test) ? branchDefault(node.consequent) : undefined;
      if (consequent !== undefined || !alternateOnFailure(node.test)) return consequent;
      if (node.alternate) return branchDefault(node.alternate);
      return completes(node.consequent) ? undefined : following(node);
    },
    chosen(node: NodeOf<'ConditionalExpression'>): string | undefined {
      const consequent = failedTest(node.test) ? describe(node.consequent) : undefined;
      if (consequent !== undefined || !alternateOnFailure(node.test)) return consequent;
      return describe(node.alternate);
    },
    ignored(node: NodeOf<'MemberExpression'>): string | undefined {
      const object = unwrapped(node.object);
      const dropped = droppingCombinators.get(memberName(node, sourceCode));
      if (dropped === undefined || object?.type !== 'Identifier' || !effectModules.has(object.name))
        return undefined;
      const parent = node.parent;
      if (parent?.type !== 'CallExpression') return undefined;
      const work =
        parent.callee === node
          ? parent.arguments[0]
          : [
              ...(parent.callee.type === 'MemberExpression' ? [parent.callee.object] : []),
              ...earlierArguments(parent, node),
            ];
      return reads(work) ? dropped : undefined;
    },
    patterned(node: NodeOf<'VariableDeclarator'>): string | undefined {
      if (node.id.type !== 'ObjectPattern' || !safeDecoded(node.init)) return undefined;
      for (const property of node.id.properties) {
        if (
          property.type === 'Property' &&
          !property.computed &&
          property.key.type === 'Identifier' &&
          property.key.name === 'data' &&
          property.value.type === 'AssignmentPattern'
        )
          return describe(property.value.right);
      }
      return undefined;
    },
    defaulted(node: NodeOf<'LogicalExpression'>): string | undefined {
      return (node.operator === '??' || node.operator === '||') && safelyDecoded(node.left)
        ? describe(node.right)
        : undefined;
    },
  };
}

const advice =
  'A record, file, input or answer that cannot be read is an error the caller must handle. Return a typed failure such as { kind: "invalid" } or { kind: "unreadable" }, throw, or handle only the case that really means absent (such as ENOENT) and rethrow the rest.';

const plugin: Plugin = {
  meta: { name: 'parse-policy' },
  rules: {
    'failure-not-default': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          caught: `This catch turns a failed read into {{value}}. ${advice}`,
          handled: `This handler turns a failure into {{value}}. ${advice}`,
          decoded: `A failed parse here gives {{value}}, so invalid input reads as empty or permitted. ${advice}`,
        },
      },
      create(context) {
        const rules = policy(context.sourceCode);
        const check = (node: Node, messageId: string, value: string | undefined) => {
          if (value !== undefined) context.report({ node, messageId, data: { value } });
        };
        return {
          CatchClause: (node) => check(node, 'caught', rules.caught(node)),
          CallExpression: (node) => check(node, 'handled', rules.handled(node)),
          IfStatement: (node) => check(node, 'decoded', rules.branched(node)),
          ConditionalExpression: (node) => check(node, 'decoded', rules.chosen(node)),
          LogicalExpression: (node) => check(node, 'decoded', rules.defaulted(node)),
          VariableDeclarator: (node) => check(node, 'decoded', rules.patterned(node)),
          MemberExpression: (node) => check(node, 'handled', rules.ignored(node)),
        };
      },
    },
  },
};

export default plugin;
