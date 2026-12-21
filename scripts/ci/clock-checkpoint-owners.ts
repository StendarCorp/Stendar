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

type Attribution = 'canonical' | 'unrelated' | 'unresolved';

function typeOnlyAliasCheck(checker: ts.TypeChecker): (symbol: ts.Symbol) => boolean {
  const lookup: unknown = Reflect.get(checker, 'getTypeOnlyAliasDeclaration');
  if (typeof lookup !== 'function') {
    throw new TypeError(
      'This TypeScript checker has no getTypeOnlyAliasDeclaration, so type-only exports cannot be told apart from values',
    );
  }
  return (symbol) => {
    if ((symbol.flags & ts.SymbolFlags.Alias) === 0) return false;
    const declaration: unknown = Reflect.apply(lookup, checker, [symbol]);
    return declaration !== undefined;
  };
}

function programScanner(
  program: ts.Program,
  checker: ts.TypeChecker,
  canonical: ts.Symbol | undefined,
) {
  const typeOnly = typeOnlyAliasCheck(checker);
  const attribution = (symbol: ts.Symbol | undefined): Attribution => {
    if (!symbol) return 'unresolved';
    if (typeOnly(symbol)) return 'unrelated';
    const target = unaliasSymbol(symbol, checker);
    if (canonical !== undefined && target === canonical) return 'canonical';
    return checker.isUnknownSymbol(target) ? 'unresolved' : 'unrelated';
  };
  const propertyAttribution = (holder: ts.Node, key: string): Attribution => {
    const type = checker.getTypeAtLocation(holder);
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return 'unresolved';
    return attribution(type.getProperty(key));
  };
  const exportsCanonical = new Map<ts.Symbol, boolean>();
  const sourceExportsCanonical = (file: ts.SourceFile): boolean =>
    canonical?.valueDeclaration?.getSourceFile() === file ||
    file.statements.some((statement) => {
      if (ts.isExportAssignment(statement)) {
        return (
          !statement.isExportEquals &&
          ts.isIdentifier(statement.expression) &&
          attribution(checker.getSymbolAtLocation(statement.expression)) === 'canonical'
        );
      }
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) return false;
      if (!statement.exportClause) {
        return (
          statement.moduleSpecifier !== undefined &&
          moduleExportsCanonical(checker.getSymbolAtLocation(statement.moduleSpecifier))
        );
      }
      return (
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some(
          (specifier) => attribution(checker.getSymbolAtLocation(specifier.name)) === 'canonical',
        )
      );
    });
  const moduleExportsCanonical = (module: ts.Symbol | undefined): boolean => {
    if (!module || canonical === undefined) return false;
    let known = exportsCanonical.get(module);
    if (known === undefined) {
      exportsCanonical.set(module, false);
      known = (module.declarations ?? []).some((declaration) =>
        ts.isSourceFile(declaration)
          ? sourceExportsCanonical(declaration)
          : checker
              .getExportsOfModule(module)
              .some((exported) => attribution(exported) === 'canonical'),
      );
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
        if (attribution(checker.getSymbolAtLocation(specifier.name)) === 'canonical') {
          exportedNames.add(specifier.name.text);
        }
      }
    }
  }
  const namespaceHolders = new Map<ts.Symbol, boolean>();
  const isDynamicImport = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const importsCanonical = (call: ts.CallExpression): boolean => {
    const specifier = call.arguments[0];
    return (
      specifier !== undefined &&
      ts.isStringLiteralLike(specifier) &&
      moduleExportsCanonical(checker.getSymbolAtLocation(specifier))
    );
  };
  const awaited = (node: ts.Expression, outer: ts.Expression): boolean => {
    for (let current: ts.Node = node; current !== outer; current = current.parent) {
      if (ts.isAwaitExpression(current.parent)) return true;
    }
    return false;
  };
  const holdsNamespace = (expression: ts.Expression): boolean => {
    const target = withoutWrappers(expression);
    if (isDynamicImport(target)) return awaited(target, expression) && importsCanonical(target);
    if (!ts.isIdentifier(target)) return false;
    const symbol = checker.getSymbolAtLocation(target);
    if (!symbol || typeOnly(symbol)) return false;
    const resolved = unaliasSymbol(symbol, checker);
    let known = namespaceHolders.get(resolved);
    if (known === undefined) {
      namespaceHolders.set(resolved, false);
      const declaration = resolved.valueDeclaration ?? resolved.declarations?.[0];
      if (resolved.flags & ts.SymbolFlags.Module) {
        known = moduleExportsCanonical(resolved);
      } else if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer
      ) {
        known = holdsNamespace(declaration.initializer);
      } else {
        known = false;
      }
      namespaceHolders.set(resolved, known);
    }
    return known;
  };
  const initializerOf = (pattern: ts.ObjectBindingPattern): ts.Expression | undefined =>
    ts.isVariableDeclaration(pattern.parent) ? pattern.parent.initializer : undefined;
  const outermostWrapper = (node: ts.Expression): ts.Expression => {
    let current = node;
    while (
      ts.isParenthesizedExpression(current.parent) ||
      ts.isAwaitExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent)
    ) {
      current = current.parent;
    }
    return current;
  };
  const namespaceUse = (node: ts.Expression): boolean => {
    const outer = outermostWrapper(node);
    const parent = outer.parent;
    if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
      return parent.expression === outer;
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === outer) {
      return ts.isIdentifier(parent.name) || ts.isObjectBindingPattern(parent.name);
    }
    return ts.isNamespaceImport(parent) || ts.isExportSpecifier(parent);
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
      else findings.forbidden.set(`${at}\0${reference}`, { at, reference });
    };
    const unsupported = (node: ts.Node, reason: string): void => {
      const at = where(node);
      findings.unsupported.set(`${at}\0${reason}`, { at, reason });
    };
    const judge = (
      node: ts.Node,
      result: Attribution,
      candidate: string,
      reference: string,
      unresolved: string,
    ): void => {
      if (result === 'canonical') found(node, reference);
      else if (result === 'unresolved' && exportedNames.has(candidate))
        unsupported(node, unresolved);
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
          } else if (ts.isExportDeclaration(node) && moduleExportsCanonical(module)) {
            if (!node.exportClause) found(node, 're-exports it through export *');
            else if (ts.isNamespaceExport(node.exportClause)) {
              found(node, `re-exports it through export * as ${node.exportClause.name.text}`);
            }
          }
        }
      }
      if (isDynamicImport(node)) {
        const specifier = node.arguments[0];
        if (!specifier || !ts.isStringLiteralLike(specifier)) {
          unsupported(node, 'a dynamic import with a computed specifier was not analysed');
        } else if (!checker.getSymbolAtLocation(specifier)) {
          unsupported(
            specifier,
            `TypeScript cannot resolve ${specifier.getText(file)}, so what it binds was not analysed`,
          );
        } else if (
          importsCanonical(node) &&
          !(awaited(node, outermostWrapper(node)) && namespaceUse(node))
        ) {
          unsupported(
            node,
            'the module namespace from this dynamic import, which exports it, leaves analysis here',
          );
        }
      }
      if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
        const action = ts.isImportSpecifier(node) ? 'imports' : 're-exports';
        const result = attribution(checker.getSymbolAtLocation(node.name));
        judge(
          node,
          result,
          (node.propertyName ?? node.name).text,
          `${action} it as ${node.name.text}`,
          `TypeScript cannot resolve what this ${action} as ${node.name.text}`,
        );
        if (
          ts.isExportSpecifier(node) &&
          result !== 'canonical' &&
          holdsNamespace(
            node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName : node.name,
          )
        ) {
          found(node, `re-exports a module namespace that exports it as ${node.name.text}`);
        }
        return;
      }
      if (ts.isPropertyAccessExpression(node) && exportedNames.has(node.name.text)) {
        judge(
          node.name,
          attribution(checker.getSymbolAtLocation(node.name)),
          node.name.text,
          `reads it as the member ${node.name.text}`,
          `TypeScript cannot resolve the member ${node.name.text}`,
        );
      }
      if (ts.isElementAccessExpression(node)) {
        const literal = expressionKey(node.argumentExpression);
        if (literal === null ? holdsNamespace(node.expression) : exportedNames.has(literal)) {
          const keyType = checker.getTypeAtLocation(node.argumentExpression);
          const key = literal ?? (keyType.isStringLiteral() ? keyType.value : null);
          if (key === null) {
            unsupported(node, 'a computed member reads a module namespace that exports it');
          } else {
            judge(
              node,
              propertyAttribution(node.expression, key),
              key,
              `reads it as the member ${JSON.stringify(key)}`,
              `TypeScript cannot resolve the member ${JSON.stringify(key)}`,
            );
          }
        }
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = node.propertyName ?? node.name;
        const literal = nameKey(name);
        const initializer = initializerOf(node.parent);
        const computed = name.kind === ts.SyntaxKind.ComputedPropertyName ? name : null;
        const fromNamespace = initializer !== undefined && holdsNamespace(initializer);
        if (node.dotDotDotToken) {
          if (fromNamespace) {
            unsupported(
              node,
              'a rest property collects members of a module namespace that exports it',
            );
          }
        } else if (
          literal === null ? computed !== null && fromNamespace : exportedNames.has(literal)
        ) {
          const keyType = computed ? checker.getTypeAtLocation(computed.expression) : null;
          const key = literal ?? (keyType?.isStringLiteral() ? keyType.value : null);
          if (key === null) {
            unsupported(
              node,
              'a computed destructuring key reads a module namespace that exports it',
            );
          } else {
            judge(
              node,
              propertyAttribution(node.parent, key),
              key,
              `destructures it as ${node.name.getText(file)}`,
              `TypeScript cannot resolve what this destructures as ${node.name.getText(file)}`,
            );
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
        if (!declares) {
          judge(
            node,
            attribution(symbol),
            node.text,
            `refers to it as ${node.text}`,
            `TypeScript cannot resolve the name ${node.text}`,
          );
          if (!namespaceUse(node) && holdsNamespace(node)) {
            unsupported(
              node,
              `the module namespace ${node.text}, which exports it, leaves analysis here`,
            );
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  };
}

const emitOnlyOptions: ReadonlySet<string> = new Set([
  'composite',
  'configFilePath',
  'declaration',
  'declarationDir',
  'declarationMap',
  'emitDeclarationOnly',
  'incremental',
  'inlineSourceMap',
  'inlineSources',
  'noEmit',
  'noEmitOnError',
  'outDir',
  'removeComments',
  'rootDir',
  'sourceMap',
  'tsBuildInfoFile',
]);

function resolutionContext(options: ts.CompilerOptions): string {
  return JSON.stringify(
    Object.entries(options)
      .filter(([name]) => !emitOnlyOptions.has(name))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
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
  const analysed = new Map<string, Set<string>>();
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
    const context = resolutionContext(parsed.options);
    const analysedIn = (path: string): boolean => analysed.get(path)?.has(context) ?? false;
    if (parsed.fileNames.map(repositoryPath).every(analysedIn)) continue;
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
      if (!file || file.isDeclarationFile || analysedIn(path)) continue;
      analysed.set(path, (analysed.get(path) ?? new Set()).add(context));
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
