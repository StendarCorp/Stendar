import type { Node, Plugin, SourceCode } from './plugin-api.ts';

const messages = {
  moduleAwait:
    'Found {{what}} at the top level of a module. The release ships one program, bin/stendar, which holds every shipped module in one bundle and chooses the command to run after that bundle has loaded, so work that runs while a module loads runs for every command, in an order no caller chose, before the program knows which command it is. Await inside an async function and start it from the function the launcher calls, as apps/local-runtime/src/composition/executable-entry.ts starts runDaemonProcess. A suppression comment is not the fix.',
};

const atModuleLevel = (node: Node, sourceCode: SourceCode): boolean => {
  const scope = sourceCode.getScope(node).variableScope;
  return scope.type === 'module' || scope.type === 'global';
};

const plugin: Plugin = {
  meta: { name: 'release-entry-policy' },
  rules: {
    'no-module-await': {
      meta: { type: 'problem', schema: [], messages },
      create(context) {
        const sourceCode = context.sourceCode;
        const report = (node: Node, what: string): void => {
          if (atModuleLevel(node, sourceCode)) {
            context.report({ node, messageId: 'moduleAwait', data: { what } });
          }
        };
        return {
          AwaitExpression(node) {
            report(node, 'an await');
          },
          ForOfStatement(node) {
            if (node.await) report(node, 'a for await loop');
          },
          VariableDeclaration(node) {
            if (node.kind === 'await using') report(node, 'an await using declaration');
          },
        };
      },
    },
  },
};

export default plugin;
