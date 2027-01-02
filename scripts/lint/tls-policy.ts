import { listedOwner, reasonedOwners, repositoryPath } from './owner-modules.ts';
import {
  firstOption,
  isJsonObject,
  type Context,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
  type Variable,
  type Visitor,
} from './plugin-api.ts';
import {
  binding,
  calleeName,
  globalIdentifier,
  memberName,
  moduleName,
  outermost,
  specifierName,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const httpsClients = new Set(['request', 'get', 'Agent', 'globalAgent']);
const tlsClients = new Set(['connect', 'TLSSocket']);
const http2Clients = new Set(['connect']);
const clientModules: ReadonlyMap<unknown, ReadonlySet<string>> = new Map([
  ['https', httpsClients],
  ['node:https', httpsClients],
  ['tls', tlsClients],
  ['node:tls', tlsClients],
  ['http2', http2Clients],
  ['node:http2', http2Clients],
  ['ws', new Set(['WebSocket', 'default'])],
]);
const checkSetting = 'rejectUnauthorized';
const checkNames: ReadonlySet<unknown> = new Set([checkSetting, 'checkServerIdentity']);
const globalClients = ['fetch', 'WebSocket', 'EventSource'];
const globalObjects = ['globalThis', 'global'];

const messages = {
  unverified:
    'Found {{what}}. A TLS connection verifies the certificate of the server. Import the client by name, call it directly, and write rejectUnauthorized: true in an object literal among its arguments, with no options spread after it that this rule cannot read. Write no other value for rejectUnauthorized and do not replace checkServerIdentity. Read a web page or file with webRequest from @stendar/control/resources/web-request. A suppression comment is not the fix.',
  otherClient:
    'Found {{what}}. Send a web request with webRequest from @stendar/control/resources/web-request, which verifies the certificate of the server, refuses redirects unless the caller allows them, and bounds the size and time of the answer. Open a socket with WebSocket from ws and rejectUnauthorized: true. A suppression comment is not the fix.',
};

const connections = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      declaration: { type: 'string', minLength: 1 },
      reason: { type: 'string', minLength: 1 },
    },
    required: ['path', 'declaration', 'reason'],
    additionalProperties: false,
  },
  uniqueItems: true,
} as const;

type Call = NodeOf<'CallExpression'>;

function outerDeclaration(node: Node): string | undefined {
  let name: string | undefined;
  for (let current: Node | null | undefined = node; current; current = current.parent)
    if (
      (current.type === 'VariableDeclarator' || current.type === 'FunctionDeclaration') &&
      current.id?.type === 'Identifier'
    )
      name = current.id.name;
  return name;
}

function listedConnection(context: Context): (call: Call) => boolean {
  const listed = firstOption(context)?.connections;
  const path = repositoryPath(context.filename);
  const entry = (Array.isArray(listed) ? listed : [])
    .filter(isJsonObject)
    .find((connection) => connection.path === path);
  let known: Call | undefined;
  return (call) => {
    if (entry !== undefined && outerDeclaration(call) === entry.declaration) known ??= call;
    return known === call;
  };
}

type ModuleUse = (node: Node, name: unknown, how: string) => void;

function moduleUses(sourceCode: SourceCode, use: ModuleUse): Visitor {
  return {
    ImportExpression(node) {
      use(node, moduleName(node.source, sourceCode), 'a dynamic import');
    },
    TSImportEqualsDeclaration(node) {
      const reference = node.moduleReference;
      if (reference.type === 'TSExternalModuleReference')
        use(node, moduleName(reference.expression, sourceCode), 'a require');
    },
    ExportAllDeclaration(node) {
      use(node, node.source.value, 'a re-export');
    },
    CallExpression(node) {
      const argument = node.arguments[0];
      const callee = calleeName(node.callee, sourceCode);
      if (argument !== undefined && (callee === 'require' || callee === 'getBuiltinModule'))
        use(node, moduleName(argument, sourceCode), `a ${callee}`);
    },
  };
}

function typeOnly(
  declaration: NodeOf<'ImportDeclaration'>,
  specifier: NodeOf<'ImportDeclaration'>['specifiers'][number],
): boolean {
  return (
    declaration.importKind === 'type' ||
    (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')
  );
}

function literalObject(node: Node | null | undefined): boolean {
  const current = unwrapped(node);
  if (current?.type === 'ConditionalExpression')
    return literalObject(current.consequent) && literalObject(current.alternate);
  return (
    current?.type === 'ObjectExpression' &&
    current.properties.every(
      (property) => property.type === 'Property' || literalObject(property.argument),
    )
  );
}

function setsCheck(node: Node, sourceCode: SourceCode): boolean {
  const current = unwrapped(node);
  if (current?.type !== 'ObjectExpression') return false;
  const index = current.properties.findLastIndex(
    (property) =>
      property.type === 'Property' &&
      (property.computed
        ? moduleName(property.key, sourceCode)
        : property.key.type === 'Identifier'
          ? property.key.name
          : moduleName(property.key, sourceCode)) === checkSetting,
  );
  return (
    index !== -1 &&
    current.properties
      .slice(index + 1)
      .every((property) => property.type === 'Property' || literalObject(property.argument))
  );
}

function verifiedUse(node: Node, sourceCode: SourceCode): boolean {
  const used = outermost(node);
  const parent = used.parent;
  if (parent?.type === 'MemberExpression') return parent.object === used;
  if (parent?.type === 'BinaryExpression') return parent.operator === 'instanceof';
  return (
    (parent?.type === 'CallExpression' || parent?.type === 'NewExpression') &&
    parent.callee === used &&
    parent.arguments.some((argument) => setsCheck(argument, sourceCode))
  );
}

function allowedCheckName(node: Node): boolean {
  const parent = node.parent;
  if (parent?.type === 'TSPropertySignature') return true;
  if (parent?.type !== 'Property' || parent.key !== node) return false;
  const value = unwrapped(parent.value);
  const name = node.type === 'Identifier' ? node.name : checkSetting;
  return name === checkSetting && value?.type === 'Literal' && value.value === true;
}

function callWithoutCheck(name: Node): Call | undefined {
  const property = name.parent;
  if (property?.type !== 'Property' || property.key !== name || property.computed) return undefined;
  const value = unwrapped(property.value);
  const options = property.parent;
  const call = options?.parent;
  return value?.type === 'Literal' &&
    value.value === false &&
    call?.type === 'CallExpression' &&
    call.arguments.some((argument) => argument === options)
    ? call
    : undefined;
}

const plugin: Plugin = {
  meta: { name: 'tls-policy' },
  rules: {
    'verified-connections': {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: { owners: reasonedOwners, connections },
            additionalProperties: false,
          },
        ],
        messages,
      },
      create(context) {
        const namesSettings = listedOwner(firstOption(context)?.owners, context.filename);
        const listed = listedConnection(context);
        const sourceCode = context.sourceCode;
        const clients = new Map<Variable, string>();
        const clientOf = (node: Node | null | undefined) => {
          const variable = node?.type === 'Identifier' ? binding(node, sourceCode) : undefined;
          return variable === undefined ? undefined : clients.get(variable);
        };
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'unverified', data: { what } });
        const reportName = (node: Node, name: unknown) => {
          if (namesSettings || !checkNames.has(name) || allowedCheckName(node)) return;
          const call = name === checkSetting ? callWithoutCheck(node) : undefined;
          if (call === undefined || clientOf(unwrapped(call.callee)) === undefined || !listed(call))
            report(
              node,
              `the name ${String(name)} in a place where it is not rejectUnauthorized: true`,
            );
        };
        return {
          ...moduleUses(sourceCode, (node, name, how) => {
            if (clientModules.has(name)) report(node, `${how} of ${String(name)}`);
          }),
          ImportDeclaration(node) {
            const names = clientModules.get(node.source.value);
            if (names === undefined) return;
            for (const specifier of node.specifiers) {
              if (typeOnly(node, specifier)) continue;
              const imported =
                specifier.type === 'ImportSpecifier'
                  ? specifierName(specifier.imported)
                  : specifier.type === 'ImportDefaultSpecifier'
                    ? 'default'
                    : '*';
              const [variable] = sourceCode.getDeclaredVariables(specifier);
              if (imported === '*' || (imported === 'default' && !names.has('default')))
                report(specifier, `an import of the whole module ${node.source.value}`);
              else if (names.has(imported) && variable !== undefined)
                clients.set(variable, `${imported} of ${node.source.value}`);
            }
          },
          ExportNamedDeclaration(node) {
            const names = clientModules.get(node.source?.value);
            for (const specifier of node.specifiers) {
              const name = specifierName(specifier.local);
              if (names?.has(name) === true || (names !== undefined && name === 'default'))
                report(specifier, `a re-export of ${name}`);
            }
          },
          Literal(node) {
            reportName(node, node.value);
          },
          TemplateLiteral(node) {
            reportName(node, moduleName(node, sourceCode));
          },
          'Identifier:exit'(node) {
            reportName(node, node.name);
            if (!valueReference(node)) return;
            const client = clientOf(node);
            if (client !== undefined && !verifiedUse(node, sourceCode))
              report(node, `a use of ${client} without rejectUnauthorized: true`);
          },
        };
      },
    },
    'one-web-request-owner': {
      meta: {
        type: 'problem',
        schema: [{ type: 'object', properties: { connections }, additionalProperties: false }],
        messages,
      },
      create(context) {
        const listed = listedConnection(context);
        const sourceCode = context.sourceCode;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'otherClient', data: { what } });
        const reportModule: ModuleUse = (node, name, how) => {
          if (name === 'undici') report(node, `${how} of undici`);
        };
        return {
          ...moduleUses(sourceCode, reportModule),
          ImportDeclaration(node) {
            if (node.importKind !== 'type') reportModule(node, node.source.value, 'an import');
          },
          ExportNamedDeclaration(node) {
            reportModule(node, node.source?.value, 'a re-export');
          },
          Identifier(node) {
            if (!valueReference(node) || !globalIdentifier(node, globalClients, sourceCode)) return;
            const call = node.parent;
            if (call?.type !== 'CallExpression' || call.callee !== node || !listed(call))
              report(node, `the global ${node.name}`);
          },
          MemberExpression(node) {
            const name = memberName(node, sourceCode);
            if (
              typeof name === 'string' &&
              globalClients.includes(name) &&
              globalIdentifier(unwrapped(node.object), globalObjects, sourceCode)
            )
              report(node, `the global ${name}`);
          },
          VariableDeclarator(node) {
            if (
              node.id.type === 'ObjectPattern' &&
              globalIdentifier(unwrapped(node.init), globalObjects, sourceCode)
            )
              report(node, 'a destructured global object');
          },
        };
      },
    },
  },
};

export default plugin;
