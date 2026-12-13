import { listedOwner, reasonedOwners } from './owner-modules.ts';
import {
  firstOption,
  type Node,
  type Plugin,
  type SourceCode,
  type Visitor,
} from './plugin-api.ts';
import {
  calleeName,
  globalIdentifier,
  memberName,
  moduleName,
  outermost,
  specifierName,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const locationMessages = {
  moduleLocation:
    'Found {{what}}. The release ships one executable, bin/stendar, that holds every shipped module in one bundle, so a module has no path of its own there: import.meta.url is the executable, import.meta.dirname is its bin directory, and no shipped file sits beside it. Read a packaged text or a native addon through @stendar/control/resources/packaged, which reads the release assets in the executable, directly or through the module this configuration names as the owner of the files that ship beside the modules of its own package. A suppression comment is not the fix.',
  guardLocation:
    'Found {{what}} in a module that may read import.meta.url only to tell whether node ran it directly. Keep the guard to that comparison and take every other module location from @stendar/control/resources/packaged. A suppression comment is not the fix.',
};

const databaseMessages = {
  databaseImport:
    'Found an import of {{module}} outside the module that opens a database. Its default binding lookup needs the loading module’s directory, which the release executable does not have, so it fails to find better_sqlite3.node there. Open the database with openSqliteConnection from apps/local-runtime/src/adapters/sqlite-connection.ts, which passes the addon path that @stendar/control/resources/packaged resolves. A suppression comment is not the fix.',
};

const seaMessages = {
  seaRead:
    'Found {{what}} outside the module that reads the packaged resources. One module tells a release executable from a build that ships files, so every other module asks it instead of asking node:sea again and reaching the assets on its own. Take the program layout, a packaged text or a native addon path from @stendar/control/resources/packaged. A suppression comment is not the fix.',
};

const moduleLocationSchema = {
  type: 'object',
  properties: { owners: reasonedOwners, guards: reasonedOwners },
  additionalProperties: false,
} as const;

const databaseSchema = {
  type: 'object',
  properties: { owners: reasonedOwners },
  additionalProperties: false,
} as const;

const seaSchema = {
  type: 'object',
  properties: { owners: reasonedOwners },
  additionalProperties: false,
} as const;

const metaLocations: ReadonlySet<unknown> = new Set(['url', 'dirname', 'filename', 'resolve']);
const loaderModules: ReadonlySet<unknown> = new Set(['module', 'node:module']);
const seaModules: ReadonlySet<unknown> = new Set(['sea', 'node:sea']);
const databaseModule = 'better-sqlite3-multiple-ciphers';
const databaseModules: ReadonlySet<unknown> = new Set([databaseModule]);

const importMeta = (node: Node | null | undefined): boolean => {
  const current = unwrapped(node);
  return (
    current?.type === 'MetaProperty' &&
    current.meta.name === 'import' &&
    current.property.name === 'meta'
  );
};

type Report = (node: Node, what: string) => void;

function moduleReferences(
  modules: ReadonlySet<unknown>,
  sourceCode: SourceCode,
  report: Report,
): Visitor {
  return {
    ImportDeclaration(node) {
      if (!modules.has(node.source.value) || node.importKind === 'type') return;
      const bindings = node.specifiers.filter(
        (specifier) => !(specifier.type === 'ImportSpecifier' && specifier.importKind === 'type'),
      );
      if (bindings.length === 0) {
        report(node, `an import of ${String(node.source.value)}`);
        return;
      }
      for (const specifier of bindings) {
        if (specifier.type === 'ImportDefaultSpecifier')
          report(specifier, `the default export of ${String(node.source.value)}`);
        else if (specifier.type === 'ImportNamespaceSpecifier')
          report(specifier, `every export of ${String(node.source.value)}`);
        else report(specifier, `an import of ${specifierName(specifier.imported)}`);
      }
    },
    ImportExpression(node) {
      const name = moduleName(node.source, sourceCode);
      if (modules.has(name)) report(node, `a dynamic import of ${String(name)}`);
    },
    ExportAllDeclaration(node) {
      if (modules.has(node.source.value))
        report(node, `a re-export of ${String(node.source.value)}`);
    },
    ExportNamedDeclaration(node) {
      if (modules.has(node.source?.value))
        report(node, `a re-export of ${String(node.source?.value)}`);
    },
    TSImportEqualsDeclaration(node) {
      const reference = node.moduleReference;
      if (reference.type !== 'TSExternalModuleReference') return;
      const name = moduleName(reference.expression, sourceCode);
      if (modules.has(name)) report(node, `a require of ${String(name)}`);
    },
    CallExpression(node) {
      const argument = node.arguments[0];
      const name = argument === undefined ? undefined : moduleName(argument, sourceCode);
      if (!modules.has(name)) return;
      const callee = calleeName(node.callee, sourceCode);
      if (callee === 'getBuiltinModule') report(node, `a getBuiltinModule of ${String(name)}`);
      else if (callee === 'require') report(node, `a require of ${String(name)}`);
    },
  };
}

const plugin: Plugin = {
  meta: { name: 'packaged-program-policy' },
  rules: {
    'no-module-location': {
      meta: { type: 'problem', schema: [moduleLocationSchema], messages: locationMessages },
      create(context) {
        const options = firstOption(context);
        if (listedOwner(options?.owners, context.filename)) return {};
        const guard = listedOwner(options?.guards, context.filename);
        const sourceCode: SourceCode = context.sourceCode;
        const report = (node: Node, what: string, waivable: boolean): void => {
          if (guard && waivable) return;
          context.report({
            node,
            messageId: guard ? 'guardLocation' : 'moduleLocation',
            data: { what },
          });
        };
        return {
          ...moduleReferences(loaderModules, sourceCode, (node, what) => {
            report(node, what, false);
          }),
          MetaProperty(node) {
            if (!importMeta(node)) return;
            const outer = outermost(node);
            const parent = outer.parent;
            if (parent?.type !== 'MemberExpression' || parent.object !== outer) {
              report(outer, 'import.meta kept as a value', false);
              return;
            }
            const name = memberName(parent, sourceCode);
            if (name === undefined) {
              report(parent, 'an import.meta member this rule cannot read', false);
              return;
            }
            if (metaLocations.has(name)) {
              report(parent, `import.meta.${String(name)}`, name === 'url');
            }
          },
          MemberExpression(node) {
            if (
              memberName(node, sourceCode) === 'resolve' &&
              globalIdentifier(unwrapped(node.object), ['require'], sourceCode)
            ) {
              report(node, 'require.resolve', false);
            }
          },
          'Identifier:exit'(node) {
            if (
              valueReference(node) &&
              globalIdentifier(node, ['__dirname', '__filename'], sourceCode)
            ) {
              report(node, node.name, false);
            }
          },
        };
      },
    },
    'one-sea-reader': {
      meta: { type: 'problem', schema: [seaSchema], messages: seaMessages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return moduleReferences(seaModules, context.sourceCode, (node, what) => {
          context.report({ node, messageId: 'seaRead', data: { what } });
        });
      },
    },
    'one-database-opener': {
      meta: { type: 'problem', schema: [databaseSchema], messages: databaseMessages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        return moduleReferences(databaseModules, context.sourceCode, (node) => {
          context.report({ node, messageId: 'databaseImport', data: { module: databaseModule } });
        });
      },
    },
  },
};

export default plugin;
