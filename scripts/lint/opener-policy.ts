import { basename } from 'node:path';
import {
  importedSourceFile,
  listedOwner,
  reasonedOwners,
  repositoryPath,
} from './owner-modules.ts';
import {
  firstOption,
  stringArray,
  type Context,
  type NodeOf,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import { binding, memberName, specifierName, staticString } from './scope-binding.ts';

const listenerOpeners: ReadonlySet<string> = new Set([
  'connectToLocalIpc',
  'createTlsLocalIpcClientProtocolListener',
  'startTlsLocalIpcTestListener',
  'startTlsLocalIpcTestListenerIn',
]);
const listenerModules: ReadonlySet<string> = new Set([
  'client-protocol-listener.ts',
  'tls-local-ipc-listener.ts',
]);

const webOpeners: ReadonlySet<string> = new Set(['createServer', 'get', 'request', 'Server']);
const systemOpeners: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['net', new Set(['connect', 'createConnection', 'createServer', 'Server', 'Socket', 'Stream'])],
  ['tls', new Set(['connect', 'createServer', 'Server', 'TLSSocket'])],
  ['http', webOpeners],
  ['https', webOpeners],
  ['dgram', new Set(['createSocket'])],
  ['http2', new Set(['connect', 'createSecureServer', 'createServer'])],
  ['ws', new Set(['WebSocket', 'WebSocketServer'])],
]);

const directoryMakers: ReadonlySet<string> = new Set([
  'mkdtemp',
  'mkdtempDisposable',
  'mkdtempDisposableSync',
  'mkdtempSync',
]);
const fileModules: ReadonlySet<string> = new Set(['fs', 'fs/promises']);
const ownedOpeners: ReadonlySet<string> = new Set([
  'apps/local-runtime/tests/fixtures/redesign/owned-local-ipc.ts',
  'tests/owned-resources.ts',
]);

const wholeModule: ReadonlySet<string> = new Set(['default', '*']);

const messages = {
  opener:
    'Found {{opener}}, which opens a listener, server or connection that stays open when the test fails before it closes it. Open it with openListener, openListenerAt, replaceListener or openClient from apps/local-runtime/tests/fixtures/redesign/owned-local-ipc.ts, or with openServer, openTlsServer, openConnection or owned from tests/owned-resources.ts. They register the close with the running test before they open anything, so it also runs after a failed check or a timeout. If this file has to open it itself, add the file to the opener-policy owners in .oxlintrc.json with its reason in a reviewed change. The unmoved list only gets shorter. A suppression comment is not the fix.',
  directory:
    'Found {{opener}} in a file that opens everything else through its owner. Make the directory with temporaryDirectory from tests/owned-resources.ts, which removes it when the test ends, also after a failed check or a timeout.',
};

type Specifier =
  | NodeOf<'ImportDeclaration'>['specifiers'][number]
  | NodeOf<'ExportNamedDeclaration'>['specifiers'][number];

function takenName(specifier: Specifier): string {
  if (specifier.type === 'ImportSpecifier') return specifierName(specifier.imported);
  if (specifier.type === 'ExportSpecifier') return specifierName(specifier.local);
  return specifier.type === 'ImportDefaultSpecifier' ? 'default' : '*';
}

const constructors: ReadonlySet<string> = new Set([
  'Server',
  'Socket',
  'Stream',
  'TLSSocket',
  'WebSocket',
  'WebSocketServer',
]);

const typeUses: ReadonlySet<unknown> = new Set([
  'TSTypeReference',
  'TSTypeQuery',
  'TSQualifiedName',
]);

function onlyRecognizesInstances(specifier: Specifier, sourceCode: SourceCode): boolean {
  if (specifier.type !== 'ImportSpecifier' || !constructors.has(takenName(specifier))) return false;
  const uses = (binding(specifier.local, sourceCode)?.references ?? []).filter(
    ({ identifier: { parent } }) => !typeUses.has(parent?.type),
  );
  return uses.every(
    ({ identifier: { parent } }) =>
      (parent?.type === 'BinaryExpression' && parent.operator === 'instanceof') ||
      (parent?.type === 'CallExpression' &&
        parent.callee.type === 'MemberExpression' &&
        memberName(parent.callee, sourceCode) === 'toBeInstanceOf'),
  );
}

const typeOnly = (specifier: Specifier): boolean =>
  (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') ||
  (specifier.type === 'ExportSpecifier' && specifier.exportKind === 'type');

const systemModule = (source: string): string => source.replace(/^node:/u, '');

function opens(source: string, name: string, importer: string): boolean {
  if (listenerOpeners.has(name)) return true;
  const system = systemOpeners.get(systemModule(source));
  if (system) return system.has(name) || wholeModule.has(name);
  const file = importedSourceFile(source, importer);
  return name === '*' && file !== undefined && listenerModules.has(basename(file));
}

const makesDirectory = (source: string, name: string): boolean =>
  fileModules.has(systemModule(source)) && (directoryMakers.has(name) || wholeModule.has(name));

function usesOwnedOpeners(context: Context): boolean {
  return context.sourceCode.ast.body.some((statement) => {
    if (statement.type !== 'ImportDeclaration') return false;
    const file = importedSourceFile(statement.source.value, context.filename);
    return file !== undefined && ownedOpeners.has(repositoryPath(file));
  });
}

const plugin: Plugin = {
  meta: { name: 'opener-policy' },
  rules: {
    owned: {
      meta: {
        type: 'problem',
        schema: [
          {
            type: 'object',
            properties: {
              owners: reasonedOwners,
              unmoved: { type: 'array', items: { type: 'string' }, uniqueItems: true },
            },
            additionalProperties: false,
          },
        ],
        messages,
      },
      create(context) {
        const options = firstOption(context);
        const path = repositoryPath(context.filename);
        if (
          listedOwner(options?.owners, context.filename) ||
          (stringArray(options?.unmoved) ?? []).includes(path)
        )
          return {};
        const ownsDirectories = usesOwnedOpeners(context);
        const check = (
          node: NodeOf<'ImportDeclaration' | 'ExportNamedDeclaration'>,
          source: string,
        ): void => {
          for (const specifier of node.specifiers) {
            if (typeOnly(specifier) || onlyRecognizesInstances(specifier, context.sourceCode))
              continue;
            const name = takenName(specifier);
            const opener = wholeModule.has(name) ? `all of ${source}` : name;
            if (opens(source, name, context.filename))
              context.report({ node: specifier, messageId: 'opener', data: { opener } });
            else if (ownsDirectories && makesDirectory(source, name))
              context.report({ node: specifier, messageId: 'directory', data: { opener } });
          }
        };
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') check(node, node.source.value);
          },
          ExportNamedDeclaration(node) {
            if (node.source && node.exportKind !== 'type') check(node, node.source.value);
          },
          ExportAllDeclaration(node) {
            const source = node.source.value;
            if (node.exportKind !== 'type' && opens(source, '*', context.filename))
              context.report({ node, messageId: 'opener', data: { opener: `all of ${source}` } });
          },
          NewExpression(node) {
            if (
              node.callee.type === 'Identifier' &&
              node.callee.name === 'WebSocket' &&
              !binding(node.callee, context.sourceCode)?.defs.length
            )
              context.report({ node, messageId: 'opener', data: { opener: 'WebSocket' } });
          },
          ImportExpression(node) {
            const source = staticString(node.source, context.sourceCode);
            if (typeof source === 'string' && opens(source, '*', context.filename))
              context.report({ node, messageId: 'opener', data: { opener: `all of ${source}` } });
          },
        };
      },
    },
  },
};

export default plugin;
