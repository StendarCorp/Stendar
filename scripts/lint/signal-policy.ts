import { listedOwner, reasonedOwnerSchema } from './owner-modules.ts';
import { firstOption, type Node, type NodeOf, type Plugin, type Variable } from './plugin-api.ts';
import {
  binding,
  fileUrl,
  globalIdentifier,
  memberName,
  moduleName,
  outermost,
  specifierName,
  staticString,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const processModules: ReadonlySet<unknown> = new Set(['process', 'node:process']);
const eventModules: ReadonlySet<unknown> = new Set(['events', 'node:events']);
const terminationSignals: ReadonlySet<unknown> = new Set(['SIGHUP', 'SIGINT', 'SIGTERM']);
const listenerMethods: ReadonlySet<unknown> = new Set([
  'addListener',
  'off',
  'on',
  'once',
  'prependListener',
  'prependOnceListener',
  'removeAllListeners',
  'removeListener',
]);
const emitterFunctions: ReadonlySet<unknown> = new Set(['on', 'once']);

const messages = {
  signal:
    'Found {{what}} outside the termination owner. Use @stendar/control/resources/termination: runUntilTermination for a process entry that runs until a signal, exitingOnTermination for a command, or holdTermination for a server. The owner keeps the SIGINT, SIGTERM and SIGHUP handlers installed until every hold is released, ignores repeated signals while cleanup runs, and exits once cleanup finishes or its time limit passes. A suppression comment is not the fix.',
};

const plugin: Plugin = {
  meta: { name: 'signal-policy' },
  rules: {
    'termination-owner': {
      meta: { type: 'problem', schema: [reasonedOwnerSchema], messages },
      create(context) {
        if (listedOwner(firstOption(context)?.owners, context.filename)) return {};
        const sourceCode = context.sourceCode;
        const processBindings = new Set<Variable>();
        const listenerBindings = new Set<Variable>();
        const emitterNamespaces = new Set<Variable>();
        const emitterHelpers = new Set<Variable>();
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'signal', data: { what } });
        const emitterHelper = (node: Node) => {
          const current = unwrapped(node);
          if (current?.type === 'Identifier') {
            const variable = binding(current, sourceCode);
            return variable !== undefined && emitterHelpers.has(variable);
          }
          if (current?.type !== 'MemberExpression') return false;
          const object = unwrapped(current.object);
          if (object?.type !== 'Identifier') return false;
          const variable = binding(object, sourceCode);
          return (
            variable !== undefined &&
            emitterNamespaces.has(variable) &&
            emitterFunctions.has(memberName(current, sourceCode))
          );
        };
        const checkEvent = (node: Node, event: Node | undefined, label: string) => {
          if (event === undefined) {
            if (label === 'process.removeAllListeners') report(node, `${label} for every event`);
            return;
          }
          if (event.type === 'SpreadElement') {
            report(node, `${label} with spread arguments`);
            return;
          }
          const name = staticString(event, sourceCode);
          if (name === undefined) report(node, `${label} with an event name this rule cannot read`);
          else if (terminationSignals.has(name)) report(node, `${label} for ${name}`);
        };
        const checkListener = (node: Node, method: string) => {
          const outer = outermost(node);
          const call =
            outer.parent?.type === 'CallExpression' && outer.parent.callee === outer
              ? outer.parent
              : undefined;
          if (call === undefined) report(node, `process.${method} kept as a value`);
          else checkEvent(call, call.arguments[0], `process.${method}`);
        };
        const checkDestructured = (pattern: NodeOf<'ObjectPattern'>) => {
          for (const property of pattern.properties) {
            if (property.type !== 'Property') {
              report(property, 'a rest copy of process');
              continue;
            }
            const key =
              !property.computed && property.key.type === 'Identifier'
                ? property.key.name
                : staticString(property.key, sourceCode);
            if (key === undefined) report(property, 'a process member this rule cannot read');
            else if (listenerMethods.has(key))
              report(property, `process.${key} taken out of process`);
          }
        };
        const checkProcessUse = (node: Node) => {
          const outer = outermost(node);
          const parent = outer.parent;
          if (parent?.type === 'MemberExpression' && parent.object === outer) {
            const name = memberName(parent, sourceCode);
            if (name === undefined) report(parent, 'a process member this rule cannot read');
            else if (typeof name === 'string' && listenerMethods.has(name))
              checkListener(parent, name);
            return;
          }
          if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
          if (
            parent?.type === 'CallExpression' &&
            parent.arguments[0] === outer &&
            emitterHelper(parent.callee)
          ) {
            checkEvent(parent, parent.arguments[1], 'an events helper waiting on process');
            return;
          }
          if (
            parent?.type === 'VariableDeclarator' &&
            parent.init === outer &&
            parent.id.type === 'ObjectPattern'
          ) {
            checkDestructured(parent.id);
            return;
          }
          report(outer, 'process used as a value');
        };
        const processReference = (node: NodeOf<'Identifier'>) => {
          if (globalIdentifier(node, ['process'], sourceCode)) return true;
          const variable = binding(node, sourceCode);
          return variable !== undefined && processBindings.has(variable);
        };
        const checkGlobalObject = (node: NodeOf<'Identifier'>) => {
          const outer = outermost(node);
          const parent = outer.parent;
          if (
            parent?.type === 'VariableDeclarator' &&
            parent.init === outer &&
            parent.id.type === 'ObjectPattern'
          ) {
            for (const property of parent.id.properties) {
              const key =
                property.type === 'Property' &&
                !property.computed &&
                property.key.type === 'Identifier'
                  ? property.key.name
                  : property.type === 'Property'
                    ? staticString(property.key, sourceCode)
                    : undefined;
              if (key === undefined || key === 'process')
                report(property, `process taken out of ${node.name}`);
            }
            return;
          }
          if (parent?.type !== 'MemberExpression' || parent.object !== outer) {
            report(outer, `${node.name} used as a value`);
            return;
          }
          const name = memberName(parent, sourceCode);
          if (name === undefined) report(parent, `a ${node.name} member this rule cannot read`);
          else if (name === 'process') checkProcessUse(parent);
        };
        return {
          ImportDeclaration(node) {
            const source = node.source.value;
            if (!processModules.has(source) && !eventModules.has(source)) return;
            if (node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue;
              const [variable] = sourceCode.getDeclaredVariables(specifier);
              if (variable === undefined) continue;
              const named =
                specifier.type === 'ImportSpecifier'
                  ? specifierName(specifier.imported)
                  : undefined;
              if (processModules.has(source)) {
                if (named === undefined || named === 'default') processBindings.add(variable);
                else if (listenerMethods.has(named)) listenerBindings.add(variable);
              } else if (named === undefined || named === 'default' || named === 'EventEmitter')
                emitterNamespaces.add(variable);
              else if (emitterFunctions.has(named)) emitterHelpers.add(variable);
            }
          },
          ExportNamedDeclaration(node) {
            if (!node.source || !processModules.has(node.source.value)) return;
            for (const specifier of node.specifiers) {
              const local =
                specifier.local.type === 'Identifier'
                  ? specifier.local.name
                  : specifier.local.value;
              if (listenerMethods.has(local) || local === 'default')
                report(specifier, `a re-export of process ${local}`);
            }
          },
          ExportAllDeclaration(node) {
            if (processModules.has(node.source.value))
              report(node, `a re-export of ${node.source.value}`);
          },
          ImportExpression(node) {
            if (fileUrl(node.source, sourceCode)) return;
            const name = moduleName(node.source, sourceCode);
            if (name === undefined || processModules.has(name))
              report(node, 'an import of process this rule cannot follow');
          },
          TSImportEqualsDeclaration(node) {
            const reference = node.moduleReference;
            if (
              reference.type === 'TSExternalModuleReference' &&
              processModules.has(moduleName(reference.expression, sourceCode))
            )
              report(node, 'a require of process');
          },
          CallExpression(node) {
            const callee = unwrapped(node.callee);
            const argument = node.arguments[0];
            const name = argument === undefined ? undefined : moduleName(argument, sourceCode);
            if (!processModules.has(name)) return;
            if (
              callee?.type === 'MemberExpression' &&
              memberName(callee, sourceCode) === 'getBuiltinModule'
            )
              report(node, 'a getBuiltinModule of process');
            else report(node, 'a require of process');
          },
          'Identifier:exit'(node) {
            if (!valueReference(node)) return;
            if (processReference(node)) {
              checkProcessUse(node);
              return;
            }
            const variable = binding(node, sourceCode);
            if (variable !== undefined && listenerBindings.has(variable)) {
              checkListener(node, node.name);
              return;
            }
            if (globalIdentifier(node, ['globalThis', 'global'], sourceCode))
              checkGlobalObject(node);
          },
        };
      },
    },
  },
};

export default plugin;
