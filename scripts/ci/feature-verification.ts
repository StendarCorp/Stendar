import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Schema } from 'effect';
import ts from 'typescript';

import { changeMessages, changeRanges, changeWaivers } from './change-trailers.ts';
import { contains, modulesPath, parseModules } from './modules.ts';
import { reviewGitText as git, reviewReader, type ReviewReader } from './review-git.ts';
import { parseScript } from './typescript-source.ts';

const policySchema = Schema.Struct({
  featureMapRoot: Schema.String,
  scenarioRoot: Schema.String,
  exemptionTrailer: Schema.String,
  excludedRoots: Schema.Array(Schema.String),
  excludedSegments: Schema.Array(Schema.String),
  launcherPaths: Schema.Struct({ http: Schema.String, stdio: Schema.String }),
  watchedButUnused: Schema.Array(Schema.String),
  interfaceSurfaces: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      moduleIds: Schema.Array(Schema.String),
      declarations: Schema.Array(
        Schema.Union([
          Schema.Struct({
            kind: Schema.Literal('call'),
            callee: Schema.Literals(['method', 'method-or-function']),
            names: Schema.Array(Schema.String),
            arguments: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
          }),
          Schema.Struct({
            kind: Schema.Literal('constant'),
            suffixes: Schema.Array(Schema.String),
          }),
          Schema.Struct({
            kind: Schema.Literal('property'),
            names: Schema.Array(Schema.String),
            suffixes: Schema.Array(Schema.String),
          }),
        ]),
      ),
    }),
  ),
});

const policy = Schema.decodeUnknownSync(policySchema)(
  JSON.parse(readFileSync(new URL('./feature-verification.json', import.meta.url), 'utf8')),
);

type ModuleRecord = ReturnType<typeof parseModules>[number];

type DeclarationRule = (typeof policy.interfaceSurfaces)[number]['declarations'][number];

interface SurfaceRoots {
  readonly kind: string;
  readonly roots: readonly string[];
  readonly declarations: readonly DeclarationRule[];
}

interface Revision {
  readonly reader: Pick<ReviewReader, 'file'>;
  readonly commit: string;
}

interface InterfaceSurface {
  readonly kind: string;
  readonly declarations: ReadonlyMap<string, number>;
}

export interface FeatureSurface {
  readonly operations: ReadonlyMap<string, string>;
  readonly interfaces: ReadonlyMap<string, InterfaceSurface>;
}

export interface FeatureVerification {
  readonly verdict: 'not-applicable' | 'covered' | 'exempt' | 'missing';
  readonly changes: readonly string[];
  readonly changedScenarios: readonly string[];
  readonly exemptions: readonly string[];
  readonly failures: readonly string[];
}

const launcherFlagPrefix = 'launcher flag ';

function isProductSource(path: string): boolean {
  return (
    !policy.excludedRoots.some((root) => contains(root, path)) &&
    !path.split('/').some((part) => policy.excludedSegments.includes(part))
  );
}

const readAt = ({ reader, commit }: Revision, path: string) => reader.file(commit, path);

export function modulesAt(revision: Revision): readonly ModuleRecord[] | undefined {
  const source = readAt(revision, modulesPath);
  return source === undefined ? undefined : parseModules(source);
}

const closingTokens = new Set([
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
]);

const isJsDoc = (node: ts.Node): boolean =>
  node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;

function canonicalText(
  node: ts.Node,
  source: ts.SourceFile,
  resolvedSelectors?: ReadonlySet<ts.Node>,
  reference?: (identifier: ts.Identifier) => string | undefined,
): string {
  const declarationName =
    ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ? node.name : undefined;
  const tokens: { readonly kind: ts.SyntaxKind; readonly text: string }[] = [];
  const read = (current: ts.Node): void => {
    if (current === declarationName || isJsDoc(current) || resolvedSelectors?.has(current)) return;
    const children = current.getChildren(source);
    if (children.length > 0) {
      children.forEach(read);
      return;
    }
    if (current.kind === ts.SyntaxKind.EndOfFileToken) return;
    if (
      reference &&
      ts.isIdentifier(current) &&
      ((ts.isShorthandPropertyAssignment(current.parent) && current.parent.name === current) ||
        (ts.isBindingElement(current.parent) &&
          current.parent.name === current &&
          ts.isObjectBindingPattern(current.parent.parent) &&
          !current.parent.propertyName &&
          !current.parent.dotDotDotToken))
    ) {
      tokens.push(
        { kind: current.kind, text: current.text },
        { kind: ts.SyntaxKind.ColonToken, text: ':' },
      );
    }
    if (closingTokens.has(current.kind) && tokens.at(-1)?.kind === ts.SyntaxKind.CommaToken)
      tokens.pop();
    tokens.push({
      kind: current.kind,
      text:
        (ts.isIdentifier(current) ? reference?.(current) : undefined) ??
        (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)
          ? JSON.stringify(current.text)
          : current.getText(source)),
    });
  };
  read(node);
  return tokens.map(({ text }) => text).join(' ');
}

function nameOf(node: ts.Node): string | undefined {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isPrivateIdentifier(node)
    ? node.text
    : undefined;
}

function calleeName(
  callee: ts.Expression,
  form: Extract<DeclarationRule, { readonly kind: 'call' }>['callee'],
): string | undefined {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return form === 'method-or-function' ? nameOf(callee) : undefined;
}

function matches(
  name: string | undefined,
  {
    names = [],
    suffixes = [],
  }: { readonly names?: readonly string[]; readonly suffixes?: readonly string[] },
): name is string {
  return (
    name !== undefined && (names.includes(name) || suffixes.some((suffix) => name.endsWith(suffix)))
  );
}

function declarationOf(
  node: ts.Node,
  rule: DeclarationRule,
  source: ts.SourceFile,
): string | undefined {
  switch (rule.kind) {
    case 'call': {
      if (!ts.isCallExpression(node)) return undefined;
      const name = calleeName(node.expression, rule.callee);
      if (!matches(name, rule)) return undefined;
      const given = node.arguments.slice(0, rule.arguments ?? node.arguments.length);
      return `${name}(${given.map((argument) => canonicalText(argument, source)).join(', ')})`;
    }
    case 'constant': {
      if (
        !(
          ts.isVariableDeclaration(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isEnumMember(node)
        ) ||
        node.initializer === undefined
      )
        return undefined;
      const name = nameOf(node.name);
      if (!matches(name, rule)) return undefined;
      return `${name} = ${canonicalText(node.initializer, source)}`;
    }
    case 'property': {
      if (ts.isShorthandPropertyAssignment(node)) {
        const name = nameOf(node.name);
        return matches(name, rule) ? name : undefined;
      }
      if (!ts.isPropertyAssignment(node)) return undefined;
      const name = nameOf(node.name);
      if (!matches(name, rule)) return undefined;
      return `${name}: ${canonicalText(node.initializer, source)}`;
    }
  }
}

function httpLauncherFlags(source: ts.SourceFile): string[] {
  const parseArgsImports = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== 'node:util'
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const specifier of bindings.elements) {
      if ((specifier.propertyName ?? specifier.name).text === 'parseArgs')
        parseArgsImports.add(specifier.name.text);
    }
  }

  const flags: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      parseArgsImports.has(node.expression.text)
    ) {
      const config = node.arguments[0];
      if (config !== undefined && ts.isObjectLiteralExpression(config)) {
        for (const property of config.properties) {
          if (
            !ts.isPropertyAssignment(property) ||
            nameOf(property.name) !== 'options' ||
            !ts.isObjectLiteralExpression(property.initializer)
          )
            continue;
          for (const option of property.initializer.properties) {
            if (!ts.isPropertyAssignment(option) && !ts.isShorthandPropertyAssignment(option))
              continue;
            const key = option.name;
            const name = ts.isComputedPropertyName(key)
              ? ts.isStringLiteral(key.expression) ||
                ts.isNoSubstitutionTemplateLiteral(key.expression)
                ? key.expression.text
                : undefined
              : nameOf(key);
            if (name !== undefined) flags.push(`--${name}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return flags;
}

function stdioLauncherFlags(source: ts.SourceFile): string[] {
  const flags: string[] = [];
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      (statement.declarationList.flags & ts.NodeFlags.Const) === 0
    )
      continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(name) &&
        name.text.endsWith('_FLAG') &&
        initializer !== undefined &&
        (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) &&
        /^--[a-z][a-z0-9-]*$/.test(initializer.text)
      )
        flags.push(initializer.text);
    }
  }
  return flags;
}

function launcherFlags(path: string, source: ts.SourceFile): string[] {
  if (path === policy.launcherPaths.http) return httpLauncherFlags(source);
  if (path === policy.launcherPaths.stdio) return stdioLauncherFlags(source);
  return [];
}

function declarationsIn(source: ts.SourceFile, rules: readonly DeclarationRule[]): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    for (const rule of rules) {
      const text = declarationOf(node, rule, source);
      if (text !== undefined) found.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function interfaceDeclarations({
  path,
  source,
  declarations,
}: {
  readonly path: string;
  readonly source: string | undefined;
  readonly declarations: readonly DeclarationRule[];
}): Map<string, number> {
  const counts = new Map<string, number>();
  const parsed = source === undefined ? undefined : parseScript(path, source);
  if (parsed === undefined) return counts;
  for (const text of declarationsIn(parsed, declarations)) {
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  for (const flag of launcherFlags(path, parsed)) counts.set(`${launcherFlagPrefix}${flag}`, 1);
  return counts;
}

function operationsOf(modules: readonly ModuleRecord[]): Map<string, string> {
  const operations = new Map<string, string>();
  for (const module of modules) {
    for (const registration of module.registrations ?? []) {
      if (isProductSource(registration.sourcePath)) {
        operations.set(
          registration.namespace,
          JSON.stringify({ ownerModuleId: module.id, ...registration }),
        );
      }
    }
  }
  return operations;
}

function interfacesAt(
  revision: Revision,
  surfaces: readonly SurfaceRoots[],
  paths: readonly string[],
): Map<string, InterfaceSurface> {
  const interfaces = new Map<string, InterfaceSurface>();
  for (const path of paths) {
    if (!isProductSource(path)) continue;
    const surface = surfaces.find(({ roots }) => roots.some((root) => contains(root, path)));
    if (surface === undefined) continue;
    interfaces.set(path, {
      kind: surface.kind,
      declarations: interfaceDeclarations({
        path,
        source: readAt(revision, path),
        declarations: surface.declarations,
      }),
    });
  }
  return interfaces;
}

function featureSurfaces({
  before,
  after,
  changedPaths,
}: {
  readonly before: Revision;
  readonly after: Revision;
  readonly changedPaths: readonly string[];
}): { readonly before: FeatureSurface; readonly after: FeatureSurface } {
  const beforeModules = modulesAt(before) ?? [];
  const afterModules = modulesAt(after) ?? [];
  const surfaces = policy.interfaceSurfaces.map(({ kind, moduleIds, declarations }) => ({
    kind,
    declarations,
    roots: [
      ...new Set(
        [...beforeModules, ...afterModules]
          .filter((module) => moduleIds.includes(module.id))
          .flatMap((module) => module.roots),
      ),
    ],
  }));
  return {
    before: {
      operations: operationsOf(beforeModules),
      interfaces: interfacesAt(before, surfaces, changedPaths),
    },
    after: {
      operations: operationsOf(afterModules),
      interfaces: interfacesAt(after, surfaces, changedPaths),
    },
  };
}

function changedDeclarations(
  before: InterfaceSurface | undefined,
  after: InterfaceSurface | undefined,
): string[] {
  const empty = new Map<string, number>();
  const left = before?.declarations ?? empty;
  const right = after?.declarations ?? empty;
  return [...new Set([...left.keys(), ...right.keys()])].filter(
    (text) => left.get(text) !== right.get(text),
  );
}

export function featureChanges({
  changedPaths,
  before,
  after,
}: {
  readonly changedPaths: readonly string[];
  readonly before: FeatureSurface;
  readonly after: FeatureSurface;
}): string[] {
  const changes: string[] = [];
  for (const namespace of new Set([...before.operations.keys(), ...after.operations.keys()])) {
    if (before.operations.get(namespace) !== after.operations.get(namespace)) {
      changes.push(`operation contract ${namespace}`);
    }
  }
  for (const path of changedPaths) {
    const surface = after.interfaces.get(path) ?? before.interfaces.get(path);
    if (!surface) continue;
    const changed = changedDeclarations(before.interfaces.get(path), after.interfaces.get(path));
    if (changed.some((declaration) => declaration.startsWith(launcherFlagPrefix)))
      changes.push(`MCP launcher flag declarations in ${path}`);
    if (changed.some((declaration) => !declaration.startsWith(launcherFlagPrefix)))
      changes.push(`${surface.kind} declarations in ${path}`);
  }
  return changes;
}

function registeredScenarios(revision: Revision): ReadonlyMap<string, string> {
  const file = policy.scenarioRoot + '/registry.ts';
  const source = parseScript(file, readAt(revision, file) ?? '');
  const modules = new Map<string, { path: string; exported: string }>();
  const included = new Map<string, string>();
  if (!source) return included;
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      const module = /^\.\/([a-z0-9-]+)\.js$/u.exec(node.moduleSpecifier.text)?.[1];
      if (module && bindings && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements) {
          modules.set(item.name.text, {
            path: policy.scenarioRoot + '/' + module + '.ts',
            exported: (item.propertyName ?? item.name).text,
          });
        }
      }
    }
  }
  for (const node of source.statements) {
    if (!ts.isVariableStatement(node)) continue;
    for (const decl of node.declarationList.declarations) {
      if (
        nameOf(decl.name) !== 'productionScenarios' ||
        !decl.initializer ||
        !ts.isArrayLiteralExpression(decl.initializer)
      )
        continue;
      for (const element of decl.initializer.elements) {
        const binding = ts.isIdentifier(element) ? modules.get(element.text) : undefined;
        if (binding) included.set(binding.path, binding.exported);
      }
    }
  }
  return included;
}

const rulesByName = (rule: DeclarationRule): readonly (readonly [string, DeclarationRule])[] => {
  switch (rule.kind) {
    case 'call':
      return rule.names.map((name) => [name, { ...rule, names: [name] }]);
    case 'constant':
      return rule.suffixes.map((suffix) => [`*${suffix}`, { ...rule, suffixes: [suffix] }]);
    case 'property':
      return [
        ...rule.names.map((name) => [name, { ...rule, names: [name], suffixes: [] }] as const),
        ...rule.suffixes.map(
          (suffix) => [`*${suffix}`, { ...rule, names: [], suffixes: [suffix] }] as const,
        ),
      ];
  }
};

export const watchedButUnused: ReadonlySet<string> = new Set(policy.watchedButUnused);

export function watchedDeclarations(repo: string): ReadonlyMap<string, readonly string[]> {
  const worktree: Revision = {
    commit: 'worktree',
    reader: {
      file: (_commit, path) => {
        const file = posix.join(repo, path);
        return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      },
    },
  };
  const modules = modulesAt(worktree) ?? [];
  const found = new Map<string, readonly string[]>();
  for (const { kind, moduleIds, declarations } of policy.interfaceSurfaces) {
    const sourcesByModule = moduleIds.map((moduleId) => {
      const roots = modules.filter(({ id }) => id === moduleId).flatMap((module) => module.roots);
      const paths =
        roots.length === 0 ? [] : git(repo, 'ls-files', '-z', '--', ...roots).split('\0');
      const sources = paths
        .filter((path) => path !== '' && isProductSource(path))
        .flatMap((path) => parseScript(path, readAt(worktree, path) ?? '') ?? []);
      found.set(
        `${kind} in ${moduleId}`,
        sources.flatMap((source) => declarationsIn(source, declarations)),
      );
      return sources;
    });
    for (const rule of declarations) {
      for (const [name, only] of rulesByName(rule)) {
        found.set(
          `${kind} ${rule.kind} ${name}`,
          sourcesByModule.flat().flatMap((source) => declarationsIn(source, [only])),
        );
      }
    }
  }
  for (const [launcher, path] of Object.entries(policy.launcherPaths)) {
    const source = parseScript(path, readAt(worktree, path) ?? '');
    found.set(
      `${launcher} launcher flags`,
      source === undefined ? [] : launcherFlags(path, source),
    );
  }
  found.set('operation contracts', [...operationsOf(modules).keys()]);
  found.set('registered runtime scenarios', [...registeredScenarios(worktree).keys()]);
  return found;
}

function phaseProgram(revision: Revision, root: string, files: readonly string[]): ts.Program {
  const sources = new Map<string, ts.SourceFile | undefined>();
  const getSourceFile = (path: string) => {
    if (!contains(root, path)) return undefined;
    if (sources.has(path)) return sources.get(path);
    const text = readAt(revision, path);
    const source =
      text === undefined
        ? undefined
        : parseScript(
            path,
            ts.transpileModule(text, {
              fileName: path,
              compilerOptions: {
                target: ts.ScriptTarget.ESNext,
                module: ts.ModuleKind.ESNext,
                verbatimModuleSyntax: true,
              },
            }).outputText,
          );
    sources.set(path, source);
    return source;
  };
  return ts.createProgram(
    files,
    { noLib: true, types: [] },
    {
      getSourceFile,
      fileExists: (path) => !!getSourceFile(path),
      readFile: (path) => getSourceFile(path)?.text,
      resolveModuleNames: (names, owner) =>
        names.map((name) => {
          if (!name.startsWith('.')) return undefined;
          const path = posix
            .relative('/', posix.resolve('/', posix.dirname(owner), name))
            .replace(/\.js$/u, '.ts');
          return contains(root, path) && getSourceFile(path)
            ? { resolvedFileName: path, extension: ts.Extension.Ts }
            : undefined;
        }),
      getDefaultLibFileName: () => '',
      getCurrentDirectory: () => '/',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      writeFile: () => undefined,
    },
  );
}

function symbolValue(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Node | undefined {
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const decl = target.valueDeclaration;
  if (!decl) return undefined;
  if (ts.isVariableDeclaration(decl) && ts.isSourceFile(decl.parent.parent.parent))
    return decl.initializer;
  if (ts.isFunctionDeclaration(decl) && ts.isSourceFile(decl.parent)) return decl;
  if (ts.isExportAssignment(decl)) return decl.expression;
  if (ts.isSourceFile(decl)) return decl;
  return undefined;
}

function importIdentity(symbol: ts.Symbol): string | undefined {
  const declaration = symbol.declarations?.[0];
  if (!declaration) return undefined;
  const owner = ts.findAncestor(declaration, ts.isImportDeclaration);
  if (!owner || !ts.isStringLiteral(owner.moduleSpecifier)) return undefined;
  const name = ts.isImportSpecifier(declaration)
    ? (declaration.propertyName ?? declaration.name).text
    : ts.isNamespaceImport(declaration)
      ? '*'
      : 'default';
  return '@import' + JSON.stringify([owner.moduleSpecifier.text, name]);
}

function dereference(checker: ts.TypeChecker, value: ts.Node): ts.Node {
  const aliases = new Set<ts.Node>();
  while (ts.isIdentifier(value) && !aliases.has(value)) {
    aliases.add(value);
    const alias = checker.getSymbolAtLocation(value);
    const initializer = alias && symbolValue(checker, alias);
    if (!initializer) break;
    value = initializer;
  }
  return value;
}

function mentionsReceiver(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.ThisKeyword ||
    ts.forEachChild(node, (child) => mentionsReceiver(child) || undefined) === true
  );
}

function selectedValue(
  checker: ts.TypeChecker,
  identifier: ts.Identifier,
  initial: ts.Node,
  resolvedSelectors: Set<ts.Node>,
): ts.Node {
  let value = initial;
  let receiver: ts.Node = identifier;
  while (true) {
    const access = receiver.parent;
    const key =
      ts.isPropertyAccessExpression(access) && access.expression === receiver
        ? access.name.text
        : ts.isElementAccessExpression(access) &&
            access.expression === receiver &&
            ts.isStringLiteralLike(access.argumentExpression)
          ? access.argumentExpression.text
          : undefined;
    if (key === undefined) break;
    value = dereference(checker, value);
    if (ts.isSourceFile(value)) {
      const module = checker.getSymbolAtLocation(value);
      const exported =
        module && checker.getExportsOfModule(module).find((item) => item.name === key);
      const member = exported && symbolValue(checker, exported);
      if (!member) break;
      value = member;
    } else if (ts.isObjectLiteralExpression(value)) {
      const property = value.properties.findLast(
        (p) =>
          ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name) || nameOf(p.name) === key,
      );
      if (!property || ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name))
        break;
      let member: ts.Node | undefined;
      if (ts.isPropertyAssignment(property)) member = property.initializer;
      if (ts.isMethodDeclaration(property)) member = property;
      if (ts.isShorthandPropertyAssignment(property)) {
        const short = checker.getShorthandAssignmentValueSymbol(property);
        member = short && symbolValue(checker, short);
      }
      if (!member || mentionsReceiver(dereference(checker, member))) break;
      value = member;
    } else break;
    for (const token of access.getChildren()) if (token !== receiver) resolvedSelectors.add(token);
    receiver = access;
  }
  return value;
}

interface ScenarioBody {
  readonly name: string;
  readonly path: string;
  readonly body: string;
}

function scenarioBody(
  program: ts.Program,
  path: string,
  exported: string,
): ScenarioBody | undefined {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const owner = source && checker.getSymbolAtLocation(source);
  const symbol = owner && checker.getExportsOfModule(owner).find((item) => item.name === exported);
  const scenario = symbol && symbolValue(checker, symbol);
  if (!scenario || !ts.isObjectLiteralExpression(scenario)) return undefined;
  const field = (key: string) =>
    scenario.properties.find((prop) => prop.name && nameOf(prop.name) === key);
  const nameField = field('name');
  const name =
    nameField && ts.isPropertyAssignment(nameField) && dereference(checker, nameField.initializer);
  const phases = field('phases');
  if (!name || !ts.isStringLiteralLike(name) || posix.basename(name.text) !== name.text || !phases)
    return undefined;

  const bindings: ts.Node[] = [phases];
  const slots = new Map<ts.Node, number>();
  const bodies: string[] = [];
  for (const node of bindings) {
    const resolvedSelectors = new Set<ts.Node>();
    const locals = new Map<ts.Symbol, number>();
    bodies.push(
      canonicalText(node, node.getSourceFile(), resolvedSelectors, (identifier) => {
        const { parent } = identifier;
        if (
          ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
            parent.name === identifier) ||
          (ts.isBindingElement(parent) && parent.propertyName === identifier)
        )
          return undefined;
        const symbol =
          ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
            ? checker.getShorthandAssignmentValueSymbol(parent)
            : checker.getSymbolAtLocation(identifier);
        if (!symbol) return undefined;
        const declaration = symbol.valueDeclaration;
        if (
          declaration &&
          symbol.flags &
            (ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class) &&
          ts.findAncestor(declaration, (scope) => scope === node) &&
          declaration !== node
        ) {
          const slot = locals.get(symbol) ?? locals.size;
          locals.set(symbol, slot);
          return '@local' + slot;
        }
        const bound = symbolValue(checker, symbol);
        const value = bound && selectedValue(checker, identifier, bound, resolvedSelectors);
        if (!value) return importIdentity(symbol);
        let slot = slots.get(value);
        if (slot === undefined) {
          slot = bindings.length;
          slots.set(value, slot);
          bindings.push(value);
        }
        return '@' + slot;
      }),
    );
  }
  return { path, name: name.text, body: JSON.stringify(bodies) };
}

function changedScenarioBodies(
  before: Revision,
  after: Revision,
  changedPaths: readonly string[],
): ScenarioBody[] {
  const root = posix.dirname(policy.scenarioRoot);
  if (!changedPaths.some((file) => contains(root, file) && file.endsWith('.ts'))) return [];
  const previousRegistry = registeredScenarios(before);
  const registry = registeredScenarios(after);
  const oldModules = phaseProgram(before, root, [
    ...new Set([...previousRegistry.keys(), ...registry.keys()]),
  ]);
  const newModules = phaseProgram(after, root, [...registry.keys()]);
  const previousPhases = new Map<string, string>();
  for (const [path, exported] of previousRegistry) {
    const prior = scenarioBody(oldModules, path, exported);
    if (prior) previousPhases.set(prior.name, prior.body);
  }
  const knownPhases = new Set(previousPhases.values());
  return [...registry].flatMap(([path, exported]) => {
    const current = scenarioBody(newModules, path, exported);
    if (!current) return [];
    const prior = previousPhases.get(current.name);
    if (prior !== undefined) return prior === current.body ? [] : [current];
    if (
      knownPhases.has(current.body) ||
      scenarioBody(oldModules, path, exported)?.body === current.body
    )
      return [];
    return [current];
  });
}

export function runFeatureVerificationCheck({
  cwd,
  base,
  mergeBase,
  head,
  changedPaths,
  queuedSquash = false,
  reader = reviewReader(cwd),
}: {
  readonly queuedSquash?: boolean;
  readonly cwd: string;
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
  readonly changedPaths: readonly string[];
  readonly reader?: ReviewReader;
}): FeatureVerification {
  const { before, after } = featureSurfaces({
    before: { reader, commit: mergeBase },
    after: { reader, commit: head },
    changedPaths,
  });
  const changes = featureChanges({ changedPaths, before, after });
  const updated =
    changes.length === 0
      ? []
      : changedScenarioBodies(
          { reader, commit: mergeBase },
          { reader, commit: head },
          changedPaths,
        );
  const changedScenarios = updated.map(({ path }) => path);
  const documented = updated.some(({ name }) => {
    const map = policy.featureMapRoot + '/' + name + '.md';
    return changedPaths.includes(map) && Boolean(readAt({ reader, commit: head }, map)?.trim());
  });
  const { values: exemptions, problem } =
    changes.length > 0 && !documented
      ? changeWaivers(
          cwd,
          policy.exemptionTrailer,
          changeMessages(cwd, base, head, queuedSquash, reader),
          queuedSquash,
        )
      : { values: [], problem: undefined };
  const verification = `Update an executable phase of a registered runtime scenario under ${policy.scenarioRoot}/ and its matching feature map under ${policy.featureMapRoot}/`;
  const verdict =
    changes.length === 0
      ? 'not-applicable'
      : documented
        ? 'covered'
        : exemptions.length > 0
          ? 'exempt'
          : 'missing';
  const failures =
    verdict !== 'missing'
      ? []
      : [
          problem
            ? `${problem} ${verification}.`
            : `This change adds or changes a user-facing feature (${changes.join('; ')}) without telling the runtime verifier how to exercise it. ${verification}, or give the reason the verifier needs no change in a "${policy.exemptionTrailer}: <reason>" commit trailer.`,
        ];
  return { verdict, changes, changedScenarios, exemptions, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, head] = process.argv;
  if (!base || !head)
    throw new Error('usage: node scripts/ci/feature-verification.ts <base> <head>');
  const cwd = process.cwd();
  const queuedSquash = process.env.GITHUB_EVENT_NAME === 'merge_group';
  for (const { base: prior, head: candidate } of changeRanges(cwd, base, head, queuedSquash)) {
    const mergeBase = git(cwd, 'merge-base', prior, candidate).trim();
    const changedPaths = git(
      cwd,
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      mergeBase,
      candidate,
      '--',
    )
      .split('\0')
      .filter(Boolean);
    const report = runFeatureVerificationCheck({
      cwd,
      base: prior,
      queuedSquash,
      mergeBase,
      head: candidate,
      changedPaths,
    });
    if (queuedSquash)
      console.log(
        `Feature verification ${candidate} ${report.verdict}, applied exemptions ${report.exemptions.length}`,
      );
    for (const failure of report.failures) process.stderr.write(failure + '\n');
    if (report.failures.length > 0) process.exitCode = 1;
  }
}
