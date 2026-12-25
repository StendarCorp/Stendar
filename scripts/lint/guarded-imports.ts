import type { Node, NodeOf, SourceCode, Visitor } from './plugin-api.ts';
import { moduleName, specifierName } from './scope-binding.ts';

export const fileSystemModules: ReadonlySet<unknown> = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
]);

type Specifier = NodeOf<'ImportDeclaration'>['specifiers'][number];

const importedName = (specifier: Specifier): string | undefined =>
  specifier.type === 'ImportSpecifier' ? specifierName(specifier.imported) : undefined;

export const guardedImports = (input: {
  readonly sourceCode: SourceCode;
  readonly guards: (source: unknown) => boolean;
  readonly refuses: (source: unknown, name: string | undefined) => boolean;
  readonly report: (node: Node, what: string) => void;
}): Visitor => {
  const { sourceCode, guards, refuses, report } = input;
  return {
    ImportDeclaration(node) {
      if (node.importKind === 'type') return;
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type') continue;
        const name = importedName(specifier);
        if (refuses(node.source.value, name)) {
          report(specifier, `an import of ${name ?? `all of ${node.source.value}`}`);
        }
      }
    },
    ImportExpression(node) {
      const name = moduleName(node.source, sourceCode);
      if (guards(name)) report(node, `an import of ${String(name)}`);
    },
    ExportNamedDeclaration(node) {
      if (!node.source || node.exportKind === 'type') return;
      for (const specifier of node.specifiers) {
        const name = specifierName(specifier.local);
        if (specifier.exportKind !== 'type' && refuses(node.source.value, name)) {
          report(specifier, `a re-export of ${name}`);
        }
      }
    },
    ExportAllDeclaration(node) {
      if (guards(node.source.value)) report(node, `a re-export of ${node.source.value}`);
    },
  };
};
