import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import {
  firstOption,
  type Definition,
  type Node,
  type NodeOf,
  type Plugin,
  type SourceCode,
} from './plugin-api.ts';
import {
  binding,
  memberName,
  nameOrValue,
  outermost,
  specifierName,
  unwrapped,
} from './scope-binding.ts';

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

const destructuredEffect = (pattern: Node, name: string): boolean =>
  pattern.type === 'ObjectPattern' &&
  pattern.properties.some((property) => {
    if (property.type !== 'Property' || property.computed) return false;
    const key = property.key.type === 'Identifier' ? property.key.name : nameOrValue(property.key);
    const value =
      property.value.type === 'AssignmentPattern' ? property.value.left : property.value;
    return key === 'Effect' && value.type === 'Identifier' && value.name === name;
  });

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
  if (definition?.type === 'Variable' && definition.node.type === 'VariableDeclarator') {
    const declarator = definition.node;
    if (declarator.id.type === 'Identifier')
      return effectNamespace(declarator.init, sourceCode, seen);
    return (
      destructuredEffect(declarator.id, current.name) && effectRoot(declarator.init, sourceCode)
    );
  }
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

const typedRoute =
  'Map the rejection to a typed failure in Effect.tryPromise and report it where the command answers. When a rejection can only mean a bug in Stendar code, use defectOnRejection from @stendar/control/resources, so review sees that choice at its one name.';

const message = `Effect.promise turns a rejected promise into a defect, so a failed read, lock or input ends the command with a raw stack. ${typedRoute}`;

const defectMessage = `Effect.tryPromise followed by orDie or die turns the rejection back into a defect, the same raw stack that Effect.promise gives. ${typedRoute}`;

const defectMembers: ReadonlySet<unknown> = new Set(['orDie', 'orDieWith', 'die', 'dieMessage']);

const effectMember = (
  node: Node | null | undefined,
  names: ReadonlySet<unknown>,
  sourceCode: SourceCode,
): node is NodeOf<'MemberExpression'> => {
  const current = unwrapped(node);
  return (
    current?.type === 'MemberExpression' &&
    names.has(memberName(current, sourceCode)) &&
    effectNamespace(current.object, sourceCode)
  );
};

const childNodes = (node: Node): Node[] =>
  Object.entries(node).flatMap(([key, value]: [string, unknown]) => {
    if (key === 'parent') return [];
    const values: unknown[] = Array.isArray(value) ? value : [value];
    return values.filter(
      (entry): entry is Node =>
        typeof entry === 'object' && entry !== null && 'type' in entry && 'range' in entry,
    );
  });

const mentionsDefect = (node: Node, sourceCode: SourceCode): boolean =>
  effectMember(node, defectMembers, sourceCode) ||
  childNodes(node).some((child) => mentionsDefect(child, sourceCode));

const pipeFunction = (node: Node | null | undefined, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  if (current?.type !== 'Identifier' || current.name !== 'pipe') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  return definition?.type === 'ImportBinding' && importedFrom(definition) === 'effect';
};

const tryPromiseMembers: ReadonlySet<unknown> = new Set(['tryPromise']);

const turnedIntoDefect = (call: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean => {
  const outer = outermost(call);
  const parent = outer.parent;
  if (
    parent?.type === 'MemberExpression' &&
    parent.object === outer &&
    memberName(parent, sourceCode) === 'pipe' &&
    parent.parent?.type === 'CallExpression' &&
    parent.parent.callee === parent
  )
    return parent.parent.arguments.some((argument) => mentionsDefect(argument, sourceCode));
  if (parent?.type !== 'CallExpression' || !parent.arguments.some((entry) => entry === outer))
    return false;
  if (effectMember(parent.callee, defectMembers, sourceCode)) return true;
  return (
    pipeFunction(parent.callee, sourceCode) &&
    parent.arguments.some((argument) => argument !== outer && mentionsDefect(argument, sourceCode))
  );
};

const reexportMessage =
  'A re-export of Effect hides Effect.promise from this check in the files that import it. Import Effect from effect where it is used.';

const effectSources: ReadonlySet<unknown> = new Set(['effect', 'effect/Effect']);

const plugin: Plugin = {
  meta: { name: 'effect-promise-policy' },
  rules: {
    'no-effect-promise': {
      meta: {
        type: 'problem',
        schema: [reasonedOwnerSchema],
        messages: { promise: message, defect: defectMessage, reexport: reexportMessage },
      },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const { sourceCode } = context;
        const report = (node: Node) => context.report({ node, messageId: 'promise' });
        const reportReexport = (node: Node) => context.report({ node, messageId: 'reexport' });
        return {
          CallExpression(node) {
            if (
              effectMember(node.callee, tryPromiseMembers, sourceCode) &&
              turnedIntoDefect(node, sourceCode)
            )
              context.report({ node, messageId: 'defect' });
          },
          MemberExpression(node) {
            if (
              memberName(node, sourceCode) === 'promise' &&
              effectNamespace(node.object, sourceCode)
            )
              report(node);
          },
          VariableDeclarator(node) {
            if (
              node.id.type === 'Identifier' &&
              node.parent.type === 'VariableDeclaration' &&
              node.parent.parent?.type === 'ExportNamedDeclaration' &&
              effectNamespace(node.init, sourceCode)
            ) {
              reportReexport(node);
              return;
            }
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
            const local = specifierName(node.local);
            if (source === 'effect/Effect' && local === 'promise') report(node);
            else if (source === 'effect' && local === 'Effect') reportReexport(node);
            else if (
              source === undefined &&
              node.local.type === 'Identifier' &&
              effectNamespace(node.local, sourceCode)
            )
              reportReexport(node);
          },
          ExportAllDeclaration(node) {
            if (effectSources.has(node.source.value)) reportReexport(node);
          },
          ExportDefaultDeclaration(node) {
            if (effectNamespace(node.declaration, sourceCode)) reportReexport(node);
          },
        };
      },
    },
  },
};

export default plugin;
