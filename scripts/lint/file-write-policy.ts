import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import {
  firstOption,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
  type Variable,
} from './plugin-api.ts';
import { binding, staticString, unwrapped } from './scope-binding.ts';

type FlagsKind = 'write' | 'read' | 'unknown';

const fileSystemModules: ReadonlySet<unknown> = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
]);
const writeFunctions: ReadonlySet<unknown> = new Set([
  'WriteStream',
  'appendFile',
  'appendFileSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'createWriteStream',
  'ftruncate',
  'ftruncateSync',
  'truncate',
  'truncateSync',
  'write',
  'writeFile',
  'writeFileSync',
  'writeSync',
  'writev',
  'writevSync',
]);
const openFunctions: ReadonlySet<unknown> = new Set(['open', 'openSync']);
const writeFlags: ReadonlySet<unknown> = new Set([
  'O_APPEND',
  'O_CREAT',
  'O_RDWR',
  'O_TRUNC',
  'O_WRONLY',
]);
const readFlags: ReadonlySet<unknown> = new Set([
  'O_CLOEXEC',
  'O_DIRECTORY',
  'O_NOATIME',
  'O_NOCTTY',
  'O_NOFOLLOW',
  'O_NONBLOCK',
  'O_RDONLY',
]);

const messages = {
  write:
    'Found a file write outside the state-file helper: {{what}}. Write a state file with replaceStateFile or createStateFile from @stendar/control/resources/state-file, which writes a temporary file in full, syncs it, renames or links it into place, syncs the directory, and says whether the replace happened. If this module writes an append-only log or a device, add it to the file-write-policy owners in .oxlintrc.json with its reason in a reviewed change. A suppression comment is not the fix.',
};

function memberName(node: {
  readonly computed: boolean;
  readonly property: Node;
}): string | undefined {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.property.type === 'Literal' && typeof node.property.value === 'string')
    return node.property.value;
  return undefined;
}

const declarationParents: ReadonlySet<string> = new Set([
  'MethodDefinition',
  'TSPropertySignature',
  'TSMethodSignature',
  'TSQualifiedName',
  'ImportSpecifier',
  'ImportDefaultSpecifier',
  'ImportNamespaceSpecifier',
  'ExportSpecifier',
  'LabeledStatement',
  'BreakStatement',
  'ContinueStatement',
]);

function valueReference(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.type === 'MemberExpression') return parent.object === node || parent.computed;
  if (parent.type === 'Property' || parent.type === 'PropertyDefinition')
    return parent.value === node || parent.computed;
  return !declarationParents.has(parent.type);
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

function moduleName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
): string | null | undefined {
  const current = unwrapped(node);
  if (current?.type === 'BinaryExpression' && current.operator === '+') {
    const left = moduleName(current.left, sourceCode);
    const right = moduleName(current.right, sourceCode);
    return typeof left === 'string' && typeof right === 'string' ? left + right : undefined;
  }
  return current ? staticString(current, sourceCode) : undefined;
}

function constInitializer(
  node: NodeOf<'Identifier'>,
  sourceCode: SourceCode,
): Node | null | undefined {
  const definition = binding(node, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator'
    ? definition.node.init
    : undefined;
}

function flagsKind(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): FlagsKind {
  const current = unwrapped(node);
  if (!current || visited.has(current)) return 'unknown';
  visited.add(current);
  if (current.type === 'Literal' && typeof current.value === 'string')
    return /[wa+]/u.test(current.value) ? 'write' : 'read';
  if (current.type === 'Literal' && current.value === 0) return 'read';
  if (current.type === 'TemplateLiteral' && current.expressions.length === 0)
    return /[wa+]/u.test(current.quasis[0]?.value.cooked ?? '') ? 'write' : 'read';
  if (current.type === 'BinaryExpression' && current.operator === '|') {
    const kinds = [
      flagsKind(current.left, sourceCode, visited),
      flagsKind(current.right, sourceCode, visited),
    ];
    if (kinds.includes('write')) return 'write';
    return kinds.includes('unknown') ? 'unknown' : 'read';
  }
  const name =
    current.type === 'Identifier'
      ? current.name
      : current.type === 'MemberExpression'
        ? memberName(current)
        : undefined;
  if (writeFlags.has(name)) return 'write';
  if (readFlags.has(name)) return 'read';
  if (current.type === 'Identifier') {
    const initializer = constInitializer(current, sourceCode);
    return initializer ? flagsKind(initializer, sourceCode, visited) : 'unknown';
  }
  return 'unknown';
}

const plugin: Plugin = {
  meta: { name: 'file-write-policy' },
  rules: {
    'state-file-helper': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const functions = new Map<Variable, string>();
        const namespaces = new Set<Variable>();
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'write', data: { what } });
        const fileSystemNamespace = (node: Node | null | undefined): boolean => {
          const current = unwrapped(node);
          if (current?.type === 'Identifier') {
            const variable = binding(current, sourceCode);
            return variable !== undefined && namespaces.has(variable);
          }
          return (
            current?.type === 'MemberExpression' &&
            memberName(current) === 'promises' &&
            fileSystemNamespace(current.object)
          );
        };
        const fileSystemFunction = (node: Node): string | undefined => {
          const current = unwrapped(node);
          if (current?.type === 'Identifier') {
            const variable = binding(current, sourceCode);
            return variable === undefined ? undefined : functions.get(variable);
          }
          if (current?.type === 'MemberExpression' && fileSystemNamespace(current.object))
            return memberName(current) ?? '(computed member)';
          return undefined;
        };
        const checkOpen = (
          node: Node,
          name: string,
          call: NodeOf<'CallExpression'> | undefined,
        ) => {
          const flags = call?.arguments[1];
          if (call === undefined) {
            report(node, `${name} passed as a value`);
            return;
          }
          if (flags === undefined) return;
          const kind = flagsKind(flags, sourceCode);
          if (kind === 'write') report(node, `${name} with write flags`);
          else if (kind === 'unknown') report(node, `${name} with flags this rule cannot read`);
        };
        const checkUse = (node: Node, name: string) => {
          if (writeFunctions.has(name)) {
            report(node, name);
            return;
          }
          if (!openFunctions.has(name)) return;
          const parent = node.parent;
          const call =
            parent?.type === 'CallExpression' && parent.callee === node ? parent : undefined;
          checkOpen(node, name, call);
        };
        return {
          ImportDeclaration(node) {
            if (!fileSystemModules.has(node.source.value)) return;
            for (const specifier of node.specifiers) {
              if (typeOnly(node, specifier)) continue;
              const [variable] = sourceCode.getDeclaredVariables(specifier);
              if (variable === undefined) continue;
              if (specifier.type === 'ImportSpecifier') {
                const imported =
                  specifier.imported.type === 'Identifier'
                    ? specifier.imported.name
                    : specifier.imported.value;
                if (imported === 'promises' || imported === 'default') namespaces.add(variable);
                else functions.set(variable, imported);
              } else namespaces.add(variable);
            }
          },
          ImportExpression(node) {
            const name = moduleName(node.source, sourceCode);
            if (fileSystemModules.has(name)) report(node, `an import of ${name}`);
          },
          TSImportEqualsDeclaration(node) {
            const reference = node.moduleReference;
            const name =
              reference.type === 'TSExternalModuleReference'
                ? moduleName(reference.expression, sourceCode)
                : undefined;
            if (fileSystemModules.has(name)) report(node, `a require of ${name}`);
          },
          ExportNamedDeclaration(node) {
            if (!node.source || !fileSystemModules.has(node.source.value)) return;
            for (const specifier of node.specifiers) {
              const local =
                specifier.local.type === 'Identifier'
                  ? specifier.local.name
                  : specifier.local.value;
              if (writeFunctions.has(local) || openFunctions.has(local) || local === 'promises')
                report(specifier, `a re-export of ${local}`);
            }
          },
          ExportAllDeclaration(node) {
            if (fileSystemModules.has(node.source.value))
              report(node, `a re-export of ${node.source.value}`);
          },
          VariableDeclarator(node) {
            if (!node.init || !fileSystemNamespace(node.init)) return;
            if (node.id.type === 'Identifier') {
              const [variable] = sourceCode.getDeclaredVariables(node);
              if (variable !== undefined) namespaces.add(variable);
              return;
            }
            if (node.id.type !== 'ObjectPattern') {
              report(node, 'a destructured file system module');
              return;
            }
            for (const property of node.id.properties) {
              const key =
                property.type === 'Property'
                  ? memberName({ computed: property.computed, property: property.key })
                  : undefined;
              const value = property.type === 'Property' ? unwrapped(property.value) : undefined;
              if (key === undefined || value?.type !== 'Identifier') {
                report(property, 'a destructured file system module');
                continue;
              }
              const variable = binding(value, sourceCode);
              if (variable === undefined) continue;
              if (key === 'promises') namespaces.add(variable);
              else functions.set(variable, key);
            }
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            const argument = node.arguments[0];
            const name = argument === undefined ? undefined : moduleName(argument, sourceCode);
            if (!fileSystemModules.has(name)) return;
            if (callee?.type === 'Identifier' && callee.name === 'require')
              report(node, `a require of ${name}`);
            else if (
              callee?.type === 'MemberExpression' &&
              memberName(callee) === 'getBuiltinModule'
            )
              report(node, `a getBuiltinModule of ${name}`);
          },
          'Identifier:exit'(node) {
            if (!valueReference(node)) return;
            const parent = node.parent;
            if (
              fileSystemNamespace(node) &&
              !(parent?.type === 'MemberExpression' && parent.object === node) &&
              !(parent?.type === 'VariableDeclarator' && parent.init === node)
            ) {
              report(node, 'the file system module passed as a value');
              return;
            }
            const name = fileSystemFunction(node);
            if (name !== undefined) checkUse(node, name);
          },
          'MemberExpression:exit'(node) {
            if (!fileSystemNamespace(node.object)) return;
            const name = memberName(node);
            if (name === undefined) report(node, 'a computed file system member');
            else checkUse(node, name);
          },
        };
      },
    },
  },
};

export default plugin;
