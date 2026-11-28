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

const defectMessage = `Effect.tryPromise followed by orDie, a die in its catch or failure branch, or a throwing catch turns the rejection back into a defect, the same raw stack that Effect.promise gives. ${typedRoute}`;

const effectFunction = (
  node: Node | null | undefined,
  names: ReadonlySet<unknown>,
  sourceCode: SourceCode,
  seen: Set<Node> = new Set(),
): boolean => {
  const current = unwrapped(node);
  if (!current || seen.has(current)) return false;
  seen.add(current);
  if (current.type === 'MemberExpression')
    return (
      names.has(memberName(current, sourceCode)) && effectNamespace(current.object, sourceCode)
    );
  if (current.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  if (definition?.type === 'ImportBinding') {
    const specifier = definition.node;
    return (
      importedFrom(definition) === 'effect/Effect' &&
      specifier.type === 'ImportSpecifier' &&
      names.has(specifierName(specifier.imported))
    );
  }
  if (definition?.type !== 'Variable' || definition.node.type !== 'VariableDeclarator')
    return false;
  const declarator = definition.node;
  if (declarator.id.type === 'Identifier')
    return effectFunction(declarator.init, names, sourceCode, seen);
  if (declarator.id.type !== 'ObjectPattern' || !effectNamespace(declarator.init, sourceCode))
    return false;
  return declarator.id.properties.some((property) => {
    if (property.type !== 'Property' || property.computed) return false;
    const key = property.key.type === 'Identifier' ? property.key.name : nameOrValue(property.key);
    const value =
      property.value.type === 'AssignmentPattern' ? property.value.left : property.value;
    return names.has(key) && value.type === 'Identifier' && value.name === current.name;
  });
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

const descendants = (node: Node, holds: (child: Node) => boolean): boolean =>
  holds(node) || childNodes(node).some((child) => descendants(child, holds));

const orDieNames: ReadonlySet<unknown> = new Set(['orDie']);
const dieNames: ReadonlySet<unknown> = new Set(['die']);
const tryPromiseNames: ReadonlySet<unknown> = new Set(['tryPromise']);
const causeSources: ReadonlySet<unknown> = new Set(['effect', 'effect/Cause']);
const pipeSources: ReadonlySet<unknown> = new Set(['effect', 'effect/Function']);

const causeDie = (node: Node, sourceCode: SourceCode): boolean => {
  if (node.type !== 'MemberExpression' || memberName(node, sourceCode) !== 'die') return false;
  const object = unwrapped(node.object);
  if (object?.type !== 'Identifier') return false;
  const definition = binding(object, sourceCode)?.defs[0];
  if (definition?.type !== 'ImportBinding' || !causeSources.has(importedFrom(definition)))
    return false;
  const specifier = definition.node;
  return specifier.type === 'ImportSpecifier'
    ? specifierName(specifier.imported) === 'Cause'
    : importedFrom(definition) === 'effect/Cause';
};

const dies = (node: Node, sourceCode: SourceCode): boolean =>
  descendants(
    node,
    (child) => effectFunction(child, dieNames, sourceCode) || causeDie(child, sourceCode),
  );

const calleeName = (node: Node | null | undefined, sourceCode: SourceCode): unknown => {
  const current = unwrapped(node);
  if (current?.type === 'MemberExpression') return memberName(current, sourceCode);
  if (current?.type !== 'Identifier') return undefined;
  const definition = binding(current, sourceCode)?.defs[0];
  return definition?.type === 'ImportBinding' && definition.node.type === 'ImportSpecifier'
    ? specifierName(definition.node.imported)
    : current.name;
};

const failureBranches: ReadonlySet<unknown> = new Set(['onFailure', 'onCause']);

const failureBranchDies = (node: Node, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  return (
    current?.type === 'ObjectExpression' &&
    current.properties.some(
      (property) =>
        property.type === 'Property' &&
        !property.computed &&
        property.key.type === 'Identifier' &&
        failureBranches.has(property.key.name) &&
        dies(property.value, sourceCode),
    )
  );
};

const defectStep = (step: Node, sourceCode: SourceCode): boolean => {
  if (effectFunction(step, orDieNames, sourceCode)) return true;
  const current = unwrapped(step);
  if (current?.type !== 'CallExpression') return false;
  const name = calleeName(current.callee, sourceCode);
  if (typeof name !== 'string') return false;
  if (name.startsWith('catch'))
    return current.arguments.some((argument) => dies(argument, sourceCode));
  return (
    name.startsWith('match') &&
    current.arguments.some((argument) => failureBranchDies(argument, sourceCode))
  );
};

const pipeFunction = (node: Node | null | undefined, sourceCode: SourceCode): boolean => {
  const current = unwrapped(node);
  if (current?.type !== 'Identifier') return false;
  const definition = binding(current, sourceCode)?.defs[0];
  return (
    definition?.type === 'ImportBinding' &&
    pipeSources.has(importedFrom(definition)) &&
    definition.node.type === 'ImportSpecifier' &&
    specifierName(definition.node.imported) === 'pipe'
  );
};

const throwsFromCatch = (call: NodeOf<'CallExpression'>): boolean => {
  const options = unwrapped(call.arguments[0]);
  if (options?.type !== 'ObjectExpression') return false;
  return options.properties.some(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      property.key.type === 'Identifier' &&
      property.key.name === 'catch' &&
      descendants(property.value, (child) => child.type === 'ThrowStatement'),
  );
};

const directlyIntoDefect = (outer: Node, sourceCode: SourceCode): boolean => {
  const parent = outer.parent;
  if (
    parent?.type === 'MemberExpression' &&
    parent.object === outer &&
    memberName(parent, sourceCode) === 'pipe' &&
    parent.parent?.type === 'CallExpression' &&
    parent.parent.callee === parent
  )
    return parent.parent.arguments.some((step) => defectStep(step, sourceCode));
  if (parent?.type !== 'CallExpression' || !parent.arguments.some((entry) => entry === outer))
    return false;
  if (effectFunction(parent.callee, orDieNames, sourceCode)) return true;
  return (
    pipeFunction(parent.callee, sourceCode) &&
    parent.arguments.some((step) => step !== outer && defectStep(step, sourceCode))
  );
};

const functionTypes: ReadonlySet<Node['type']> = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
]);

const enclosingFunction = (node: Node): Node | undefined => {
  let current = node.parent;
  while (current && !functionTypes.has(current.type)) current = current.parent;
  return current ?? undefined;
};

const declaredName = (declaration: Node): unknown =>
  declaration.type === 'VariableDeclarator' || declaration.type === 'FunctionDeclaration'
    ? declaration.id?.type === 'Identifier'
      ? declaration.id.name
      : undefined
    : undefined;

const usesOf = (declaration: Node, sourceCode: SourceCode): Node[] =>
  sourceCode
    .getDeclaredVariables(declaration)
    .filter((variable) => variable.name === declaredName(declaration))
    .flatMap((variable) => variable.references.map((reference) => reference.identifier))
    .filter((identifier) => identifier.parent !== declaration);

const callsOf = (fn: Node, sourceCode: SourceCode): Node[] => {
  const outer = outermost(fn);
  const declaration =
    fn.type === 'FunctionDeclaration'
      ? fn
      : outer.parent?.type === 'VariableDeclarator' && outer.parent.init === outer
        ? outer.parent
        : undefined;
  if (!declaration) return [];
  return usesOf(declaration, sourceCode).flatMap((use) => {
    const callee = outermost(use);
    const call = callee.parent;
    return call?.type === 'CallExpression' && call.callee === callee ? [call] : [];
  });
};

const reachesDefect = (value: Node, sourceCode: SourceCode, seen: Set<Node>): boolean => {
  const outer = outermost(value);
  if (seen.has(outer)) return false;
  seen.add(outer);
  if (directlyIntoDefect(outer, sourceCode)) return true;
  const parent = outer.parent;
  if (parent?.type === 'VariableDeclarator' && parent.init === outer)
    return usesOf(parent, sourceCode).some((use) => reachesDefect(use, sourceCode, seen));
  const returnedFrom =
    parent?.type === 'ArrowFunctionExpression' && parent.body === outer
      ? parent
      : parent?.type === 'ReturnStatement'
        ? enclosingFunction(parent)
        : undefined;
  return (
    returnedFrom !== undefined &&
    callsOf(returnedFrom, sourceCode).some((call) => reachesDefect(call, sourceCode, seen))
  );
};

const turnedIntoDefect = (call: NodeOf<'CallExpression'>, sourceCode: SourceCode): boolean =>
  throwsFromCatch(call) || reachesDefect(call, sourceCode, new Set());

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
              effectFunction(node.callee, tryPromiseNames, sourceCode) &&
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
