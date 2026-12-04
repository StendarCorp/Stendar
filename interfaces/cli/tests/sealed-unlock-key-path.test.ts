import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { packageRoot, probeDirectory, probeProgram } from './type-probe.js';

const probePath = join(probeDirectory, 'unlock-key-path-probe.ts');
const probeSource = [
  "import { renameSync, rmSync } from 'node:fs';",
  "import { unlockKeyPath, type SystemPaths } from './system-install.js';",
  'export const removeKey = (paths: SystemPaths): void => {',
  '  rmSync(unlockKeyPath(paths), { force: true });',
  '};',
  'export const replaceKey = (paths: SystemPaths, staged: string): void => {',
  '  renameSync(staged, unlockKeyPath(paths));',
  '};',
  'export const launderKey = (paths: SystemPaths): void => {',
  '  const target: string = unlockKeyPath(paths);',
  '  rmSync(target, { force: true });',
  '};',
  'export const readKey = (paths: SystemPaths): string => `the key is ${unlockKeyPath(paths)}`;',
  '',
].join('\n');

const program = probeProgram({
  probes: new Map([[probePath, probeSource]]),
  withPackageSources: true,
});
const checker = program.getTypeChecker();

const keeperClass = 'SealedUnlockKey';
const keyPathBrand = 'UnlockKeyPath';
const credentialName = 'unlockKeyCredential';

const mutators = new Set([
  'cp',
  'cpSync',
  'copyFile',
  'copyFileSync',
  'link',
  'linkSync',
  'rename',
  'renameSync',
  'rm',
  'rmSync',
  'symlink',
  'symlinkSync',
  'unlink',
  'unlinkSync',
  'writeFile',
  'writeFileSync',
]);

const fileSystemDeclaration = /@types\/node\/fs(\/promises)?\.d\.ts$/u;

const namesTheKeyPath = (type: ts.Type): boolean =>
  (type.isUnion() ? type.types : [type]).some((member) => {
    const brand = member.getProperty('__brand');
    if (brand === undefined) return false;
    const brandType = checker.getTypeOfSymbol(brand);
    return brandType.isStringLiteral() && brandType.value === keyPathBrand;
  });

const isPlainString = (type: ts.Type): boolean =>
  (type.flags & ts.TypeFlags.String) !== 0 && !namesTheKeyPath(type);

const resolvedSymbol = (node: ts.Node): ts.Symbol | undefined => {
  const symbol = checker.getSymbolAtLocation(node);
  if (symbol === undefined) return undefined;
  return (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
};

const mutatesTheFileSystem = (call: ts.CallExpression): boolean => {
  const called = resolvedSymbol(call.expression);
  if (called === undefined || !mutators.has(called.getName())) return false;
  return (called.getDeclarations() ?? []).some((declaration) =>
    fileSystemDeclaration.test(declaration.getSourceFile().fileName),
  );
};

const insideKeeper = (node: ts.Node): boolean => {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (ts.isClassDeclaration(current) && current.name?.text === keeperClass) return true;
  }
  return false;
};

const callFindings = (call: ts.CallExpression): readonly ts.Node[] => {
  const branded = call.arguments.filter((argument) =>
    namesTheKeyPath(checker.getTypeAtLocation(argument)),
  );
  if (branded.length === 0) return [];
  if (mutatesTheFileSystem(call)) return branded;
  const signature = checker.getResolvedSignature(call);
  if (signature === undefined) return [];
  return branded.filter((argument) => {
    const parameter = signature.getParameters()[call.arguments.indexOf(argument)];
    return (
      parameter !== undefined &&
      isPlainString(checker.getTypeOfSymbolAtLocation(parameter, argument))
    );
  });
};

const declarationFinding = (declaration: ts.VariableDeclaration): readonly ts.Node[] =>
  declaration.type !== undefined &&
  declaration.initializer !== undefined &&
  isPlainString(checker.getTypeAtLocation(declaration.type)) &&
  namesTheKeyPath(checker.getTypeAtLocation(declaration.initializer))
    ? [declaration]
    : [];

const describedAt = (sourceFile: ts.SourceFile, node: ts.Node): string => {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${relative(packageRoot, sourceFile.fileName)}:${String(line + 1)}: ${node.getText(sourceFile)}`;
};

const unkeptKeyPaths = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const findings = ts.isCallExpression(node)
      ? callFindings(node)
      : ts.isVariableDeclaration(node)
        ? declarationFinding(node)
        : [];
    for (const finding of findings) {
      if (!insideKeeper(finding)) found.push(describedAt(sourceFile, finding));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

const declaringName = (node: ts.Node): string => {
  let outermost: string | undefined;
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      outermost = current.name.text;
    }
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name !== undefined
    ) {
      outermost = current.name.getText(current.getSourceFile());
    }
  }
  return outermost ?? relative(packageRoot, node.getSourceFile().fileName);
};

const credentialReaders = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === credentialName) {
      found.push(declaringName(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
};

const cliSourceFiles = program
  .getSourceFiles()
  .filter(
    (sourceFile) =>
      sourceFile.fileName.startsWith(join(packageRoot, 'src')) && sourceFile.fileName !== probePath,
  );
const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : unkeptKeyPaths(probe);
const cliFindings = cliSourceFiles.flatMap(unkeptKeyPaths);
const cliCredentialReaders = [...new Set(cliSourceFiles.flatMap(credentialReaders))].sort();

describe('the sealed unlock key path in the CLI package source', () => {
  it('is reported when a node:fs mutator takes it, and when a declared plain string holds it, and not when text reads it', () => {
    expect(probeFindings).toEqual([
      'src/integration/unlock-key-path-probe.ts:4: unlockKeyPath(paths)',
      'src/integration/unlock-key-path-probe.ts:7: unlockKeyPath(paths)',
      'src/integration/unlock-key-path-probe.ts:10: target: string = unlockKeyPath(paths)',
    ]);
  });

  it('is deleted or replaced only inside the SealedUnlockKey class, which links a key without replacing one and discards only the key it linked', () => {
    expect(cliSourceFiles.length).toBeGreaterThan(0);
    expect(cliFindings).toEqual([]);
  });

  it('is the only name built from the sealed credential, apart from its guard, the credential flag and the unit text', () => {
    expect(cliCredentialReaders).toEqual([
      'namesTheUnlockKey',
      'systemUnit',
      'unlockKeyName',
      'unlockKeyPath',
    ]);
  });
});
