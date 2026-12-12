import type { Node, Plugin, Variable } from './plugin-api.ts';
import {
  binding,
  memberName,
  outermost,
  specifierName,
  staticString,
  unwrapped,
  valueReference,
} from './scope-binding.ts';

const abortEvent = 'abort';
const eventModules: ReadonlySet<unknown> = new Set(['events', 'node:events']);
const emitterWaiters: ReadonlySet<unknown> = new Set(['on', 'once']);

const messages = {
  abort:
    'Found {{what}}. A listener added this way never runs when the signal had already aborted, so the code waits for an abort that already happened. Use addAbortListener from node:events, which also runs the listener for a signal that already aborted, and call the Symbol.dispose method of what it returns to remove the listener. A suppression comment is not the fix.',
};

const plugin: Plugin = {
  meta: { name: 'abort-policy' },
  rules: {
    'abort-listener': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const sourceCode = context.sourceCode;
        const waiterBindings = new Set<Variable>();
        const eventNamespaces = new Set<Variable>();
        const report = (node: Node, what: string) =>
          context.report({ node, messageId: 'abort', data: { what } });
        const checkEvent = (input: {
          node: Node;
          event: Node | undefined;
          label: string;
          unreadable: boolean;
        }) => {
          const { node, event, label, unreadable } = input;
          if (event === undefined) return;
          if (event.type === 'SpreadElement') {
            if (unreadable) report(node, `${label} with spread arguments`);
            return;
          }
          const name = staticString(event, sourceCode);
          if (name === abortEvent) report(node, `${label} for 'abort'`);
          else if (name === undefined && unreadable)
            report(node, `${label} with an event name this rule cannot read`);
        };
        const boundWaiter = (callee: Node) => {
          const current = unwrapped(callee);
          if (current?.type === 'Identifier') {
            const variable = binding(current, sourceCode);
            return variable !== undefined && waiterBindings.has(variable);
          }
          if (current?.type !== 'MemberExpression') return false;
          const object = unwrapped(current.object);
          if (object?.type !== 'Identifier') return false;
          const variable = binding(object, sourceCode);
          return (
            variable !== undefined &&
            eventNamespaces.has(variable) &&
            emitterWaiters.has(memberName(current, sourceCode))
          );
        };
        const calleeName = (callee: Node): string | null | undefined => {
          const current = unwrapped(callee);
          if (current?.type === 'Identifier') return current.name;
          return current?.type === 'MemberExpression' ? memberName(current, sourceCode) : undefined;
        };
        const called = (node: Node) => {
          const outer = outermost(node);
          return outer.parent?.type === 'CallExpression' && outer.parent.callee === outer;
        };
        return {
          ImportDeclaration(node) {
            if (!eventModules.has(node.source.value) || node.importKind === 'type') return;
            for (const specifier of node.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue;
              const [variable] = sourceCode.getDeclaredVariables(specifier);
              if (variable === undefined) continue;
              const named =
                specifier.type === 'ImportSpecifier'
                  ? specifierName(specifier.imported)
                  : undefined;
              if (named === undefined || named === 'default') eventNamespaces.add(variable);
              else if (emitterWaiters.has(named)) waiterBindings.add(variable);
            }
          },
          CallExpression(node) {
            const name = calleeName(node.callee);
            if (name === 'addEventListener')
              checkEvent({
                node,
                event: node.arguments[0],
                label: 'an addEventListener',
                unreadable: true,
              });
            else if (boundWaiter(node.callee))
              checkEvent({
                node,
                event: node.arguments[1],
                label: 'an events waiter',
                unreadable: true,
              });
            else if (emitterWaiters.has(name))
              checkEvent({
                node,
                event: node.arguments[1],
                label: `an events ${String(name)}`,
                unreadable: false,
              });
          },
          MemberExpression(node) {
            if (memberName(node, sourceCode) === 'addEventListener' && !called(node))
              report(node, 'an addEventListener kept as a value');
          },
          Property(node) {
            if (node.parent?.type !== 'ObjectPattern') return;
            const key =
              !node.computed && node.key.type === 'Identifier'
                ? node.key.name
                : staticString(node.key, sourceCode);
            if (key === 'addEventListener')
              report(node, 'an addEventListener taken out of its target');
          },
          'Identifier:exit'(node) {
            if (!valueReference(node) || called(node)) return;
            const variable = binding(node, sourceCode);
            if (variable !== undefined && waiterBindings.has(variable))
              report(node, `the events ${node.name} kept as a value`);
          },
          AssignmentExpression(node) {
            const target = unwrapped(node.left);
            if (target?.type === 'MemberExpression' && memberName(target, sourceCode) === 'onabort')
              report(node, 'an onabort handler');
          },
        };
      },
    },
  },
};

export default plugin;
