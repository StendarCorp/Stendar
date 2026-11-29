import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const secretInputPath = join(packageRoot, 'src', 'integration', 'secret-input.ts');
const harnessPath = join(packageRoot, 'tests', 'terminal-reads-harness.ts');
const terminalInputType = 'SecretInputStream';

const program = (): ts.Program => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const options = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)).options;
  return ts.createProgram([secretInputPath, harnessPath], { ...options, noEmit: true });
};

const moduleExports = (checker: ts.TypeChecker, source: ts.SourceFile): ts.Symbol[] => {
  const symbol = checker.getSymbolAtLocation(source);
  if (symbol === undefined) throw new Error(`${source.fileName} has no module symbol`);
  return checker.getExportsOfModule(symbol);
};

const sourceFile = (built: ts.Program, path: string): ts.SourceFile => {
  const source = built.getSourceFile(path);
  if (source === undefined) throw new Error(`${path} is not in the program`);
  return source;
};

const takesTerminalInput = (checker: ts.TypeChecker, terminalInput: ts.Symbol, type: ts.Type) => {
  const seen = new Set<ts.Type>();
  const mentions = (candidate: ts.Type): boolean => {
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    if (candidate.symbol === terminalInput || candidate.aliasSymbol === terminalInput) return true;
    if (candidate.isUnionOrIntersection()) return candidate.types.some(mentions);
    const signatures = candidate.getCallSignatures();
    if (signatures.length > 0) {
      return signatures.some(
        (signature) =>
          signature
            .getParameters()
            .some((parameter) => mentions(checker.getTypeOfSymbol(parameter))) ||
          mentions(signature.getReturnType()),
      );
    }
    return candidate
      .getProperties()
      .filter((property) =>
        (property.declarations ?? []).some(
          (declaration) => declaration.getSourceFile().fileName === secretInputPath,
        ),
      )
      .some((property) => mentions(checker.getTypeOfSymbol(property)));
  };
  return type.getCallSignatures().length > 0 && mentions(type);
};

const terminalFunctions = (built: ts.Program): string[] => {
  const checker = built.getTypeChecker();
  const exported = moduleExports(checker, sourceFile(built, secretInputPath));
  const terminalInput = exported.find((symbol) => symbol.name === terminalInputType);
  if (terminalInput === undefined) {
    throw new Error(`${secretInputPath} no longer exports ${terminalInputType}`);
  }
  return exported
    .filter((symbol) => (symbol.flags & ts.SymbolFlags.Value) !== 0)
    .filter((symbol) => takesTerminalInput(checker, terminalInput, checker.getTypeOfSymbol(symbol)))
    .map((symbol) => symbol.name)
    .sort();
};

const readsTable = (harness: ts.SourceFile): ts.ObjectLiteralExpression => {
  for (const statement of harness.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === 'reads' &&
        declaration.initializer !== undefined &&
        ts.isObjectLiteralExpression(declaration.initializer)
      ) {
        return declaration.initializer;
      }
    }
  }
  throw new Error(`${harnessPath} has no reads table`);
};

const calledInReaders = (built: ts.Program): Set<string> => {
  const checker = built.getTypeChecker();
  const harness = sourceFile(built, harnessPath);
  const secretInput = sourceFile(built, secretInputPath);
  const exported = new Set(moduleExports(checker, secretInput));
  const declaredAt = new Map<ts.Node, string>();
  for (const statement of harness.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        declaredAt.set(declaration, declaration.name.text);
      }
    }
  }
  const called = new Set<string>();
  const visited = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const target =
        symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      if (target !== undefined && exported.has(target)) called.add(target.name);
      const local = symbol?.valueDeclaration;
      if (local !== undefined && declaredAt.has(local) && ts.isVariableDeclaration(local)) {
        if (local.initializer !== undefined) visit(local.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(readsTable(harness));
  return called;
};

const built = program();
const called = calledInReaders(built);
const unproved = terminalFunctions(built).filter((name) => !called.has(name));

describe('real-terminal proof of the terminal input functions', () => {
  it('names every secret-input function that takes the terminal input in a reader of the reads table that the real-terminal reads test runs', () => {
    expect(unproved).toEqual([]);
  });
});
