import type { Node, NodeOf, Plugin, SourceCode } from './plugin-api.ts';
import {
  binding,
  fileUrl,
  globalIdentifier,
  memberName,
  outermost,
  specifierName,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const messages = {
  processValue:
    'Found {{what}}. This rule reads process.argv only where it is spelled out, so a script that keeps or passes process another way could read the invoked path unseen, compare it with its own module to decide whether it is the entry point, and do nothing and exit 0 when it is run through a symlink. Read each property where it is used, such as process.env or process.argv.slice(2). A suppression comment is not the fix.',
  argvUse:
    'Found {{what}}. Element 1 of process.argv is the invoked path, and a script that compares it with its own module to decide whether it is the entry point does nothing and exits 0 when it is run through a symlink, because Node loads the main module from its real path. Read the arguments only as process.argv.slice(N) or process.argv[N] with a literal N of 2 or more, or process.argv.length, and decide the entry point with import.meta.main. A suppression comment is not the fix.',
};

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const globalObjects = ['globalThis', 'global'];
const firstArgument = 2;

function processImport(node: NodeOf<'Identifier'>, sourceCode: SourceCode): boolean {
  const definition = binding(node, sourceCode)?.defs[0];
  return (
    definition?.type === 'ImportBinding' &&
    definition.parent?.type === 'ImportDeclaration' &&
    processModules.has(definition.parent.source.value) &&
    (definition.node.type !== 'ImportSpecifier' ||
      specifierName(definition.node.imported) === 'default')
  );
}

function isProcess(node: Node, sourceCode: SourceCode): boolean {
  if (node.type === 'Identifier')
    return (
      valueReference(node) &&
      (globalIdentifier(node, ['process'], sourceCode) || processImport(node, sourceCode))
    );
  return (
    node.type === 'MemberExpression' &&
    memberName(node, sourceCode) === 'process' &&
    globalIdentifier(unwrapped(node.object), globalObjects, sourceCode)
  );
}

function argumentIndex(node: Node | null | undefined): boolean {
  const current = unwrapped(node);
  return (
    current?.type === 'Literal' &&
    typeof current.value === 'number' &&
    current.value >= firstArgument
  );
}

function allowedArgv(argv: Node, sourceCode: SourceCode): boolean {
  const use = argv.parent;
  if (use?.type !== 'MemberExpression' || use.object !== argv) return false;
  if (use.computed) return argumentIndex(use.property);
  const name = memberName(use, sourceCode);
  if (name === 'length') return true;
  if (name !== 'slice') return false;
  const whole = outermost(use);
  const call = whole.parent;
  return (
    call?.type === 'CallExpression' && call.callee === whole && argumentIndex(call.arguments[0])
  );
}

const plugin: Plugin = {
  meta: { name: 'entry-point-policy' },
  rules: {
    'import-meta-main': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const sourceCode = context.sourceCode;
        const checkProcess = (node: Node): void => {
          const reference = outermost(node);
          const use = reference.parent;
          if (use?.type !== 'MemberExpression' || use.object !== reference) {
            context.report({
              node,
              messageId: 'processValue',
              data: { what: 'process used other than through a named property' },
            });
            return;
          }
          const name = memberName(use, sourceCode);
          if (typeof name !== 'string')
            context.report({
              node: use,
              messageId: 'processValue',
              data: { what: 'a property of process read with a name this rule cannot read' },
            });
          else if (name === 'getBuiltinModule')
            context.report({
              node: use,
              messageId: 'processValue',
              data: { what: 'process.getBuiltinModule, which can load the process module again' },
            });
          else if (name === 'argv' && !allowedArgv(outermost(use), sourceCode))
            context.report({
              node: use,
              messageId: 'argvUse',
              data: { what: 'process.argv used in a form this rule does not allow' },
            });
        };
        const importsArgv = (
          source: Node | null | undefined,
          specifiers: readonly (NodeOf<'ImportSpecifier'> | NodeOf<'ExportSpecifier'>)[],
        ): void => {
          if (source?.type !== 'Literal' || !processModules.has(source.value)) return;
          for (const specifier of specifiers) {
            const name =
              specifier.type === 'ImportSpecifier'
                ? specifierName(specifier.imported)
                : specifierName(specifier.local);
            if (name === 'argv')
              context.report({
                node: specifier,
                messageId: 'argvUse',
                data: { what: 'argv imported from the process module' },
              });
          }
        };
        const checkGlobal = (node: Node): void => {
          const reference = outermost(node);
          const use = reference.parent;
          if (
            use?.type !== 'MemberExpression' ||
            use.object !== reference ||
            typeof memberName(use, sourceCode) !== 'string'
          )
            context.report({
              node,
              messageId: 'processValue',
              data: { what: 'the global object used other than through a named property' },
            });
        };
        return {
          Identifier(node) {
            if (isProcess(node, sourceCode)) checkProcess(node);
            else if (valueReference(node) && globalIdentifier(node, globalObjects, sourceCode))
              checkGlobal(node);
          },
          MemberExpression(node) {
            if (isProcess(node, sourceCode)) checkProcess(node);
          },
          ImportDeclaration(node) {
            importsArgv(
              node.source,
              node.specifiers.filter((specifier) => specifier.type === 'ImportSpecifier'),
            );
          },
          ExportNamedDeclaration(node) {
            importsArgv(node.source, node.specifiers);
          },
          ExportAllDeclaration(node) {
            if (processModules.has(node.source.value))
              context.report({
                node,
                messageId: 'processValue',
                data: { what: 'every export of the process module passed on' },
              });
          },
          ImportExpression(node) {
            const source = unwrapped(node.source);
            if (fileUrl(source, sourceCode)) return;
            if (source?.type !== 'Literal' || processModules.has(source.value))
              context.report({
                node,
                messageId: 'processValue',
                data: { what: 'a dynamic import that may load the process module' },
              });
          },
        };
      },
    },
  },
};

export default plugin;
