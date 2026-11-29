import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { Schema } from 'effect';
import ts from 'typescript';

import { contains, modulesPath, parseModules } from './modules.ts';

const policySchema = Schema.Struct({
  featureMapRoot: Schema.String,
  featureMapIndex: Schema.String,
  scenarioRoot: Schema.String,
  exemptionTrailer: Schema.String,
  excludedRoots: Schema.Array(Schema.String),
  excludedSegments: Schema.Array(Schema.String),
  interfaceSurfaces: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      moduleIds: Schema.Array(Schema.String),
      declarations: Schema.Array(
        Schema.Union([
          Schema.Struct({
            node: Schema.Literal('call'),
            names: Schema.Array(Schema.String),
            arguments: Schema.optional(Schema.Number),
          }),
          Schema.Struct({
            node: Schema.Literal('constant'),
            suffixes: Schema.Array(Schema.String),
          }),
          Schema.Struct({
            node: Schema.Literal('property'),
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
  readonly cwd: string;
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
  readonly changes: readonly string[];
  readonly featureMapChanged: boolean;
  readonly scenarioChanged: boolean;
  readonly exemptions: readonly string[];
  readonly failures: readonly string[];
}

const maxBuffer = 64 * 1024 * 1024;

function isProductSource(path: string): boolean {
  return (
    !policy.excludedRoots.some((root) => contains(root, path)) &&
    !path.split('/').some((part) => policy.excludedSegments.includes(part))
  );
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer });
}

function readAt({ cwd, commit }: Revision, path: string): string | undefined {
  if (git(cwd, ['ls-tree', '-z', commit, '--', path]) === '') return undefined;
  return git(cwd, ['show', `${commit}:${path}`]);
}

function modulesAt(revision: Revision): readonly ModuleRecord[] {
  const source = readAt(revision, modulesPath);
  return source === undefined ? [] : parseModules(source);
}

const scriptKinds: Readonly<Record<string, ts.ScriptKind>> = {
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
};

function scriptKindOf(path: string): ts.ScriptKind | undefined {
  const extension = /\.[cm]?[jt]sx?$/u.exec(path)?.[0];
  return extension === undefined ? undefined : scriptKinds[extension];
}

const closingTokens = new Set([
  ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.CloseBracketToken,
  ts.SyntaxKind.CloseBraceToken,
]);

function canonicalText(node: ts.Node, source: ts.SourceFile): string {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    source.languageVariant,
    node.getText(source),
  );
  const tokens: { readonly kind: ts.SyntaxKind; readonly text: string }[] = [];
  const nesting: ('brace' | 'template')[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.CloseBraceToken && nesting.at(-1) === 'template') {
      kind = scanner.reScanTemplateToken(false);
      if (kind === ts.SyntaxKind.TemplateTail) nesting.pop();
    } else if (kind === ts.SyntaxKind.CloseBraceToken) {
      nesting.pop();
    } else if (kind === ts.SyntaxKind.OpenBraceToken) {
      nesting.push('brace');
    } else if (kind === ts.SyntaxKind.TemplateHead) {
      nesting.push('template');
    }
    const text =
      kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
        ? JSON.stringify(scanner.getTokenValue())
        : scanner.getTokenText();
    const previous = tokens.at(-1);
    if (previous?.kind === ts.SyntaxKind.CommaToken && closingTokens.has(kind)) tokens.pop();
    tokens.push({ kind, text });
  }
  return tokens.map(({ text }) => text).join(' ');
}

function nameOf(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isPrivateIdentifier(node))
    return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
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
  switch (rule.node) {
    case 'call': {
      if (!ts.isCallExpression(node)) return undefined;
      const name = nameOf(node.expression);
      if (!matches(name, rule)) return undefined;
      const given = node.arguments.slice(0, rule.arguments ?? node.arguments.length);
      return `${name}(${given.map((argument) => canonicalText(argument, source)).join(', ')})`;
    }
    case 'constant': {
      if (!ts.isVariableDeclaration(node) || node.initializer === undefined) return undefined;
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

export function interfaceDeclarations({
  path,
  source,
  declarations,
}: {
  readonly path: string;
  readonly source: string | undefined;
  readonly declarations: readonly DeclarationRule[];
}): Map<string, number> {
  const counts = new Map<string, number>();
  const scriptKind = scriptKindOf(path);
  if (source === undefined || scriptKind === undefined) return counts;
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind);
  const visit = (node: ts.Node): void => {
    for (const rule of declarations) {
      const text = declarationOf(node, rule, parsed);
      if (text !== undefined) counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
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
    if (!isProductSource(path) || scriptKindOf(path) === undefined) continue;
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
  const beforeModules = modulesAt(before);
  const afterModules = modulesAt(after);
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
    if (changedDeclarations(before.interfaces.get(path), after.interfaces.get(path)).length > 0) {
      changes.push(`${surface.kind} declarations in ${path}`);
    }
  }
  return changes;
}

export function checkFeatureVerification({
  changedPaths,
  changes,
  exemptions,
}: {
  readonly changedPaths: readonly string[];
  readonly changes: readonly string[];
  readonly exemptions: readonly string[];
}): FeatureVerification {
  const featureMapChanged = changedPaths.some(
    (path) =>
      contains(policy.featureMapRoot, path) &&
      path.endsWith('.md') &&
      path !== `${policy.featureMapRoot}/${policy.featureMapIndex}`,
  );
  const scenarioChanged = changedPaths.some((path) => contains(policy.scenarioRoot, path));
  const satisfied =
    changes.length === 0 || (featureMapChanged && scenarioChanged) || exemptions.length > 0;
  const failures = satisfied
    ? []
    : [
        `This change adds or changes a user-facing feature (${changes.join('; ')}) without telling the runtime verifier how to exercise it. Add or update its feature map under ${policy.featureMapRoot}/ and its scenario under ${policy.scenarioRoot}/ with the maintain-verification-skill skill, or give the reason the verifier needs no change in a "${policy.exemptionTrailer}: <reason>" commit trailer.`,
      ];
  return { changes, featureMapChanged, scenarioChanged, exemptions, failures };
}

export function exemptionsIn({
  cwd,
  commits,
}: {
  readonly cwd: string;
  readonly commits: string;
}): string[] {
  return git(cwd, [
    'log',
    `--format=%(trailers:key=${policy.exemptionTrailer},valueonly,separator=%x00)%x00`,
    commits,
  ])
    .split('\0')
    .map((value) => value.trim())
    .filter(Boolean);
}

export function runFeatureVerificationCheck({
  cwd,
  base,
  mergeBase,
  head,
  changedPaths,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
  readonly changedPaths: readonly string[];
}): FeatureVerification {
  const { before, after } = featureSurfaces({
    before: { cwd, commit: mergeBase },
    after: { cwd, commit: head },
    changedPaths,
  });
  return checkFeatureVerification({
    changedPaths,
    changes: featureChanges({ changedPaths, before, after }),
    exemptions: exemptionsIn({ cwd, commits: `${base}..${head}` }),
  });
}
