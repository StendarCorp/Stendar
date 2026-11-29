#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path, { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Schema } from 'effect';
import { load } from 'js-yaml';

import { enumerateWorkspacePackages, gitTrackedFiles } from './check-readiness-classifications.ts';

export const recordPath = 'scripts/open-source/dependency-licenses.json';
export const compiledNoticesPath = 'scripts/open-source/compiled-notices.json';
export const assetRecordPath = 'scripts/open-source/asset-licenses.json';
export const runtimeLicense = 'AGPL-3.0-only';
export const sdkLicense = 'Apache-2.0';
export const additionalPermissionFile = 'LICENSE-ADDITIONAL-PERMISSION';
export const shippedTexts = ['LICENSE', additionalPermissionFile];

export type LicenseCategory = 'permissive' | 'weak-copyleft' | 'strong-copyleft';

export interface RecordEntry {
  readonly license?: unknown;
  readonly note?: unknown;
}

export type DependencyRecord = Readonly<Record<string, RecordEntry>>;

export type JsonRecord = Readonly<Record<string, unknown>>;

export interface Lockfile {
  readonly importers?: JsonRecord;
  readonly snapshots?: JsonRecord;
}

export interface WorkspacePackage {
  readonly path: string;
  readonly manifest: JsonRecord;
}

export interface PackageFile {
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}

type Reference =
  | { readonly kind: 'link'; readonly target: string }
  | { readonly kind: 'package'; readonly snapshot: string; readonly id: string };

const jsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const isJsonRecord = Schema.is(jsonRecord);
const isDependencyRecord = Schema.is(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      license: Schema.optionalKey(Schema.Unknown),
      note: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const isLockfile = Schema.is(
  Schema.Struct({
    importers: Schema.optionalKey(jsonRecord),
    snapshots: Schema.optionalKey(jsonRecord),
  }),
);

const property = (value: unknown, key: string): unknown => {
  if (typeof value !== 'object' || value === null) return undefined;
  const found: unknown = Reflect.get(value, key);
  return found;
};

const readJsonRecord = (path: string): JsonRecord => {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isJsonRecord(parsed)) throw new Error(`${path} must hold a JSON object`);
  return parsed;
};

const referenceText = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw new TypeError(
      `the lockfile names a dependency version that is not text: ${String(value)}`,
    );
  }
  return value;
};

export const knownLicenses = new Map<string, LicenseCategory>([
  ['0BSD', 'permissive'],
  ['Apache-2.0', 'permissive'],
  ['BlueOak-1.0.0', 'permissive'],
  ['BSD-2-Clause', 'permissive'],
  ['BSD-3-Clause', 'permissive'],
  ['CC-BY-4.0', 'permissive'],
  ['CC0-1.0', 'permissive'],
  ['ISC', 'permissive'],
  ['MIT', 'permissive'],
  ['Python-2.0', 'permissive'],
  ['Unlicense', 'permissive'],
  ['WTFPL', 'permissive'],
  ['LGPL-3.0-only', 'weak-copyleft'],
  ['LGPL-3.0-or-later', 'weak-copyleft'],
  ['MPL-2.0', 'weak-copyleft'],
  ['AGPL-3.0-only', 'strong-copyleft'],
  ['AGPL-3.0-or-later', 'strong-copyleft'],
  ['GPL-3.0-only', 'strong-copyleft'],
  ['GPL-3.0-or-later', 'strong-copyleft'],
]);

const licenseTextDigests = new Map([
  [runtimeLicense, '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0'],
  [sdkLicense, 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
]);
const additionalPermissionDigest =
  'b6fd63c9140db0cca7319b8802b23c415669218cc42c4a83aca21b26b9a3ccab';

const withoutPeers = (reference: string): string => {
  const open = reference.indexOf('(');
  return open < 0 ? reference : reference.slice(0, open);
};

const resolveReference = (name: string, reference: string): Reference => {
  if (reference.startsWith('link:')) return { kind: 'link', target: reference.slice(5) };
  const base = withoutPeers(reference);
  const alias = /^(@?[^@]+)@(.+)$/.exec(base);
  const [packageName, version] =
    alias === null
      ? [name, reference]
      : [alias[1] ?? '', `${alias[2] ?? ''}${reference.slice(base.length)}`];
  return {
    kind: 'package',
    snapshot: `${packageName}@${version}`,
    id: `${packageName}@${withoutPeers(version)}`,
  };
};

const productionBlocks = ['dependencies', 'optionalDependencies'];

const references = (
  entry: unknown,
  readVersion: (value: unknown) => string,
): (readonly [string, string])[] =>
  productionBlocks.flatMap((block) =>
    Object.entries(property(entry, block) ?? {}).map(
      ([name, value]) => [name, readVersion(value)] as const,
    ),
  );

const normalizedImporter = (path: string): string => {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.length === 0 ? '.' : parts.join('/');
};

export function productionDependencies(lockfile: Lockfile): {
  readonly packages: Map<string, string[]>;
  readonly workspaceDependencies: Map<string, Set<string>>;
} {
  const importers = lockfile.importers ?? {};
  const snapshots = lockfile.snapshots ?? {};
  const reachPackage = (
    snapshot: string,
    id: string,
    seen: Set<string>,
    found: Set<string>,
  ): void => {
    if (seen.has(snapshot)) return;
    seen.add(snapshot);
    found.add(id);
    for (const [name, reference] of references(snapshots[snapshot], referenceText)) {
      const resolved = resolveReference(name, reference);
      if (resolved.kind === 'package') reachPackage(resolved.snapshot, resolved.id, seen, found);
    }
  };
  const closureOf = (start: string): { external: Set<string>; workspace: Set<string> } => {
    const external = new Set<string>();
    const workspace = new Set<string>();
    const seenSnapshots = new Set<string>();
    const seenImporters = new Set([start]);
    const pending = [start];
    for (let importer = pending.pop(); importer !== undefined; importer = pending.pop()) {
      for (const [name, reference] of references(importers[importer], (value) =>
        referenceText(property(value, 'version')),
      )) {
        const resolved = resolveReference(name, reference);
        if (resolved.kind === 'package') {
          reachPackage(resolved.snapshot, resolved.id, seenSnapshots, external);
          continue;
        }
        const target = normalizedImporter(`${importer}/${resolved.target}`);
        if (target !== start) workspace.add(target);
        if (seenImporters.has(target)) continue;
        seenImporters.add(target);
        pending.push(target);
      }
    }
    return { external, workspace };
  };
  const users = new Map<string, string[]>();
  const workspaceDependencies = new Map<string, Set<string>>();
  for (const importer of Object.keys(importers)) {
    const { external, workspace } = closureOf(importer);
    workspaceDependencies.set(importer, workspace);
    for (const id of external) users.set(id, [...(users.get(id) ?? []), importer].sort());
  }
  return {
    packages: new Map([...users.entries()].sort(([left], [right]) => (left < right ? -1 : 1))),
    workspaceDependencies,
  };
}

const categoryRank: Readonly<Record<LicenseCategory, number>> = {
  permissive: 0,
  'weak-copyleft': 1,
  'strong-copyleft': 2,
};
const operators = new Set(['(', ')', 'AND', 'OR', 'WITH']);

const eitherCategory = (
  left: LicenseCategory | undefined,
  right: LicenseCategory | undefined,
): LicenseCategory | undefined => {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return categoryRank[left] <= categoryRank[right] ? left : right;
};

const bothCategories = (
  left: LicenseCategory | undefined,
  right: LicenseCategory | undefined,
): LicenseCategory | undefined => {
  if (left === undefined || right === undefined) return undefined;
  return categoryRank[left] >= categoryRank[right] ? left : right;
};

export function licenseCategory(expression: string): LicenseCategory | undefined {
  const tokens = expression
    .replace(/[()]/g, (parenthesis) => ` ${parenthesis} `)
    .split(/\s+/)
    .filter((token) => token.length > 0);
  let position = 0;
  let malformed = false;
  const operand = (): LicenseCategory | undefined => {
    const token = tokens[position];
    position += 1;
    if (token === '(') {
      const inner = alternatives();
      if (tokens[position] === ')') position += 1;
      else malformed = true;
      return inner;
    }
    if (token === undefined || operators.has(token)) {
      malformed = true;
      return undefined;
    }
    return knownLicenses.get(token);
  };
  const conjunction = (): LicenseCategory | undefined => {
    let category = operand();
    while (tokens[position] === 'AND') {
      position += 1;
      category = bothCategories(category, operand());
    }
    return category;
  };
  const alternatives = (): LicenseCategory | undefined => {
    let category = conjunction();
    while (tokens[position] === 'OR') {
      position += 1;
      category = eitherCategory(category, conjunction());
    }
    return category;
  };
  const category = alternatives();
  return malformed || position !== tokens.length ? undefined : category;
}

export function workspacePackages(repositoryRoot: string): WorkspacePackage[] {
  const workspaceYaml = readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8');
  return ['.', ...enumerateWorkspacePackages(repositoryRoot, workspaceYaml)].map((path) => ({
    path,
    manifest: readJsonRecord(join(repositoryRoot, path, 'package.json')),
  }));
}

const additionalPermissionFailures = (repositoryRoot: string): string[] => {
  const full = join(repositoryRoot, additionalPermissionFile);
  if (!existsSync(full)) {
    return [
      `${additionalPermissionFile} is missing; the runtime carries its section 7 additional permission beside LICENSE`,
    ];
  }
  const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
  return digest === additionalPermissionDigest
    ? []
    : [
        `${additionalPermissionFile} differs from the approved permission text; a change to it is a licence change, so update its digest in this check only with that decision`,
      ];
};

const licenseFileFailures = (repositoryRoot: string, path: string, license: string): string[] => {
  const file = path === '.' ? 'LICENSE' : `${path}/LICENSE`;
  const full = join(repositoryRoot, file);
  if (!existsSync(full)) {
    return [`${file} is missing; a package licensed ${license} carries the ${license} text`];
  }
  const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
  return digest === licenseTextDigests.get(license)
    ? []
    : [`${file} is not the unmodified ${license} text`];
};

export function workspaceFailures({
  repositoryRoot,
  packages,
  workspaceDependencies,
}: {
  readonly repositoryRoot: string;
  readonly packages: readonly WorkspacePackage[];
  readonly workspaceDependencies: ReadonlyMap<string, ReadonlySet<string>>;
}): string[] {
  const failures: string[] = [];
  const licenseOf = new Map(packages.map(({ path, manifest }) => [path, manifest.license]));
  for (const { path, manifest } of packages) {
    const where = path === '.' ? 'package.json' : `${path}/package.json`;
    const license = manifest.license;
    if (license !== runtimeLicense && license !== sdkLicense) {
      failures.push(
        `${where} declares license ${String(license)}; use ${runtimeLicense} for the runtime or ${sdkLicense} for an SDK package`,
      );
      continue;
    }
    if (path === '.' || license === sdkLicense) {
      failures.push(...licenseFileFailures(repositoryRoot, path, license));
    }
    if (license !== sdkLicense) continue;
    for (const dependency of workspaceDependencies.get(path) ?? []) {
      if (licenseOf.get(dependency) === runtimeLicense) {
        failures.push(
          `${String(manifest.name)} is ${sdkLicense} but depends on ${dependency}, which is ${runtimeLicense}; license it ${runtimeLicense} or remove the dependency`,
        );
      }
    }
  }
  if (licenseOf.get('.') !== runtimeLicense) {
    failures.push(`package.json must declare ${runtimeLicense}, the licence of the root LICENSE`);
  } else {
    failures.push(...additionalPermissionFailures(repositoryRoot));
  }
  return failures;
}

export function dependencyFailures({
  packages,
  licenseOf,
  record,
}: {
  readonly packages: ReadonlyMap<string, readonly string[]>;
  readonly licenseOf: ReadonlyMap<string, unknown>;
  readonly record: DependencyRecord;
}): string[] {
  const failures: string[] = [];
  for (const [id, users] of packages) {
    const entry = record[id];
    if (entry === undefined) {
      failures.push(
        `${id} has no recorded licence in ${recordPath}; run pnpm check:licenses --write, or record a package that is not installed on this platform by hand with a note`,
      );
      continue;
    }
    if (typeof entry.license !== 'string') {
      failures.push(`${recordPath} records ${id} without a licence`);
      continue;
    }
    const license = entry.license;
    const category = licenseCategory(license);
    if (category === undefined) {
      failures.push(
        `${id} has licence ${license}, which the licence check does not know; review it and record a known SPDX licence with a note`,
      );
      continue;
    }
    const sdkUsers = users.filter((user) => licenseOf.get(user) === sdkLicense);
    if (category === 'strong-copyleft' && sdkUsers.length > 0) {
      failures.push(
        `${id} is ${license}, which an ${sdkLicense} package cannot depend on: ${sdkUsers.join(', ')}`,
      );
    }
  }
  for (const id of Object.keys(record)) {
    if (!packages.has(id)) {
      failures.push(`${recordPath} records ${id}, which is no longer a production dependency`);
    }
  }
  return failures;
}

const childDirectories = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory).filter((name) => lstatSync(join(directory, name)).isDirectory())
    : [];

const licenseName = (value: unknown): string | undefined => {
  const type = property(value, 'type');
  return typeof value === 'string' ? value : typeof type === 'string' ? type : undefined;
};

export function declaredLicense(manifest: JsonRecord): string | undefined {
  if (manifest.license !== undefined) return licenseName(manifest.license);
  const licenses = manifest.licenses;
  if (!Array.isArray(licenses)) return undefined;
  const listed: readonly unknown[] = licenses;
  const names = listed.map(licenseName);
  return names.length === 0 || names.includes(undefined) ? undefined : names.join(' OR ');
}

export function installedLicenses(repositoryRoot: string): Map<string, string | undefined> {
  const store = join(repositoryRoot, 'node_modules', '.pnpm');
  const licenses = new Map<string, string | undefined>();
  for (const entry of childDirectories(store)) {
    const modules = join(store, entry, 'node_modules');
    const roots = childDirectories(modules).flatMap((name) =>
      name.startsWith('@')
        ? childDirectories(join(modules, name)).map((child) => join(modules, name, child))
        : [join(modules, name)],
    );
    for (const root of roots) {
      const manifestPath = join(root, 'package.json');
      if (!existsSync(manifestPath) || lstatSync(root).isSymbolicLink()) continue;
      const manifest = readJsonRecord(manifestPath);
      licenses.set(
        `${String(manifest.name)}@${String(manifest.version)}`,
        declaredLicense(manifest),
      );
    }
  }
  return licenses;
}

export function installedFailures({
  packages,
  record,
  installed,
}: {
  readonly packages: ReadonlyMap<string, readonly string[]>;
  readonly record: DependencyRecord;
  readonly installed: ReadonlyMap<string, string | undefined>;
}): string[] {
  const failures: string[] = [];
  for (const id of packages.keys()) {
    const entry = record[id];
    if (entry === undefined || !installed.has(id)) continue;
    const declared = installed.get(id);
    if (entry.note !== undefined && declared === undefined) continue;
    if (declared !== entry.license) {
      failures.push(
        `${id} declares ${String(declared)} in its installed package.json, not the recorded ${String(entry.license)}; run pnpm check:licenses --write`,
      );
    }
  }
  return failures;
}

export function refreshedRecord({
  packages,
  record,
  installed,
}: {
  readonly packages: ReadonlyMap<string, readonly string[]>;
  readonly record: DependencyRecord;
  readonly installed: ReadonlyMap<string, string | undefined>;
}): Record<string, RecordEntry> {
  const refreshed: Record<string, RecordEntry> = {};
  for (const id of packages.keys()) {
    const entry = record[id];
    if (entry?.note !== undefined) refreshed[id] = entry;
    else if (installed.get(id) !== undefined) refreshed[id] = { license: installed.get(id) };
    else if (entry !== undefined) refreshed[id] = entry;
  }
  return refreshed;
}

export function readRecord(repositoryRoot: string): DependencyRecord {
  const path = join(repositoryRoot, recordPath);
  if (!existsSync(path)) return {};
  const record: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isDependencyRecord(record)) {
    throw new Error(`${recordPath} must map each package to its recorded licence`);
  }
  return record;
}

const licenseFileName = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

export interface RelativeFile {
  readonly from: string;
  readonly to: string;
  readonly paths?: Pick<typeof path, 'relative' | 'sep'>;
}

export const slashRelative = ({ from, to, paths = path }: RelativeFile): string =>
  paths.relative(from, to).split(paths.sep).join('/');

export const packageFiles = (directory: string): PackageFile[] => {
  const files: PackageFile[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const stats = lstatSync(path);
      if (stats.isDirectory()) {
        if (name !== 'node_modules') visit(path);
      } else if (stats.isFile()) {
        files.push({ name, path, relativePath: slashRelative({ from: directory, to: path }) });
      }
    }
  };
  visit(directory);
  return files.sort((left, right) => {
    const depth = (file: PackageFile): number => file.relativePath.split('/').length;
    return depth(left) - depth(right) || left.relativePath.localeCompare(right.relativePath);
  });
};

export const licenseTexts = (files: readonly PackageFile[]): string[] =>
  files
    .filter(({ name }) => licenseFileName.test(name))
    .flatMap(({ path, relativePath }) => {
      const text = readFileSync(path, 'utf8').trim();
      if (text.length === 0) return [];
      return [relativePath.includes('/') ? `${relativePath}:\n\n${text}` : text];
    });

export function readCompiledNotices(repositoryRoot: string): JsonRecord {
  const path = join(repositoryRoot, compiledNoticesPath);
  return existsSync(path) ? readJsonRecord(path) : {};
}

const isTextLines = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((line) => typeof line === 'string');

const nonEmptyText = (value: unknown): boolean =>
  isTextLines(value) && value.join('').trim().length > 0;

export function compiledNoticeFailures({
  compiled,
  record,
}: {
  readonly compiled: JsonRecord;
  readonly record: DependencyRecord;
}): string[] {
  return Object.entries(compiled).flatMap(([id, entry]) => {
    const failures: string[] = [];
    if (record[id] === undefined) {
      failures.push(
        `${compiledNoticesPath} records compiled code for ${id}, which ${recordPath} does not list; remove the entry or record the version that ships`,
      );
    }
    if (
      typeof property(entry, 'binary') !== 'string' ||
      typeof property(entry, 'source') !== 'string'
    ) {
      failures.push(`${compiledNoticesPath} entry ${id} must name its binary and its source`);
    }
    const listed = property(entry, 'components');
    const components: readonly unknown[] = Array.isArray(listed) ? listed : [];
    if (components.length === 0) {
      failures.push(`${compiledNoticesPath} entry ${id} must list each compiled component`);
    }
    for (const component of components) {
      const license = property(component, 'license');
      if (
        typeof property(component, 'component') !== 'string' ||
        typeof license !== 'string' ||
        license.length === 0 ||
        !nonEmptyText(property(component, 'text'))
      ) {
        failures.push(
          `${compiledNoticesPath} entry ${id} has a component without a name, a licence, and its licence text`,
        );
      }
    }
    return failures;
  });
}

export const assetFile =
  /\.(?:woff2?|ttf|otf|eot|svg|png|jpe?g|gif|ico|webp|avif|bmp|mp3|wav|ogg|mp4|webm)$/i;

export function readAssetRecord(repositoryRoot: string): JsonRecord {
  const path = join(repositoryRoot, assetRecordPath);
  return existsSync(path) ? readJsonRecord(path) : {};
}

export function assetFailures({
  trackedFiles,
  assets,
}: {
  readonly trackedFiles: readonly string[];
  readonly assets: JsonRecord;
}): string[] {
  const failures: string[] = [];
  const listed = new Set(Object.keys(assets));
  for (const file of trackedFiles) {
    if (!assetFile.test(file)) continue;
    if (!listed.has(file)) {
      failures.push(
        `${file} is a font, icon, image or media file with no licence in ${assetRecordPath}; record where it comes from, its licence, and the licence text`,
      );
    }
  }
  const tracked = new Set(trackedFiles);
  for (const [file, entry] of Object.entries(assets)) {
    if (!tracked.has(file)) {
      failures.push(`${assetRecordPath} lists ${file}, which the repository does not hold`);
    }
    const license = property(entry, 'license');
    if (
      typeof property(entry, 'source') !== 'string' ||
      typeof license !== 'string' ||
      license.length === 0 ||
      !nonEmptyText(property(entry, 'text'))
    ) {
      failures.push(
        `${assetRecordPath} entry ${file} must give its source, licence, and licence text`,
      );
    }
  }
  return failures;
}

export function licenseCheck({
  repositoryRoot,
  write = false,
}: {
  readonly repositoryRoot: string;
  readonly write?: boolean;
}): string[] {
  const lockfile = load(readFileSync(join(repositoryRoot, 'pnpm-lock.yaml'), 'utf8'));
  if (!isLockfile(lockfile))
    throw new Error('pnpm-lock.yaml does not have the shape of a pnpm lockfile');
  const { packages, workspaceDependencies } = productionDependencies(lockfile);
  const workspace = workspacePackages(repositoryRoot);
  const licenseOf = new Map(workspace.map(({ path, manifest }) => [path, manifest.license]));
  const installed = installedLicenses(repositoryRoot);
  let record = readRecord(repositoryRoot);
  if (write) {
    record = refreshedRecord({ packages, record, installed });
    writeFileSync(join(repositoryRoot, recordPath), `${JSON.stringify(record, null, 2)}\n`);
  }
  return [
    ...workspaceFailures({ repositoryRoot, packages: workspace, workspaceDependencies }),
    ...dependencyFailures({ packages, licenseOf, record }),
    ...installedFailures({ packages, record, installed }),
    ...compiledNoticeFailures({ compiled: readCompiledNotices(repositoryRoot), record }),
    ...assetFailures({
      trackedFiles: gitTrackedFiles(repositoryRoot) ?? [],
      assets: readAssetRecord(repositoryRoot),
    }),
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = licenseCheck({
    repositoryRoot: fileURLToPath(new URL('../../', import.meta.url)),
    write: process.argv.includes('--write'),
  });
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  if (failures.length > 0) process.exitCode = 1;
}
