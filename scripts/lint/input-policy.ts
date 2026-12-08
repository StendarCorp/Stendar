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
  type Definition,
  type JsonValue,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
  type Visitor,
} from './plugin-api.ts';
import { binding, nameOrValue, staticString, unwrapped } from './scope-binding.ts';

interface Specifier {
  readonly node: Node;
  readonly name: string | undefined;
}

type CheckModule = (source: Node | null | undefined, specifiers: readonly Specifier[]) => void;

type ImportFix =
  | { readonly kind: 'primitive' }
  | { readonly kind: 'reserved'; readonly instead: string };

interface RestrictedImport {
  readonly from: string;
  readonly names: readonly string[];
  readonly importers: readonly string[];
  readonly fix: ImportFix;
}

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const readlineModules: ReadonlySet<unknown> = new Set([
  'readline',
  'node:readline',
  'readline/promises',
  'node:readline/promises',
]);
const terminalModules: ReadonlySet<unknown> = new Set(['tty', 'node:tty']);
const globalObjects: ReadonlySet<string> = new Set(['globalThis', 'global']);
const controllingTerminalPath = '/dev/tty';
const fsModules: ReadonlySet<unknown> = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
]);
const wholeFileReads: ReadonlySet<unknown> = new Set(['readFile', 'readFileSync']);
const descriptorStreams: ReadonlySet<unknown> = new Set([
  'createReadStream',
  'ReadStream',
  'Socket',
  'createConnection',
  'connect',
]);
const descriptorReads: ReadonlySet<unknown> = new Set([
  'read',
  'readSync',
  'readv',
  'readvSync',
  'fstat',
  'fstatSync',
]);

function descriptorPath(value: string): boolean {
  return (
    value === '/dev/stdin' ||
    value.startsWith('/dev/fd/') ||
    value.startsWith('/proc/self/fd') ||
    value === '/dev/fd'
  );
}

function memberName(
  node: NodeOf<'MemberExpression'>,
  sourceCode: SourceCode,
): string | null | undefined {
  return node.computed ? staticString(node.property, sourceCode) : node.property.name;
}

function calleeName(callee: Node, sourceCode: SourceCode): string | null | undefined {
  const current = unwrapped(callee);
  if (current?.type === 'Identifier') return current.name;
  return current?.type === 'MemberExpression' ? memberName(current, sourceCode) : undefined;
}

function moduleExportName(node: NodeOf<'ImportSpecifier'>['imported']): string {
  return node.type === 'Identifier' ? node.name : node.value;
}

function propertyKeyName(property: NodeOf<'Property'>, sourceCode: SourceCode): unknown {
  return property.computed ? staticString(property.key, sourceCode) : nameOrValue(property.key);
}

function bareRequire(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): node is NodeOf<'CallExpression'> {
  if (node?.type !== 'CallExpression') return false;
  const callee = unwrapped(node.callee);
  return (
    callee?.type === 'Identifier' &&
    callee.name === 'require' &&
    !binding(callee, sourceCode)?.defs.length
  );
}

function requiredModule(node: Node, sourceCode: SourceCode): string | null | undefined {
  return bareRequire(node, sourceCode) ? staticString(node.arguments[0], sourceCode) : undefined;
}

function globalIdentifier(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  names: ReadonlySet<string>,
): boolean {
  return (
    node?.type === 'Identifier' && names.has(node.name) && !binding(node, sourceCode)?.defs.length
  );
}

function destructuredFrom(definition: Definition, sourceCode: SourceCode, visited: Set<Node>) {
  if (definition.node.type !== 'VariableDeclarator') return undefined;
  const pattern = definition.node.id;
  if (pattern?.type !== 'ObjectPattern') return undefined;
  for (const property of pattern.properties) {
    if (property.type === 'Property' && property.value === definition.name)
      return {
        key: propertyKeyName(property, sourceCode),
        object: definition.node.init,
        visited,
      };
  }
  return undefined;
}

function processObject(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return false;
  visited.add(current);
  if (current.type === 'MemberExpression')
    return (
      memberName(current, sourceCode) === 'process' &&
      globalIdentifier(unwrapped(current.object), sourceCode, globalObjects)
    );
  if (current.type === 'CallExpression')
    return processModules.has(requiredModule(current, sourceCode));
  if (current.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (!definition) return current.name === 'process';
  if (definition.type === 'ImportBinding')
    return (
      definition.parent?.type === 'ImportDeclaration' &&
      processModules.has(definition.parent.source.value) &&
      ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(definition.node.type)
    );
  if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') return false;
  if (definition.node.id.type === 'Identifier')
    return processObject(definition.node.init, sourceCode, visited);
  const destructured = destructuredFrom(definition, sourceCode, visited);
  return (
    destructured?.key === 'process' &&
    globalIdentifier(unwrapped(destructured.object), sourceCode, globalObjects)
  );
}

function importedFile(specifier: unknown, filename: string): string | undefined {
  const file = importedSourceFile(specifier, filename);
  return file === undefined ? undefined : repositoryPath(file);
}

function leadingText(node: Node): string | null | undefined {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
  return node.type === 'TemplateLiteral' ? node.quasis[0]?.value.cooked : undefined;
}

const restrictedImportsSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      from: { type: 'string' },
      names: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
      importers: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      instead: { type: 'string', minLength: 1 },
    },
    required: ['from', 'names', 'importers'],
    additionalProperties: false,
  },
};

const schema = [
  {
    ...ownerModulesSchema[0],
    properties: { ...ownerModulesSchema[0].properties, restrictedImports: restrictedImportsSchema },
  },
];

function restrictedImports(value: JsonValue | undefined): readonly RestrictedImport[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isJsonObject(item)) return [];
    const names = stringArray(item.names);
    const importers = stringArray(item.importers);
    const fix: ImportFix =
      typeof item.instead === 'string'
        ? { kind: 'reserved', instead: item.instead }
        : { kind: 'primitive' };
    return typeof item.from === 'string' && names !== undefined && importers !== undefined
      ? [{ from: item.from, names, importers, fix }]
      : [];
  });
}

function restrictedImportCheck(context: Context): CheckModule {
  const importer = repositoryPath(context.filename);
  const restrictions = restrictedImports(firstOption(context)?.restrictedImports);
  return (source, specifiers) => {
    const target = importedFile(staticString(source, context.sourceCode), context.filename);
    const applying = restrictions.filter(
      (restriction) => restriction.from === target && !restriction.importers.includes(importer),
    );
    if (applying.length === 0) return;
    for (const { node, name } of specifiers) {
      if (name === undefined) {
        context.report({ node, messageId: 'wholeModule' });
        continue;
      }
      const restriction = applying.find((candidate) => candidate.names.includes(name));
      if (restriction === undefined) continue;
      const importers =
        restriction.importers.length === 0
          ? 'no module outside secret-input.ts'
          : `only ${restriction.importers.join(', ')}`;
      switch (restriction.fix.kind) {
        case 'primitive':
          context.report({ node, messageId: 'primitive', data: { name, importers } });
          break;
        case 'reserved':
          context.report({
            node,
            messageId: 'reserved',
            data: {
              name,
              owners: restriction.importers.join(', '),
              instead: restriction.fix.instead,
            },
          });
          break;
      }
    }
  };
}

function valueSpecifiers(
  node: NodeOf<'ImportDeclaration' | 'ExportNamedDeclaration'>,
): readonly Specifier[] {
  const specifiers: readonly (
    | NodeOf<'ImportDeclaration'>['specifiers'][number]
    | NodeOf<'ExportSpecifier'>
  )[] = node.specifiers;
  return specifiers
    .filter((specifier) => !('importKind' in specifier) || specifier.importKind !== 'type')
    .map((specifier) => ({
      node: specifier,
      name:
        specifier.type === 'ImportSpecifier'
          ? moduleExportName(specifier.imported)
          : specifier.type === 'ExportSpecifier'
            ? moduleExportName(specifier.local)
            : undefined,
    }));
}

function moduleVisitors(sourceCode: SourceCode, check: CheckModule) {
  return {
    ImportDeclaration(node) {
      if (node.importKind === 'type') return;
      const specifiers = valueSpecifiers(node);
      if (node.specifiers.length > 0 && specifiers.length === 0) return;
      check(node.source, specifiers);
    },
    ExportNamedDeclaration(node) {
      if (node.exportKind !== 'type' && node.source) check(node.source, valueSpecifiers(node));
    },
    ExportAllDeclaration(node) {
      if (node.exportKind !== 'type') check(node.source, [{ node, name: undefined }]);
    },
    ImportExpression(node) {
      check(node.source, [{ node, name: undefined }]);
    },
    TSImportEqualsDeclaration(node) {
      if (node.importKind !== 'type' && node.moduleReference.type === 'TSExternalModuleReference')
        check(node.moduleReference.expression, [{ node, name: undefined }]);
    },
    CallExpression(node) {
      if (bareRequire(node, sourceCode)) check(node.arguments[0], [{ node, name: undefined }]);
    },
  } satisfies Visitor;
}

const listenerRemovals: ReadonlySet<unknown> = new Set([
  'off',
  'removeListener',
  'removeAllListeners',
]);
const terminalReadRelease = 'pauseOnceNoReaderRemains';
const functionTypes: ReadonlySet<unknown> = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

type FunctionNode = NodeOf<
  'FunctionDeclaration' | 'FunctionExpression' | 'ArrowFunctionExpression'
>;

function functionNode(node: Node): node is FunctionNode {
  return functionTypes.has(node.type);
}

function callExpression(value: object): value is NodeOf<'CallExpression'> {
  return 'type' in value && value.type === 'CallExpression';
}

function endedTerminalRead(
  node: NodeOf<'CallExpression'>,
  sourceCode: SourceCode,
): string | undefined {
  const name = calleeName(node.callee, sourceCode);
  if (name === 'iterator') return 'a stream iterator';
  if (name === 'once' && staticString(node.arguments[0], sourceCode) === 'readable')
    return 'a one-time readable listener';
  if (!listenerRemovals.has(name)) return undefined;
  if (name === 'removeAllListeners' && node.arguments.length === 0)
    return 'a removed readable listener';
  return staticString(node.arguments[0], sourceCode) === 'readable'
    ? 'a removed readable listener'
    : undefined;
}

const bufferedReader = 'readEveryBufferedByte';

function enclosingFunction(node: Node): FunctionNode | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (functionNode(current)) return current;
  }
  return undefined;
}

const startOf = (node: Node): number => node.start;

function releaseCall(node: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean {
  const callee = unwrapped(node.callee);
  return (
    callee?.type === 'Identifier' &&
    callee.name === terminalReadRelease &&
    Boolean(binding(callee, sourceCode)?.defs.length)
  );
}

function releasedAfter(node: unknown, after: number, sourceCode: SourceCode): boolean {
  if (node === null || typeof node !== 'object') return false;
  if ('type' in node && functionTypes.has(node.type)) return false;
  if (callExpression(node) && startOf(node) > after && releaseCall(node, sourceCode)) return true;
  return Object.entries(node).some(
    ([key, value]: [string, unknown]) =>
      key !== 'parent' &&
      (Array.isArray(value)
        ? value.some((item) => releasedAfter(item, after, sourceCode))
        : releasedAfter(value, after, sourceCode)),
  );
}

const openCountedRepeat = /(?<!\\)(?:\\\\)*(\{\d+,\})/;

function literalText(node: NodeOf<'Literal'>): string | undefined {
  if ('regex' in node && node.regex !== undefined && node.regex !== null) return node.regex.pattern;
  return typeof node.value === 'string' ? node.value : undefined;
}

function templateText(node: NodeOf<'TemplateLiteral'>): string {
  const raw = node.parent?.type === 'TaggedTemplateExpression';
  return node.quasis
    .map((quasi) => (raw ? quasi.value.raw : (quasi.value.cooked ?? quasi.value.raw)))
    .join('0');
}

function concatenation(node: Node | null | undefined): node is NodeOf<'BinaryExpression'> {
  return node?.type === 'BinaryExpression' && node.operator === '+';
}

function concatenatedText(node: NodeOf<'BinaryExpression'>): string {
  const parts: string[] = [];
  const pending: Node[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    if (concatenation(current)) {
      pending.push(current.right, current.left);
    } else if (current.type === 'Literal' && typeof current.value === 'string') {
      parts.push(current.value);
    } else if (current.type === 'TemplateLiteral') {
      parts.push(templateText(current));
    } else {
      parts.push('0');
    }
  }
  return parts.join('');
}

const reservedMessage =
  'Found an import of {{name}} from interfaces/cli/src/integration/secret-input.ts, which only {{owners}} may import. {{instead}}; a suppression comment is not the fix.';

const wholeModuleMessage =
  'Found a whole-module import of interfaces/cli/src/integration/secret-input.ts. Import only the named helpers you use, so the lint can check each one; a suppression comment is not the fix.';

const plugin: Plugin = {
  meta: { name: 'input-policy' },
  rules: {
    'bounded-regex-repeat': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          open: 'Found the open-ended counted repeat {{repeat}} in a regular expression or in text that can become one. On a long run of matching text, V8 overflows its regular expression stack and throws. Write it as a fixed count followed by a star, such as [a-z]{8}[a-z]*; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const check = (node: Node, source: string | undefined): void => {
          const repeat = source === undefined ? undefined : openCountedRepeat.exec(source)?.[1];
          if (repeat !== undefined) context.report({ node, messageId: 'open', data: { repeat } });
        };
        return {
          Literal(node) {
            check(node, literalText(node));
          },
          TemplateLiteral(node) {
            check(node, templateText(node));
          },
          BinaryExpression(node) {
            if (concatenation(node) && !concatenation(node.parent)) {
              check(node, concatenatedText(node));
            }
          },
        };
      },
    },
    'terminal-through-helper': {
      meta: {
        type: 'problem',
        schema,
        messages: {
          direct:
            'Found {{what}} outside the shared terminal helpers. Ask a person through askConsent or askProtectedLine in interfaces/cli/src/integration/consent-prompt.ts. Those helpers check that the terms fit the terminal and drain typed-ahead input. The process terminal and /dev/tty are opened only in interfaces/cli/src/integration/secret-input.ts. Move the read into the helper or call the helper; a suppression comment is not the fix.',
          primitive:
            'Found an import of {{name}} from interfaces/cli/src/integration/secret-input.ts. It is a raw terminal primitive for {{importers}}. Ask a person through askConsent or askProtectedLine in interfaces/cli/src/integration/consent-prompt.ts instead; a suppression comment is not the fix.',
          reserved: reservedMessage,
          wholeModule: wholeModuleMessage,
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const sourceCode = context.sourceCode;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'direct', data: { what } });
        const checkRestricted = restrictedImportCheck(context);
        const checkModule: CheckModule = (source, specifiers) => {
          checkRestricted(source, specifiers);
          const name = staticString(source, sourceCode);
          if (readlineModules.has(name) && source) report(source, 'a readline import');
          if (terminalModules.has(name)) {
            for (const specifier of specifiers) {
              if (specifier.name === undefined || specifier.name === 'ReadStream')
                report(specifier.node, 'a tty ReadStream import');
            }
          }
          if (processModules.has(name)) {
            for (const specifier of specifiers) {
              if (specifier.name === 'stdin') report(specifier.node, 'a process.stdin read');
            }
          }
        };
        const checkDestructure = (
          pattern: Node | null | undefined,
          value: Node | null | undefined,
          fromProcess = processObject(value, sourceCode),
        ): void => {
          if (pattern?.type !== 'ObjectPattern') return;
          const fromGlobal = globalIdentifier(unwrapped(value), sourceCode, globalObjects);
          for (const property of pattern.properties) {
            if (property.type !== 'Property') continue;
            const name = propertyKeyName(property, sourceCode);
            if (fromProcess && name === 'stdin') report(property, 'a process.stdin read');
            if (name === 'setRawMode') report(property, 'a setRawMode access');
            if (fromGlobal && name === 'process' && property.value.type === 'ObjectPattern')
              checkDestructure(property.value, undefined, true);
          }
        };
        const checkPath = (node: Node) => {
          if (leadingText(node) === controllingTerminalPath) report(node, 'an open of /dev/tty');
        };
        return {
          ...moduleVisitors(sourceCode, checkModule),
          Literal: checkPath,
          TemplateLiteral: checkPath,
          MemberExpression(node) {
            const name = memberName(node, sourceCode);
            if (name === 'setRawMode') report(node, 'a setRawMode access');
            if (name === 'stdin' && processObject(node.object, sourceCode))
              report(node, 'a process.stdin read');
          },
          VariableDeclarator(node) {
            checkDestructure(node.id, node.init);
          },
          AssignmentExpression(node) {
            checkDestructure(node.left, node.right);
          },
        };
      },
    },
    'terminal-reads-released': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unreleased:
            'Found {{what}} in a function that does not call pauseOnceNoReaderRemains. A terminal keeps reading after its last reader leaves, so the command cannot exit until a key is pressed. Call pauseOnceNoReaderRemains(stream) later in the same function, not in a callback inside it; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const check = (node: Node, what: string) => {
          const scope = enclosingFunction(node);
          if (scope !== undefined && releasedAfter(scope.body, startOf(node), sourceCode)) return;
          context.report({ node, messageId: 'unreleased', data: { what } });
        };
        return {
          CallExpression(node) {
            const what = endedTerminalRead(node, sourceCode);
            if (what !== undefined) check(node, what);
          },
          ForOfStatement(node) {
            if (node.await) check(node, 'a stream iterator');
          },
        };
      },
    },
    'whole-buffer-reads': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          unwiped:
            'Found a read() call outside readEveryBufferedByte. Since Node 26, a stream read() with no size returns one buffered chunk and leaves the bytes after it in the stream, and read(size) joins the buffered chunks into a new buffer and leaves the original chunks unwiped. Only read(0), which takes no bytes, may run elsewhere. Read with readEveryBufferedByte(stream) in interfaces/cli/src/integration/secret-input.ts, which wipes every chunk it takes; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const zeroSize = (node: NodeOf<'CallExpression'>): boolean => {
          const [size, ...rest] = node.arguments;
          return rest.length === 0 && size?.type === 'Literal' && size.value === 0;
        };
        const insideReader = (node: Node): boolean => {
          const scope = enclosingFunction(node);
          if (scope === undefined) return false;
          const holder = scope.parent;
          return (
            holder?.type === 'VariableDeclarator' &&
            holder.id.type === 'Identifier' &&
            holder.id.name === bufferedReader
          );
        };
        return {
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            if (
              callee?.type === 'MemberExpression' &&
              memberName(callee, sourceCode) === 'read' &&
              !zeroSize(node) &&
              !insideReader(node)
            ) {
              context.report({ node, messageId: 'unwiped' });
            }
          },
        };
      },
    },
    'secret-through-reader': {
      meta: {
        type: 'problem',
        schema,
        messages: {
          direct:
            'Found {{what}} outside the shared secret reader. Read a passphrase, key or token with readCommandSecret in interfaces/cli/src/integration/secret-input.ts, or through the runtime readFileDescriptor port, which checks the descriptor; then wipe every copy you make. Move the read into the reader or call the reader; a suppression comment is not the fix.',
          primitive:
            'Found an import of {{name}} from interfaces/cli/src/integration/secret-input.ts. It is a low-level secret-reading primitive for {{importers}}. Read the secret with readCommandSecret instead; a suppression comment is not the fix.',
          reserved: reservedMessage,
          wholeModule: wholeModuleMessage,
        },
      },
      create(context) {
        if (ownedByConfiguredModule(context)) return {};
        const sourceCode = context.sourceCode;
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'direct', data: { what } });
        const checkRestricted = restrictedImportCheck(context);
        const fsObject = (
          node: Node | null | undefined,
          visited: Set<Node> = new Set(),
        ): boolean => {
          const current = unwrapped(node);
          if (!current || visited.has(current)) return false;
          visited.add(current);
          if (current.type === 'CallExpression')
            return fsModules.has(requiredModule(current, sourceCode));
          if (current.type !== 'Identifier') return false;
          const definition = binding(current, sourceCode)?.defs[0];
          if (definition?.type === 'ImportBinding')
            return (
              definition.parent?.type === 'ImportDeclaration' &&
              fsModules.has(definition.parent.source.value) &&
              ['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(definition.node.type)
            );
          return (
            definition?.type === 'Variable' &&
            definition.node.type === 'VariableDeclarator' &&
            definition.node.id.type === 'Identifier' &&
            fsObject(definition.node.init, visited)
          );
        };
        const checkModule: CheckModule = (source, specifiers) => {
          checkRestricted(source, specifiers);
          if (!fsModules.has(staticString(source, sourceCode))) return;
          for (const { node, name } of specifiers) {
            if (descriptorReads.has(name)) report(node, `a descriptor read with ${name}`);
          }
        };
        const checkPath = (node: Node) => {
          const text = leadingText(node);
          if (text !== undefined && text !== null && descriptorPath(text))
            report(node, `a read of ${text}`);
        };
        const checkDescriptorOption = (node: NodeOf<'CallExpression' | 'NewExpression'>) => {
          if (!descriptorStreams.has(calleeName(node.callee, sourceCode))) return;
          for (const argument of node.arguments) {
            const options = unwrapped(argument);
            if (
              options?.type === 'ObjectExpression' &&
              options.properties.some(
                (property) =>
                  property.type === 'Property' && propertyKeyName(property, sourceCode) === 'fd',
              )
            )
              report(node, 'a stream over a descriptor');
          }
        };
        const visitors = moduleVisitors(sourceCode, checkModule);
        return {
          ...visitors,
          CallExpression(node) {
            visitors.CallExpression(node);
            checkDescriptorOption(node);
            const target = unwrapped(node.arguments[0]);
            if (
              wholeFileReads.has(calleeName(node.callee, sourceCode)) &&
              target?.type === 'Literal' &&
              typeof target.value === 'number'
            )
              report(node, 'a read of a numbered descriptor');
          },
          NewExpression: checkDescriptorOption,
          Literal: checkPath,
          TemplateLiteral: checkPath,
          MemberExpression(node) {
            const name = memberName(node, sourceCode);
            if (descriptorReads.has(name) && fsObject(node.object))
              report(node, `a descriptor read with ${name}`);
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'ObjectPattern' || !fsObject(node.init)) return;
            for (const property of node.id.properties) {
              const name =
                property.type === 'Property' ? propertyKeyName(property, sourceCode) : undefined;
              if (typeof name === 'string' && descriptorReads.has(name))
                report(property, `a descriptor read with ${name}`);
            }
          },
        };
      },
    },
  },
};

export default plugin;
