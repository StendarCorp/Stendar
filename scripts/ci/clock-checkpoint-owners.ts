#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  moduleResolutionHost,
  unaliasSymbol,
  workspaceVirtualRoots,
} from './typescript-import-resolver.ts';

const SEALING_FUNCTION = 'observedTrustedClockCheckpoint';
const SEALING_DEFINITION = 'control/src/resources/index.ts';
const SEALING_OWNERS: readonly string[] = [SEALING_DEFINITION, 'control/src/lifecycle/index.ts'];

interface Forbidden {
  readonly at: string;
  readonly reference: string;
}

interface Unsupported {
  readonly at: string;
  readonly reason: string;
}

interface OwnerReport {
  readonly declaration: string | null;
  readonly configurations: readonly string[];
  readonly analysedFiles: number;
  readonly allowed: readonly string[];
  readonly forbidden: readonly Forbidden[];
  readonly unsupported: readonly Unsupported[];
}

interface ScanRequest {
  readonly repoRoot: string;
  readonly configurations: readonly string[];
  readonly trackedFiles: readonly string[];
}

const forbiddenReason = `only ${SEALING_OWNERS.join(' and ')} may seal an observed trusted clock checkpoint`;

const byPosition = (left: string, right: string): number =>
  left.localeCompare(right, 'en', { numeric: true });

interface Findings {
  readonly forbidden: Map<string, Forbidden>;
  readonly allowedAt: Set<string>;
  readonly unsupported: Map<string, Unsupported>;
}

function isTypeOnlyPosition(node: ts.Node): boolean {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return true;
  if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.isTypeOnly) return true;
  if (ts.isImportClause(node) && node.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  if (ts.isExportDeclaration(node) && node.isTypeOnly) return true;
  if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return true;
  return ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword;
}

function withoutWrappers(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAwaitExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function expressionKey(expression: ts.Expression): string | null {
  const target = withoutWrappers(expression);
  return ts.isStringLiteralLike(target) || ts.isNumericLiteral(target) ? target.text : null;
}

function nameKey(name: ts.PropertyName | ts.BindingName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return ts.isComputedPropertyName(name) ? expressionKey(name.expression) : null;
}

function programScanner(
  program: ts.Program,
  checker: ts.TypeChecker,
  canonical: ts.Symbol | undefined,
) {
  const resolvesToCanonical = (symbol: ts.Symbol | undefined): boolean =>
    canonical !== undefined && symbol !== undefined && unaliasSymbol(symbol, checker) === canonical;
  const exportsCanonical = new Map<ts.Symbol, boolean>();
  const moduleExportsCanonical = (module: ts.Symbol | undefined): boolean => {
    if (!module || canonical === undefined) return false;
    let known = exportsCanonical.get(module);
    if (known === undefined) {
      known = checker.getExportsOfModule(module).some((exported) => resolvesToCanonical(exported));
      exportsCanonical.set(module, known);
    }
    return known;
  };
  const exportedNames = new Set([SEALING_FUNCTION]);
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || program.isSourceFileFromExternalLibrary(file)) continue;
    for (const statement of file.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.exportClause) continue;
      if (!ts.isNamedExports(statement.exportClause)) continue;
      for (const specifier of statement.exportClause.elements) {
        if (resolvesToCanonical(checker.getSymbolAtLocation(specifier.name))) {
          exportedNames.add(specifier.name.text);
        }
      }
    }
  }
  const namespaceHolders = new Map<ts.Symbol, boolean>();
  const holdsNamespace = (expression: ts.Expression, depth = 0): boolean => {
    const target = withoutWrappers(expression);
    if (ts.isCallExpression(target) && target.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = target.arguments[0];
      return (
        specifier !== undefined &&
        ts.isStringLiteralLike(specifier) &&
        moduleExportsCanonical(checker.getSymbolAtLocation(specifier))
      );
    }
    if (!ts.isIdentifier(target) || depth > 8) return false;
    const symbol = checker.getSymbolAtLocation(target);
    if (!symbol) return false;
    let known = namespaceHolders.get(symbol);
    if (known === undefined) {
      namespaceHolders.set(symbol, false);
      const declaration = symbol.declarations?.[0];
      if (declaration && ts.isNamespaceImport(declaration)) {
        known = moduleExportsCanonical(checker.getAliasedSymbol(symbol));
      } else if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer
      ) {
        known = holdsNamespace(declaration.initializer, depth + 1);
      } else {
        known = false;
      }
      namespaceHolders.set(symbol, known);
    }
    return known;
  };
  const initializerOf = (pattern: ts.ObjectBindingPattern): ts.Expression | undefined =>
    ts.isVariableDeclaration(pattern.parent) ? pattern.parent.initializer : undefined;
  const namespaceUse = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
      return parent.expression === node;
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      return ts.isIdentifier(parent.name) || ts.isObjectBindingPattern(parent.name);
    }
    return (
      ts.isNamespaceImport(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isAwaitExpression(parent)
    );
  };

  return (
    file: ts.SourceFile,
    where: (node: ts.Node) => string,
    allowed: boolean,
    findings: Findings,
  ) => {
    const found = (node: ts.Node, reference: string): void => {
      const at = where(node);
      if (allowed) findings.allowedAt.add(at);
      else findings.forbidden.set(at, { at, reference });
    };
    const unsupported = (node: ts.Node, reason: string): void => {
      const at = where(node);
      findings.unsupported.set(at, { at, reason });
    };
    const visit = (node: ts.Node): void => {
      if (isTypeOnlyPosition(node)) return;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier;
        const bindsValues = ts.isExportDeclaration(node) || node.importClause !== undefined;
        if (specifier && bindsValues) {
          const module = checker.getSymbolAtLocation(specifier);
          if (!module) {
            unsupported(
              specifier,
              `TypeScript cannot resolve ${specifier.getText(file)}, so what it binds was not analysed`,
            );
          } else if (
            ts.isExportDeclaration(node) &&
            !node.exportClause &&
            moduleExportsCanonical(module)
          ) {
            found(node, `re-exports it through export *`);
          }
        }
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = node.arguments[0];
        if (!specifier || !ts.isStringLiteralLike(specifier)) {
          unsupported(node, 'a dynamic import with a computed specifier was not analysed');
        } else if (!checker.getSymbolAtLocation(specifier)) {
          unsupported(
            specifier,
            `TypeScript cannot resolve ${specifier.getText(file)}, so what it binds was not analysed`,
          );
        }
      }
      if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
        if (resolvesToCanonical(checker.getSymbolAtLocation(node.name))) {
          found(
            node,
            `${ts.isImportSpecifier(node) ? 'imports' : 're-exports'} it as ${node.name.text}`,
          );
        }
        return;
      }
      if (ts.isPropertyAccessExpression(node) && exportedNames.has(node.name.text)) {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (resolvesToCanonical(symbol))
          found(node.name, `reads it as the member ${node.name.text}`);
        else if (!symbol && node.name.text === SEALING_FUNCTION) {
          unsupported(node.name, `TypeScript cannot resolve the member ${node.name.text}`);
        }
      }
      if (ts.isElementAccessExpression(node)) {
        const literal = expressionKey(node.argumentExpression);
        if (literal === null ? holdsNamespace(node.expression) : exportedNames.has(literal)) {
          const keyType = checker.getTypeAtLocation(node.argumentExpression);
          const key = literal ?? (keyType.isStringLiteral() ? keyType.value : null);
          if (key === null) {
            unsupported(node, 'a computed member reads a module namespace that exports it');
          } else if (
            resolvesToCanonical(checker.getTypeAtLocation(node.expression).getProperty(key))
          ) {
            found(node, `reads it as the member ${JSON.stringify(key)}`);
          }
        }
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = node.propertyName ?? node.name;
        const literal = nameKey(name);
        const initializer = initializerOf(node.parent);
        const computed = name.kind === ts.SyntaxKind.ComputedPropertyName ? name : null;
        if (
          literal === null
            ? computed !== null && initializer !== undefined && holdsNamespace(initializer)
            : exportedNames.has(literal)
        ) {
          const keyType = computed ? checker.getTypeAtLocation(computed.expression) : null;
          const key = literal ?? (keyType?.isStringLiteral() ? keyType.value : null);
          if (key === null) {
            unsupported(
              node,
              'a computed destructuring key reads a module namespace that exports it',
            );
          } else if (resolvesToCanonical(checker.getTypeAtLocation(node.parent).getProperty(key))) {
            found(node, `destructures it as ${node.name.getText(file)}`);
          }
        }
        if (computed) visit(computed.expression);
        if (!ts.isIdentifier(node.name)) visit(node.name);
        if (node.initializer) visit(node.initializer);
        return;
      }
      if (
        ts.isIdentifier(node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      ) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
        const declares = symbol?.declarations?.some(
          (declaration) => ts.getNameOfDeclaration(declaration) === node,
        );
        if (resolvesToCanonical(symbol) && !declares) {
          found(node, `refers to it as ${node.text}`);
        } else if (!symbol && node.text === SEALING_FUNCTION) {
          unsupported(node, `TypeScript cannot resolve the name ${node.text}`);
        } else if (!declares && !namespaceUse(node) && holdsNamespace(node)) {
          unsupported(
            node,
            `the module namespace ${node.text}, which exports it, leaves analysis here`,
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  };
}

function canonicalSymbol(
  program: ts.Program,
  checker: ts.TypeChecker,
  repoRoot: string,
): ts.Symbol | undefined {
  const definition = program.getSourceFile(join(repoRoot, SEALING_DEFINITION));
  const module = definition && checker.getSymbolAtLocation(definition);
  const exported = module && checker.tryGetMemberInModuleExports(SEALING_FUNCTION, module);
  return exported && unaliasSymbol(exported, checker);
}

function scanSealingReferences({
  repoRoot,
  configurations,
  trackedFiles,
}: ScanRequest): OwnerReport {
  const virtualRoots = workspaceVirtualRoots(repoRoot);
  const host = moduleResolutionHost(repoRoot, virtualRoots);
  const remembered = <Value>(
    read: (requested: string) => Value,
  ): ((requested: string) => Value) => {
    const known = new Map<string, Value>();
    return (requested) => {
      if (!known.has(requested)) known.set(requested, read(requested));
      return known.get(requested) as Value;
    };
  };
  const fileExists = remembered(host.fileExists);
  const directoryExists = remembered(host.directoryExists);
  const realpath = remembered(host.realpath);
  const forbidden = new Map<string, Forbidden>();
  const unsupported = new Map<string, Unsupported>();
  const allowedAt = new Set<string>();
  const analysed = new Set<string>();
  const scanned: string[] = [];
  const parsedFiles = new Map<string, ts.SourceFile | undefined>();
  let declaration: string | null = null;
  const repositoryPath = (file: string): string => relative(repoRoot, resolve(file));
  for (const configuration of configurations) {
    const diagnostics: ts.Diagnostic[] = [];
    const parsed = ts.getParsedCommandLineOfConfigFile(
      join(repoRoot, configuration),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic(diagnostic) {
          diagnostics.push(diagnostic);
        },
      },
    );
    diagnostics.push(...(parsed?.errors ?? []));
    if (!parsed || diagnostics.length) {
      const reason = diagnostics
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '))
        .join(' ');
      unsupported.set(configuration, {
        at: configuration,
        reason: `TypeScript cannot use this configuration, so its files were not analysed: ${reason}`,
      });
      continue;
    }
    const rootPaths = parsed.fileNames.map(repositoryPath);
    if (rootPaths.every((path) => analysed.has(path))) continue;
    scanned.push(configuration);
    const compilerHost = ts.createCompilerHost(parsed.options, true);
    compilerHost.fileExists = fileExists;
    compilerHost.readFile = host.readFile;
    compilerHost.directoryExists = directoryExists;
    compilerHost.getDirectories = host.getDirectories;
    compilerHost.realpath = realpath;
    compilerHost.getCurrentDirectory = host.getCurrentDirectory;
    const parse = compilerHost.getSourceFile;
    compilerHost.getSourceFile = (fileName, settings, onError, fresh) => {
      const { languageVersion, impliedNodeFormat } =
        typeof settings === 'object' ? settings : { languageVersion: settings };
      const key = `${fileName}\0${languageVersion}\0${impliedNodeFormat}`;
      if (!parsedFiles.has(key)) parsedFiles.set(key, parse(fileName, settings, onError, fresh));
      return parsedFiles.get(key);
    };
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      host: compilerHost,
    });
    const checker = program.getTypeChecker();
    const canonical = canonicalSymbol(program, checker, repoRoot);
    const scan = programScanner(program, checker, canonical);
    const canonicalDeclaration = canonical?.valueDeclaration;
    if (canonicalDeclaration && declaration === null) {
      const start = canonicalDeclaration
        .getSourceFile()
        .getLineAndCharacterOfPosition(canonicalDeclaration.getStart());
      declaration = `${SEALING_DEFINITION}:${start.line + 1}`;
    }
    for (const rootName of parsed.fileNames) {
      const file = program.getSourceFile(rootName);
      const path = repositoryPath(rootName);
      if (!file || file.isDeclarationFile || analysed.has(path)) continue;
      analysed.add(path);
      const where = (node: ts.Node): string => {
        const start = file.getLineAndCharacterOfPosition(node.getStart(file));
        return `${path}:${start.line + 1}:${start.character + 1}`;
      };
      scan(file, where, SEALING_OWNERS.includes(path), { forbidden, allowedAt, unsupported });
    }
  }
  if (declaration === null) {
    unsupported.set(SEALING_DEFINITION, {
      at: SEALING_DEFINITION,
      reason: `no scanned configuration declares the exported value ${SEALING_FUNCTION}`,
    });
  }
  for (const tracked of trackedFiles) {
    if (/\.(?:[cm]?ts|tsx)$/.test(tracked) && !/\.d\.[cm]?ts$/.test(tracked)) {
      if (!analysed.has(tracked)) {
        unsupported.set(tracked, {
          at: tracked,
          reason: 'no scanned TypeScript configuration includes this file',
        });
      }
    }
  }
  const byPlace = <Entry extends { readonly at: string }>(entries: Iterable<Entry>): Entry[] =>
    [...entries].sort((left, right) => byPosition(left.at, right.at));
  return {
    declaration,
    configurations: scanned,
    analysedFiles: analysed.size,
    allowed: [...allowedAt].sort(byPosition),
    forbidden: byPlace(forbidden.values()),
    unsupported: byPlace(unsupported.values()),
  };
}

function workspaceConfigurations(trackedFiles: readonly string[]): string[] {
  const configurations = trackedFiles.filter((file) => /(?:^|\/)tsconfig\.json$/.test(file));
  const rank = (configuration: string): number =>
    configuration === 'tsconfig.json' ? 0 : configuration.includes('/tests/') ? 1 : 2;
  return configurations.sort(
    (left, right) => rank(left) - rank(right) || left.localeCompare(right),
  );
}

function formatOwnerReport(report: OwnerReport): string {
  const status =
    report.forbidden.length > 0
      ? 'forbidden references found'
      : report.unsupported.length > 0
        ? 'incomplete: some code was not analysed, so this is not a clean result'
        : 'clean';
  return [
    `Trusted clock checkpoint owners: ${status}.`,
    `Sealing function: ${SEALING_FUNCTION} declared at ${report.declaration ?? 'an unresolved place'}.`,
    `Analysed ${report.analysedFiles} files from ${report.configurations.length} TypeScript configurations.`,
    `Allowed owner references (${report.allowed.length}):`,
    ...report.allowed.map((at) => `  ${at}`),
    `Forbidden references (${report.forbidden.length}):`,
    ...report.forbidden.map(
      ({ at, reference }) =>
        `  ${at} ${reference}, which resolves to ${SEALING_FUNCTION} at ${report.declaration ?? SEALING_DEFINITION}; ${forbiddenReason}.`,
    ),
    `Not analysed (${report.unsupported.length}):`,
    ...report.unsupported.map(({ at, reason }) => `  ${at} ${reason}.`),
  ].join('\n');
}

function ownerReportFailed(report: OwnerReport): boolean {
  return report.forbidden.length > 0 || report.unsupported.length > 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const reportOnly = process.argv.includes('--report');
  const repoRoot = process.cwd();
  const started = performance.now();
  const trackedFiles = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const report = scanSealingReferences({
    repoRoot,
    configurations: workspaceConfigurations(trackedFiles),
    trackedFiles,
  });
  process.stdout.write(`${formatOwnerReport(report)}\n`);
  process.stdout.write(
    `Took ${Math.round(performance.now() - started)} ms.${reportOnly ? ' Reporting mode: the result does not fail this command.' : ''}\n`,
  );
  if (!reportOnly && ownerReportFailed(report)) process.exitCode = 1;
}
