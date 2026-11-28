import type { Definition, Node, Plugin, SourceCode } from './plugin-api.ts';
import { binding, memberName, specifierName, unwrapped } from './scope-binding.ts';

const importedFrom = (definition: Definition): unknown =>
  definition.parent?.type === 'ImportDeclaration' ? definition.parent.source.value : undefined;

const effectRoot = (node: Node | null | undefined, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  return (
    definition?.type === 'ImportBinding' &&
    importedFrom(definition) === 'effect' &&
    definition.node.type === 'ImportNamespaceSpecifier'
  );
};

const effectNamespace = (
  node: Node | null | undefined,
  sourceCode: SourceCode,
  seen: Set<Node> = new Set(),
): boolean => {
  const current = unwrapped(node);
  if (!current || seen.has(current)) return false;
  seen.add(current);
  if (current.type === 'MemberExpression')
    return memberName(current, sourceCode) === 'Effect' && effectRoot(current.object, sourceCode);
  if (current.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator')
    return definition.node.id.type === 'Identifier'
      ? effectNamespace(definition.node.init, sourceCode, seen)
      : false;
  if (definition?.type !== 'ImportBinding') return false;
  const source = importedFrom(definition);
  const specifier = definition.node;
  if (source === 'effect/Effect') return specifier.type !== 'ImportSpecifier';
  return (
    source === 'effect' &&
    specifier.type === 'ImportSpecifier' &&
    specifierName(specifier.imported) === 'Effect'
  );
};

const message =
  'Effect.promise turns a rejected promise into a defect, so a failed read, lock or input ends the command with a raw stack. Use Effect.tryPromise with a catch that returns a typed error the command reports, and handle that error where the command answers.';

const plugin: Plugin = {
  meta: { name: 'effect-promise-policy' },
  rules: {
    'no-effect-promise': {
      meta: { type: 'problem', schema: [], messages: { promise: message } },
      create(context) {
        const { sourceCode } = context;
        const report = (node: Node) => context.report({ node, messageId: 'promise' });
        return {
          MemberExpression(node) {
            if (
              memberName(node, sourceCode) === 'promise' &&
              effectNamespace(node.object, sourceCode)
            )
              report(node);
          },
          VariableDeclarator(node) {
            if (node.id.type !== 'ObjectPattern' || !effectNamespace(node.init, sourceCode)) return;
            for (const property of node.id.properties) {
              if (
                property.type === 'Property' &&
                !property.computed &&
                property.key.type === 'Identifier' &&
                property.key.name === 'promise'
              )
                report(property);
            }
          },
          ImportSpecifier(node) {
            if (
              node.parent.type === 'ImportDeclaration' &&
              node.parent.source.value === 'effect/Effect' &&
              specifierName(node.imported) === 'promise'
            )
              report(node);
          },
          ExportSpecifier(node) {
            const parent = node.parent;
            const source =
              parent.type === 'ExportNamedDeclaration' ? parent.source?.value : undefined;
            if (source === 'effect/Effect' && specifierName(node.local) === 'promise') report(node);
          },
        };
      },
    },
  },
};

export default plugin;
