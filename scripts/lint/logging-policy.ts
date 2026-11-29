import type { Node, Plugin, SourceCode } from './plugin-api.ts';
import { binding, memberName, nameOrValue, specifierName, unwrapped } from './scope-binding.ts';

const globalObjects: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self']);

function globalObject(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  if (node?.type !== 'Identifier' || visited.has(node)) return false;
  visited.add(node);
  const definition = binding(node, sourceCode)?.defs[0];
  if (!definition) return globalObjects.has(node.name);
  return (
    definition.type === 'Variable' &&
    definition.node.type === 'VariableDeclarator' &&
    definition.node.id.type === 'Identifier' &&
    globalObject(definition.node.init, sourceCode, visited)
  );
}

function propertyName(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): unknown {
  if (!node || visited.has(node)) return undefined;
  visited.add(node);
  if (node.type === 'Literal') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked;
  if (node.type !== 'Identifier') return undefined;
  const definition = binding(node, sourceCode)?.defs[0];
  return definition?.type === 'Variable' &&
    definition.parent?.type === 'VariableDeclaration' &&
    definition.parent.kind === 'const' &&
    definition.node.type === 'VariableDeclarator'
    ? propertyName(definition.node.init, sourceCode, visited)
    : undefined;
}

function importedFrom(definition: { readonly parent?: Node | null }): unknown {
  return definition.parent?.type === 'ImportDeclaration'
    ? definition.parent.source.value
    : undefined;
}

function loadedModule(node: Node | null | undefined, sourceCode: SourceCode): unknown {
  const current = unwrapped(node);
  if (current?.type === 'AwaitExpression') {
    const loaded = unwrapped(current.argument);
    return loaded?.type === 'ImportExpression'
      ? propertyName(loaded.source, sourceCode)
      : undefined;
  }
  if (
    current?.type === 'CallExpression' &&
    current.callee.type === 'Identifier' &&
    current.callee.name === 'require' &&
    !binding(current.callee, sourceCode)?.defs.length
  )
    return propertyName(current.arguments[0], sourceCode);
  return undefined;
}

function effectNamespace(node: Node | null | undefined, sourceCode: SourceCode): boolean {
  if (loadedModule(node, sourceCode) === 'effect') return true;
  const current = unwrapped(node);
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  return (
    definition?.type === 'ImportBinding' &&
    importedFrom(definition) === 'effect' &&
    definition.node.type === 'ImportNamespaceSpecifier'
  );
}

function loggerModule(
  node: Node | null | undefined,
  sourceCode: SourceCode,
  visited: Set<Node> = new Set(),
): boolean {
  if (loadedModule(node, sourceCode) === 'effect/Logger') return true;
  const current = unwrapped(node);
  if (!current || visited.has(current)) return false;
  visited.add(current);
  if (current.type === 'MemberExpression')
    return (
      memberName(current, sourceCode) === 'Logger' && effectNamespace(current.object, sourceCode)
    );
  if (current.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
    const { id, init } = definition.node;
    if (id.type === 'Identifier') return loggerModule(init, sourceCode, visited);
    return (
      id.type === 'ObjectPattern' &&
      effectNamespace(init, sourceCode) &&
      id.properties.some(
        (property) =>
          property.type === 'Property' &&
          !property.computed &&
          nameOrValue(property.key) === 'Logger' &&
          property.value.type === 'Identifier' &&
          property.value.name === current.name,
      )
    );
  }
  if (definition?.type !== 'ImportBinding') return false;
  const source = importedFrom(definition);
  const specifier = definition.node;
  if (source === 'effect/Logger') return specifier.type !== 'ImportSpecifier';
  return (
    source === 'effect' &&
    specifier.type === 'ImportSpecifier' &&
    specifierName(specifier.imported) === 'Logger'
  );
}

const plugin: Plugin = {
  meta: { name: 'logging-policy' },
  rules: {
    'no-global-console': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          structured:
            'Found global console access in application code. Write diagnostics through the module structured Logger from @stendar/core/logger, and write CLI text or JSON output through interfaces/cli/src/output.ts. Only those two modules may access the global console; a suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        function reportConsoleModule(node: Node | null | undefined) {
          const name = propertyName(node, sourceCode);
          if ((name === 'console' || name === 'node:console') && node)
            context.report({ node, messageId: 'structured' });
        }
        function reportDestructure(pattern: Node, value: Node | null) {
          if (pattern.type !== 'ObjectPattern' || !globalObject(value, sourceCode)) return;
          for (const property of pattern.properties) {
            if (property.type !== 'Property') continue;
            const name = property.computed
              ? propertyName(property.key, sourceCode)
              : nameOrValue(property.key);
            if (name === 'console') context.report({ node: property, messageId: 'structured' });
          }
        }
        return {
          ImportDeclaration(node) {
            if (node.importKind !== 'type') reportConsoleModule(node.source);
          },
          ExportNamedDeclaration(node) {
            if (node.exportKind !== 'type') reportConsoleModule(node.source);
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== 'type') reportConsoleModule(node.source);
          },
          ImportExpression(node) {
            reportConsoleModule(node.source);
          },
          CallExpression(node) {
            if (
              node.callee.type === 'Identifier' &&
              node.callee.name === 'require' &&
              !binding(node.callee, sourceCode)?.defs.length
            )
              reportConsoleModule(node.arguments[0]);
          },
          Identifier(node) {
            if (node.name !== 'console') return;
            const scope = sourceCode.getScope(node);
            if (!scope.references.some((reference) => reference.identifier === node)) return;
            if (!binding(node, sourceCode)?.defs.length)
              context.report({ node, messageId: 'structured' });
          },
          MemberExpression(node) {
            const name = node.computed
              ? propertyName(node.property, sourceCode)
              : node.property.name;
            if (name === 'console' && globalObject(node.object, sourceCode))
              context.report({ node, messageId: 'structured' });
          },
          VariableDeclarator(node) {
            reportDestructure(node.id, node.init);
          },
          AssignmentExpression(node) {
            reportDestructure(node.left, node.right);
          },
        };
      },
    },
    'production-log-adapter': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          adapter:
            'Found Logger.make from effect in a test. A logger built in the test reads the log before the production log bridge does, so a field the bridge drops still passes. Record the log through the production bridge instead: daemonLogs from apps/local-runtime/tests/redesign/daemon-logs.ts, or disclosureDiagnosticLogger from @stendar/control/contracts/assembly. A suppression comment is not the fix.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          ImportDeclaration(node) {
            if (node.source.value !== 'effect/Logger' || node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (
                specifier.type === 'ImportSpecifier' &&
                specifierName(specifier.imported) === 'make'
              )
                context.report({ node: specifier, messageId: 'adapter' });
            }
          },
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'make' && loggerModule(node.object, sourceCode))
              context.report({ node, messageId: 'adapter' });
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'ObjectPattern' || !loggerModule(node.init, sourceCode)) return;
            for (const property of node.id.properties) {
              if (property.type === 'Property' && nameOrValue(property.key) === 'make')
                context.report({ node: property, messageId: 'adapter' });
            }
          },
        };
      },
    },
  },
};

export default plugin;
