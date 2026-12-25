import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics, packageRoot, probeDirectory, probeProgram } from './type-probe.js';

const keyErrors = compileDiagnostics(
  `import { openSync, renameSync, rmSync, truncateSync } from 'node:fs';
import { UnlockKeyPath } from './unlock-key.js';
import type { SystemHost } from './system-install.js';
declare const host: SystemHost;
declare const directory: string;`,
  {
    reported: `const shown = \`the key is \${UnlockKeyPath.of(directory).reportedPath}\`;
void shown;`,
    removed: `rmSync(UnlockKeyPath.of(directory), { force: true });`,
    replaced: `renameSync('/tmp/staged', UnlockKeyPath.of(directory));`,
    truncated: `truncateSync(UnlockKeyPath.of(directory));`,
    opened: `openSync(UnlockKeyPath.of(directory), 'w');`,
    commanded: `void host.computer.ask(['getent', 'passwd', UnlockKeyPath.of(directory)]);`,
    cast: `rmSync(UnlockKeyPath.of(directory) as string, { force: true });`,
    held: `const target: string = UnlockKeyPath.of(directory);`,
    minted: `void new UnlockKeyPath('/etc/credstore.encrypted/stendar.unlock-key');`,
  },
);

const discardErrors = compileDiagnostics(
  `import { SealedUnlockKey, UnlockKeyPath, type SealingHost } from './unlock-key.js';
declare const host: SealingHost;
declare const directory: string;
declare const key: Buffer;`,
  {
    published: `const sealed = await UnlockKeyPath.of(directory).seal(host, key);
if (sealed instanceof SealedUnlockKey) sealed.discard();`,
    minted: `new SealedUnlockKey(UnlockKeyPath.of(directory).reportedPath, Buffer.alloc(32)).discard();`,
  },
);

const keeperFile = join(probeDirectory, 'unlock-key.ts');
const probePath = join(probeDirectory, 'unlock-key-probe.ts');
const probeSource = [
  "import { rmSync } from 'node:fs';",
  "import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';",
  "import { UnlockKeyPath } from './unlock-key.js';",
  'export const unclaimedUnlockKey = (directory: string): { readonly path: string } => ({',
  '  path: UnlockKeyPath.of(directory).reportedPath,',
  '});',
  'export const removeKey = (directory: string): void => {',
  '  const target = UnlockKeyPath.of(directory).reportedPath;',
  '  rmSync(target, { force: true });',
  '};',
  'export const removeTemplatedKey = (directory: string): void => {',
  '  rmSync(`${UnlockKeyPath.of(directory).reportedPath}`, { force: true });',
  '};',
  'export const removeReportedKey = (directory: string): void => {',
  '  const refusal = { path: UnlockKeyPath.of(directory).reportedPath };',
  '  rmSync(refusal.path, { force: true });',
  '};',
  'export const namedKey = (directory: string): string =>',
  '  `${directory}/${SYSTEM_INSTALLATION.unlockKeyCredential}`;',
  "export const literalKey = (): string => 'stendar.unlock-key';",
  'export const templatedKey = (directory: string): string => `${directory}/stendar.unlock-key`;',
  "export const elementKey = (): string => SYSTEM_INSTALLATION['unlockKeyCredential'];",
  'export const destructuredKey = (): string => {',
  '  const { unlockKeyCredential } = SYSTEM_INSTALLATION;',
  '  return unlockKeyCredential;',
  '};',
  'export const shownKey = (directory: string): string =>',
  '  `the key is ${UnlockKeyPath.of(directory).reportedPath}`;',
  'export const reportedKey = (directory: string): { readonly path: string } => ({',
  '  path: UnlockKeyPath.of(directory).reportedPath,',
  '});',
  'export const retainedUnlockKey = (directory: string): void => {',
  '  const removing = (): void => {',
  '    rmSync(UnlockKeyPath.of(directory).reportedPath, { force: true });',
  '  };',
  '  removing();',
  '};',
  'export const sneakyKey = (directory: string): void => {',
  '  const retainedUnlockKey = UnlockKeyPath.of(directory).reportedPath;',
  '  rmSync(retainedUnlockKey, { force: true });',
  '};',
  'export const forEachKey = (directories: readonly string[]): void => {',
  '  const unclaimedUnlockKey = (): void => {',
  '    directories.forEach((directory) => rmSync(UnlockKeyPath.of(directory).reportedPath));',
  '  };',
  '  unclaimedUnlockKey();',
  '};',
  '',
].join('\n');

const program = probeProgram({
  probes: new Map([[probePath, probeSource]]),
  withPackageSources: true,
});

const credentialName = 'unlockKeyCredential';
const credentialLiteral = 'stendar.unlock-key';
const pathAccessor = 'reportedPath';
const credentialReaders = new Set(['systemUnit']);
const pathReaders = new Set(['unclaimedUnlockKey', 'retainedUnlockKey']);

const describedAt = (sourceFile: ts.SourceFile, node: ts.Node): string => {
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${relative(packageRoot, sourceFile.fileName)}:${String(line + 1)}: ${node.getText(sourceFile)}`;
};

const declaresFunction = (node: ts.VariableDeclaration): boolean =>
  node.initializer !== undefined &&
  (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer));

const declaredName = (node: ts.Node): string | undefined => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return declaresFunction(node) ? node.name.text : undefined;
  }
  return (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
    ? node.name.text
    : undefined;
};

const anonymousFunction = (node: ts.Node): boolean =>
  (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
  !ts.isVariableDeclaration(node.parent);

const declaringName = (ancestors: readonly ts.Node[]): string | undefined =>
  [...ancestors]
    .reverse()
    .map((node) => (anonymousFunction(node) ? '' : declaredName(node)))
    .find((name) => name !== undefined);

const namesTheCredential = (node: ts.Node): boolean => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === credentialName;
  if (ts.isElementAccessExpression(node)) {
    const argument = node.argumentExpression;
    return ts.isStringLiteralLike(argument) && argument.text === credentialName;
  }
  return (
    ts.isBindingElement(node) &&
    ts.isIdentifier(node.name) &&
    (node.propertyName === undefined
      ? node.name.text === credentialName
      : ts.isIdentifier(node.propertyName) && node.propertyName.text === credentialName)
  );
};

const writesTheCredential = (node: ts.Node): boolean =>
  (ts.isStringLiteralLike(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node)) &&
  node.text.includes(credentialLiteral);

const unkeptKeyPaths = (sourceFile: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node, ancestors: readonly ts.Node[]): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === pathAccessor) {
      const declaration = declaringName(ancestors);
      if (declaration === undefined || !pathReaders.has(declaration)) {
        found.push(describedAt(sourceFile, node));
      }
    }
    if (namesTheCredential(node)) {
      const declaration = declaringName(ancestors);
      if (declaration === undefined || !credentialReaders.has(declaration)) {
        found.push(describedAt(sourceFile, node));
      }
    }
    if (writesTheCredential(node)) found.push(describedAt(sourceFile, node));
    const nested = [...ancestors, node];
    ts.forEachChild(node, (child) => {
      visit(child, nested);
    });
  };
  visit(sourceFile, []);
  return found;
};

const cliSourceFiles = program
  .getSourceFiles()
  .filter(
    (sourceFile) =>
      sourceFile.fileName.startsWith(join(packageRoot, 'src')) &&
      sourceFile.fileName !== probePath &&
      sourceFile.fileName !== keeperFile,
  );
const probe = program.getSourceFile(probePath);
const probeFindings = probe === undefined ? [] : unkeptKeyPaths(probe);
const cliFindings = cliSourceFiles.flatMap(unkeptKeyPaths);

describe('the sealed unlock key path', () => {
  it('reads as text where a message or a refusal shows it', () => {
    expect(keyErrors.reported).toStrictEqual([]);
  });

  it.each([
    ['removed', diagnosticCodes.argumentNotAssignable],
    ['replaced', diagnosticCodes.argumentNotAssignable],
    ['truncated', diagnosticCodes.argumentNotAssignable],
    ['opened', diagnosticCodes.argumentNotAssignable],
    ['commanded', diagnosticCodes.typeNotAssignable],
    ['cast', diagnosticCodes.uncheckedConversion],
    ['held', diagnosticCodes.typeNotAssignable],
    ['minted', diagnosticCodes.privateConstructor],
  ] as const)('refuses to compile where a %s path leaves its keeper', (probed, code) => {
    expect(codesOf(keyErrors[probed])).toStrictEqual([code]);
  });

  it('is reported when source outside its keeper reads the path, names the sealed credential or writes its file name, wherever the read hides, unless the innermost function around it is a named message builder', () => {
    expect(probeFindings).toEqual([
      'src/integration/unlock-key-probe.ts:8: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:12: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:15: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:19: SYSTEM_INSTALLATION.unlockKeyCredential',
      "src/integration/unlock-key-probe.ts:20: 'stendar.unlock-key'",
      'src/integration/unlock-key-probe.ts:21: }/stendar.unlock-key`',
      "src/integration/unlock-key-probe.ts:22: SYSTEM_INSTALLATION['unlockKeyCredential']",
      'src/integration/unlock-key-probe.ts:24: unlockKeyCredential',
      'src/integration/unlock-key-probe.ts:28: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:30: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:34: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:39: UnlockKeyPath.of(directory).reportedPath',
      'src/integration/unlock-key-probe.ts:44: UnlockKeyPath.of(directory).reportedPath',
    ]);
  });

  it('is read outside unlock-key.ts in interfaces/cli/src only by the refusal builders that show it', () => {
    expect(cliSourceFiles.length).toBeGreaterThan(0);
    expect(cliFindings).toEqual([]);
  });
});

describe('the removal of a sealed unlock key', () => {
  it('compiles only on a key a publish linked without replacing one, never on one built from its path', () => {
    expect(discardErrors.published).toStrictEqual([]);
    expect(codesOf(discardErrors.minted)).toStrictEqual([diagnosticCodes.privateConstructor]);
  });
});
