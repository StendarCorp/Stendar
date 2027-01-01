import {
  importedSourceFile,
  ownedByConfiguredModule,
  ownerModulesSchema,
  repositoryPath,
} from './owner-modules.ts';
import {
  firstOption,
  isJsonObject,
  stringArray,
  type Context,
  type Node,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import { conditionalRepeatAdvice } from './rerun-advice.ts';
import { binding, memberName, nameOrValue, staticString, unwrapped } from './scope-binding.ts';

const transportCodes: ReadonlySet<string> = new Set([
  'EADDRNOTAVAIL',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENOTCONN',
  'ENOTFOUND',
  'EPROTO',
  'EAI_FAIL',
  'ERR_STREAM_DESTROYED',
  'EPIPE',
  'ESHUTDOWN',
  'ESOCKETTIMEDOUT',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
]);
const transportCodePrefixes = [
  'ERR_HTTP_',
  'ERR_HTTP2_',
  'ERR_SOCKET_',
  'ERR_SSL_',
  'ERR_TLS_',
  'UND_ERR_',
];
const lostAnswerCodes: ReadonlySet<string> = new Set([
  'ANSWER_LOST',
  'CONNECTION_LOST',
  'MALFORMED_RESPONSE',
  'REQUEST_TIMEOUT',
]);
const equalityOperators: ReadonlySet<string> = new Set(['==', '!=', '===', '!==']);
const comparisonOperators: ReadonlySet<string> = new Set([
  ...equalityOperators,
  '<',
  '<=',
  '>',
  '>=',
]);
const membershipMethods: ReadonlySet<string> = new Set([
  'includes',
  'has',
  'indexOf',
  'startsWith',
]);
const statusProperties: ReadonlySet<unknown> = new Set(['status', 'statusCode']);
const outcomeUnknownClass = 'InvocationOutcomeUnknown';
const constructorRead =
  'a read of the constructor of another value, which can build an outcome-unknown error without a change';

interface Imported {
  readonly node: Node;
  readonly name: string | undefined;
}
function importedModulePath(from: string, filename: string): string | undefined {
  const file = importedSourceFile(from, filename);
  return file === undefined ? undefined : repositoryPath(file);
}

const specified = (specifiers: readonly Node[]): readonly Imported[] =>
  specifiers.flatMap((specifier): readonly Imported[] => {
    if ('importKind' in specifier && specifier.importKind === 'type') return [];
    if ('exportKind' in specifier && specifier.exportKind === 'type') return [];
    if (specifier.type === 'ImportNamespaceSpecifier')
      return [{ node: specifier, name: undefined }];
    if (specifier.type === 'ImportSpecifier')
      return [{ node: specifier, name: String(nameOrValue(specifier.imported)) }];
    if (specifier.type === 'ExportSpecifier')
      return [{ node: specifier, name: String(nameOrValue(specifier.local)) }];
    return [];
  });

const typePositions: ReadonlySet<string> = new Set([
  'TSTypeReference',
  'TSQualifiedName',
  'TSTypeQuery',
  'ImportSpecifier',
]);

const clientProtocol = '@stendar/client-protocol';
const classifierImports = [
  'classifyClientProtocolFailure',
  'isOutcomeUnknownProtocolCode',
  'OUTCOME_UNKNOWN_PROTOCOL_CODES',
];

const ownerOnlyImports = (settlers: readonly string[]): ReadonlyMap<string, ReadonlySet<string>> =>
  new Map([
    [clientProtocol, new Set([...classifierImports, ...settlers])],
    ['@stendar/control/resources/termination', new Set(['beginStateChange'])],
  ]);

const ownerList = { type: 'array', items: { type: 'string' }, uniqueItems: true } as const;

const settlingOwnerSchema = [
  {
    type: 'object',
    properties: {
      owners: ownerList,
      settlers: {
        type: 'array',
        items: {
          type: 'object',
          properties: { module: { type: 'string' }, names: ownerList },
          required: ['module', 'names'],
          additionalProperties: false,
        },
      },
    },
    required: ['owners'],
    additionalProperties: false,
  },
] as const;

const changeOwnerSchema = [
  {
    type: 'object',
    properties: {
      owners: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      ownerOnlySettlers: { type: 'array', items: { type: 'string' }, uniqueItems: true },
    },
    required: ['owners'],
    additionalProperties: false,
  },
] as const;

function codeKind(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (lostAnswerCodes.has(value)) return `the lost-answer code ${value}`;
  if (transportCodes.has(value) || transportCodePrefixes.some((prefix) => value.startsWith(prefix)))
    return `the transport error code ${value}`;
  return undefined;
}

function statusRead(node: Node | null | undefined): boolean {
  const current = unwrapped(node);
  if (current?.type === 'Identifier') return statusProperties.has(current.name);
  if (current?.type !== 'MemberExpression') return false;
  const name = current.computed
    ? 'value' in current.property
      ? current.property.value
      : undefined
    : current.property.name;
  return statusProperties.has(name);
}

function httpStatus(node: Node | null | undefined): boolean {
  const current = unwrapped(node);
  return (
    current?.type === 'Literal' &&
    typeof current.value === 'number' &&
    current.value >= 100 &&
    current.value <= 599
  );
}

function membershipCall(node: Node | null | undefined): boolean {
  if (node?.type !== 'CallExpression') return false;
  const callee = unwrapped(node.callee);
  return (
    callee?.type === 'MemberExpression' &&
    !callee.computed &&
    membershipMethods.has(callee.property.name)
  );
}

interface Settler {
  readonly module: string;
  readonly names: readonly string[];
}

function configuredSettlers(context: Context): readonly Settler[] {
  const settlers = firstOption(context)?.settlers;
  return (Array.isArray(settlers) ? settlers : []).flatMap((settler): readonly Settler[] => {
    if (!isJsonObject(settler) || typeof settler.module !== 'string') return [];
    return [{ module: settler.module, names: stringArray(settler.names) ?? [] }];
  });
}

function settlesStateChange(callee: Node, context: Context): boolean {
  const { sourceCode } = context;
  const current = unwrapped(callee);
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (
    definition?.type !== 'ImportBinding' ||
    definition.node.type !== 'ImportSpecifier' ||
    definition.parent?.type !== 'ImportDeclaration'
  )
    return false;
  const from = definition.parent.source.value;
  const imported = String(nameOrValue(definition.node.imported));
  if (from === '@stendar/client-protocol') return imported === 'settleStateChange';
  if (typeof from !== 'string') return false;
  const path = importedModulePath(from, context.filename);
  return configuredSettlers(context).some(
    (settler) => settler.module === path && settler.names.includes(imported),
  );
}

function insideSettledAttempt(node: Node, context: Context): boolean {
  let child = node;
  for (let current: Node | null = node.parent; current; current = current.parent) {
    if (
      current.type === 'CallExpression' &&
      current.arguments[0] === child &&
      settlesStateChange(current.callee, context)
    )
      return true;
    child = current;
  }
  return false;
}

const sendingMethods: ReadonlySet<string | null | undefined> = new Set(['invoke', 'reply']);

function namesInvoke(key: Node, computed: boolean, sourceCode: SourceCode): boolean {
  if (!computed) return key.type === 'Identifier' && sendingMethods.has(key.name);
  return sendingMethods.has(staticString(key, sourceCode));
}

const forwardingMethods: ReadonlySet<string> = new Set(['apply', 'bind', 'call']);

function invokedMember(node: Node): boolean {
  let current = node;
  while (current.parent && unwrapped(current.parent) !== current.parent) current = current.parent;
  const { parent } = current;
  if (parent === null) return false;
  if (parent.type === 'CallExpression') return parent.callee === current;
  return (
    parent.type === 'MemberExpression' &&
    parent.object === current &&
    !parent.computed &&
    forwardingMethods.has(parent.property.name)
  );
}

const plugin: Plugin = {
  meta: { name: 'outcome-policy' },
  rules: {
    'invoke-through-state-change': {
      meta: {
        type: 'problem',
        schema: settlingOwnerSchema,
        messages: {
          raw: 'Found an operation invoke outside settleStateChange. A lost answer to it can only surface as a thrown error, so a command can ignore it. In the CLI call changeState from interfaces/cli/src/integration/curated-support.ts; in the MCP server wrap the invoke in sendChange or settleRead from ai/mcp/src/lost-answer.ts; elsewhere wrap it in settleStateChange from @stendar/client-protocol. Read the result with matchStateChange. Handle succeeded, refused and outcomeUnknown; a suppression comment is not the fix.',
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const { sourceCode } = context;
        return {
          MemberExpression(node) {
            if (
              namesInvoke(node.property, node.computed, sourceCode) &&
              invokedMember(node) &&
              !insideSettledAttempt(node, context)
            )
              context.report({ node, messageId: 'raw' });
          },
          Property(node) {
            if (
              node.parent.type === 'ObjectPattern' &&
              namesInvoke(node.key, node.computed, sourceCode) &&
              !insideSettledAttempt(node, context)
            )
              context.report({ node, messageId: 'raw' });
          },
        };
      },
    },
    'no-conditional-rerun-advice': {
      meta: {
        type: 'problem',
        messages: {
          rerun:
            'Found advice to run a change again on a condition: "{{sentence}}". After a lost answer the earlier attempt may still finish, so a check can look empty while it runs, and a second run can make the change twice. Give the advice as a LostAnswerAdvice from interfaces/cli/src/integration/outcome-unknown.ts, which names only read-only checks and decisions on a known request; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const check = (node: Node, text: string) => {
          for (const sentence of conditionalRepeatAdvice(text))
            context.report({ node, messageId: 'rerun', data: { sentence } });
        };
        return {
          Literal(node) {
            if (typeof node.value === 'string') check(node, node.value);
          },
          TemplateLiteral(node) {
            check(
              node,
              node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('<value>'),
            );
          },
        };
      },
    },
    'stored-only-from-the-transaction': {
      meta: {
        type: 'problem',
        schema: ownerModulesSchema,
        messages: {
          claim:
            'Found a statement about what a failed transaction stored outside the database adapter. Only the code that ran the transaction can prove that nothing was stored. Pass its StorageTransactionError on unchanged and read it with nothingIsStored.',
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const claim = 'statingWhatIsStored';
        const check = (source: Node | null | undefined, imported: readonly Imported[]) => {
          const from = staticString(source ?? null, context.sourceCode);
          const wholeModuleClaims =
            typeof from === 'string' &&
            (from === '@stendar/control/resources' ||
              importedModulePath(from, context.filename) === 'control/src/resources/index.ts');
          for (const { node, name } of imported)
            if (name === undefined ? wholeModuleClaims : name === claim)
              context.report({ node, messageId: 'claim' });
        };
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') check(node.source, specified(node.specifiers));
          },
          ExportNamedDeclaration(node) {
            if (node.exportKind !== 'type' && node.source)
              check(node.source, specified(node.specifiers));
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== 'type') check(node.source, [{ node, name: undefined }]);
          },
          ImportExpression(node) {
            check(node.source, [{ node, name: undefined }]);
          },
          MemberExpression(node) {
            if (memberName(node, context.sourceCode) === claim)
              context.report({ node, messageId: 'claim' });
          },
          ObjectPattern(node) {
            for (const property of node.properties)
              if (property.type === 'Property' && nameOrValue(property.key) === claim)
                context.report({ node: property, messageId: 'claim' });
          },
        };
      },
    },
    'uncertain-only-after-send': {
      meta: {
        type: 'problem',
        schema: changeOwnerSchema,
        messages: {
          local:
            'Found {{what}} outside the module that begins a change. A failure is uncertain only when a change began sending; a failed lookup before it, such as a describe, changed nothing. In the CLI, begin the change with beginChange from interfaces/cli/src/integration/outcome-unknown.ts and classify its failure with lostAfter, read any other failure with lostAnswerOf, which finds only an InvocationOutcomeUnknown that a change raised, and test for a refused or unsent request with daemonRefusal or notSentByClient. In the MCP server, send the change with sendChange and settle a read with settleRead from ai/mcp/src/lost-answer.ts; a suppression comment is not the fix.',
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const owners = stringArray(firstOption(context)?.owners) ?? [];
        const restricted = ownerOnlyImports(
          stringArray(firstOption(context)?.ownerOnlySettlers) ?? [],
        );
        const { sourceCode } = context;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'local', data: { what } });
        const checkImport = (source: Node | null | undefined, imported: readonly Imported[]) => {
          const from = staticString(source ?? null, sourceCode);
          if (typeof from !== 'string') {
            for (const { node } of imported)
              report(
                node,
                'an import whose module is not a fixed string, so this check cannot read what it imports; import the module by its fixed path',
              );
            return;
          }
          const path = importedModulePath(from, context.filename);
          if (path !== undefined && owners.includes(path)) {
            for (const { node, name } of imported)
              if (name === undefined) report(node, `the whole module ${from}`);
            return;
          }
          const owned = restricted.get(from);
          if (owned === undefined) return;
          for (const { node, name } of imported) {
            if (name === undefined) report(node, `the whole module ${String(from)}`);
            else if (owned.has(name)) report(node, `an import of ${name} from ${String(from)}`);
          }
        };
        const importedOutcomeUnknown = (node: Node): boolean => {
          if (node.type !== 'Identifier') return false;
          const definition = binding(node, sourceCode)?.defs[0];
          return (
            definition?.type === 'ImportBinding' &&
            definition.node.type === 'ImportSpecifier' &&
            nameOrValue(definition.node.imported) === outcomeUnknownClass
          );
        };
        const checkUse = (node: Node) => {
          const { parent } = node;
          if (parent !== null && typePositions.has(parent.type)) return;
          if (
            parent?.type === 'BinaryExpression' &&
            'operator' in parent &&
            parent.operator === 'instanceof' &&
            'right' in parent &&
            parent.right === node
          )
            return;
          report(node, `a use of ${outcomeUnknownClass} other than an instanceof test`);
        };
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') checkImport(node.source, specified(node.specifiers));
          },
          ExportNamedDeclaration(node) {
            if (node.exportKind === 'type' || !node.source) return;
            const exported = specified(node.specifiers);
            checkImport(node.source, exported);
            for (const { node: specifier, name } of exported)
              if (name === outcomeUnknownClass)
                report(specifier, `a use of ${outcomeUnknownClass} other than an instanceof test`);
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== 'type') checkImport(node.source, [{ node, name: undefined }]);
          },
          ImportExpression(node) {
            checkImport(node.source, [{ node, name: undefined }]);
          },
          Identifier(node) {
            if (importedOutcomeUnknown(node)) checkUse(node);
          },
          MemberExpression(node) {
            const name = node.computed
              ? staticString(node.property, sourceCode)
              : node.property.name;
            if (name === outcomeUnknownClass) checkUse(node);
            if (name === 'constructor') report(node, constructorRead);
          },
          CallExpression(node) {
            if (
              node.arguments.some(
                (argument) => staticString(argument, sourceCode) === 'constructor',
              )
            )
              report(node, constructorRead);
          },
          Property(node) {
            if (node.parent.type !== 'ObjectPattern') return;
            const key = node.computed ? staticString(node.key, sourceCode) : nameOrValue(node.key);
            if (key === outcomeUnknownClass)
              report(node, `a use of ${outcomeUnknownClass} other than an instanceof test`);
            if (key === 'constructor') report(node, constructorRead);
          },
        };
      },
    },
    'classify-lost-answers': {
      meta: {
        type: 'problem',
        schema: ownerModulesSchema,
        messages: {
          local:
            'Found a check against {{what}} outside the shared lost-answer classifier. Decide whether a failed call may still have taken effect with beginChange and lostAnswerOf in interfaces/cli/src/integration/outcome-unknown.ts in the CLI, with sendChange in ai/mcp/src/lost-answer.ts in the MCP server, or with classifyClientProtocolFailure from @stendar/client-protocol elsewhere, then branch on InvocationOutcomeUnknown. A local check reports a lost answer as a failure or advises a rerun that can repeat the change. Move the decision into the classifier; a suppression comment is not the fix.',
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'local', data: { what } });
        const reportCode = (node: Node | null, value = staticString(node, context.sourceCode)) => {
          const what = codeKind(value);
          if (what !== undefined && node) report(node, what);
        };
        return {
          BinaryExpression(node) {
            if (equalityOperators.has(node.operator)) {
              reportCode(node.left);
              reportCode(node.right);
            }
            const lookup = unwrapped(node.right);
            if (node.operator === 'in' && lookup?.type === 'ObjectExpression') {
              for (const property of lookup.properties) {
                if (property.type !== 'Property') continue;
                if (!property.computed && property.key.type === 'Identifier')
                  reportCode(property.key, property.key.name);
                else reportCode(property.key);
              }
            }
            if (
              comparisonOperators.has(node.operator) &&
              ((statusRead(node.left) && httpStatus(node.right)) ||
                (statusRead(node.right) && httpStatus(node.left)))
            )
              report(node, 'an HTTP status value');
          },
          SwitchStatement(node) {
            const onStatus = statusRead(node.discriminant);
            for (const branch of node.cases) {
              if (branch.test === null) continue;
              reportCode(branch.test);
              if (onStatus && httpStatus(branch.test)) report(branch.test, 'an HTTP status value');
            }
          },
          CallExpression(node) {
            if (membershipCall(node)) for (const argument of node.arguments) reportCode(argument);
          },
          ArrayExpression(node) {
            for (const element of node.elements) reportCode(element);
          },
        };
      },
    },
  },
};

export default plugin;
