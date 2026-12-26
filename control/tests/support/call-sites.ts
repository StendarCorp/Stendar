import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const sourceFilesIn = (directory: string): readonly string[] =>
  readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map((name) => join(directory, name));

const importedFrom = (source: ts.SourceFile, isOwner: (specifier: string) => boolean) =>
  new Map(
    source.statements.flatMap((statement) => {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        !isOwner(statement.moduleSpecifier.text)
      ) {
        return [];
      }
      const bindings = statement.importClause?.namedBindings;
      if (bindings === undefined) return [];
      if (!ts.isNamedImports(bindings)) {
        throw new Error(`${source.fileName} imports a whole module, so its calls are not listed`);
      }
      return bindings.elements.map(({ name, propertyName }): [string, string] => [
        name.text,
        (propertyName ?? name).text,
      ]);
    }),
  );

const namesAProperty = (node: ts.Identifier): boolean =>
  (ts.isPropertyAssignment(node.parent) || ts.isPropertyAccessExpression(node.parent)) &&
  node.parent.name === node;

export const callSitesIn = (
  directory: string,
  isOwner: (specifier: string) => boolean,
): readonly string[] =>
  sourceFilesIn(directory).flatMap((file) => {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const imported = importedFrom(source, isOwner);
    const sites: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isIdentifier(node) && !namesAProperty(node)) {
        const name = imported.get(node.text);
        if (name !== undefined) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          sites.push(`${file}:${String(line + 1)} ${name}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    if (imported.size > 0) visit(source);
    return sites;
  });
