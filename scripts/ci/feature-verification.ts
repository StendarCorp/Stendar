import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { Schema } from 'effect';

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
      marker: Schema.String,
      declaration: Schema.String,
    }),
  ),
});

const policy = Schema.decodeUnknownSync(policySchema)(
  JSON.parse(readFileSync(new URL('./feature-verification.json', import.meta.url), 'utf8')),
);

type ModuleRecord = ReturnType<typeof parseModules>[number];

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

function markedFilesAt(
  { cwd, commit }: Revision,
  roots: readonly string[],
  marker: string,
): string[] {
  if (roots.length === 0) return [];
  const search = spawnSync(
    'git',
    ['grep', '-l', '-z', '-F', '-e', marker, commit, '--', ...roots],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer,
    },
  );
  if (search.status === 1) return [];
  if (search.status !== 0)
    throw new Error(
      `git grep failed for ${marker} with status ${String(search.status)}: ${search.stderr.trim()}. Check that the commit exists in this clone (fetch it or unshallow the clone) and rerun; do not treat a failed search as no matches.`,
    );
  return search.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.slice(commit.length + 1));
}

function interfaceDeclarations(
  source: string | undefined,
  declaration: string,
): Map<string, number> {
  const pattern = new RegExp(declaration, 'u');
  const counts = new Map<string, number>();
  for (const line of (source ?? '').split('\n')) {
    if (!pattern.test(line)) continue;
    const text = line.trim();
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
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
  rootsBySurface: readonly (readonly string[])[],
): Map<string, InterfaceSurface> {
  const interfaces = new Map<string, InterfaceSurface>();
  policy.interfaceSurfaces.forEach((surface, index) => {
    for (const path of markedFilesAt(revision, rootsBySurface[index] ?? [], surface.marker)) {
      if (!isProductSource(path)) continue;
      interfaces.set(path, {
        kind: surface.kind,
        declarations: interfaceDeclarations(readAt(revision, path), surface.declaration),
      });
    }
  });
  return interfaces;
}

export function featureSurfaces({
  before,
  after,
}: {
  readonly before: Revision;
  readonly after: Revision;
}): { readonly before: FeatureSurface; readonly after: FeatureSurface } {
  const beforeModules = modulesAt(before);
  const afterModules = modulesAt(after);
  const rootsBySurface = policy.interfaceSurfaces.map(({ moduleIds }) => [
    ...new Set(
      [...beforeModules, ...afterModules]
        .filter((module) => moduleIds.includes(module.id))
        .flatMap((module) => module.roots),
    ),
  ]);
  return {
    before: {
      operations: operationsOf(beforeModules),
      interfaces: interfacesAt(before, rootsBySurface),
    },
    after: {
      operations: operationsOf(afterModules),
      interfaces: interfacesAt(after, rootsBySurface),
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
  });
  return checkFeatureVerification({
    changedPaths,
    changes: featureChanges({ changedPaths, before, after }),
    exemptions: exemptionsIn({ cwd, commits: `${base}..${head}` }),
  });
}
