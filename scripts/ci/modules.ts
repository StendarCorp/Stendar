import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const modulesPath = 'scripts/ci/modules.json';

export interface Registration {
  readonly namespace: string;
  readonly sourcePath: string;
  readonly targetInterface: string;
  readonly registeredByModuleId: string;
}

export interface Module {
  readonly id: string;
  readonly roots: readonly string[];
  readonly moneyPath?: true;
  readonly custody?: true;
  readonly tooling?: true;
  readonly testOnly?: true;
  readonly registrations?: readonly Registration[];
}

export const registrationInventoryInputs = [
  modulesPath,
  'scripts/ci/modules.ts',
  'scripts/ci/registration-inventory.ts',
  'scripts/ci/repository-facts.ts',
  'scripts/open-source/check-readiness-classifications.ts',
  'scripts/security/ioc-rules.ts',
  'pnpm-workspace.yaml',
  'apps/local-runtime/package.json',
];

const moduleKeys = new Set([
  'id',
  'roots',
  'moneyPath',
  'custody',
  'tooling',
  'testOnly',
  'registrations',
]);
const flagKeys = ['moneyPath', 'custody', 'tooling', 'testOnly'] as const;
const registrationKeys = [
  'namespace',
  'sourcePath',
  'targetInterface',
  'registeredByModuleId',
] as const;
const moduleIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class ModulesError extends Error {
  readonly failures: string[];

  constructor(failures: string[]) {
    super(failures.map((failure) => `${modulesPath}: ${failure}`).join('\n'));
    this.name = 'ModulesError';
    this.failures = failures;
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function isRepositoryPath(value: unknown): value is string {
  return (
    isText(value) &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('\\') &&
    value.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

export function contains(root: string, file: string): boolean {
  return file === root || file.startsWith(`${root}/`);
}

function registrationFailures(entry: Readonly<Record<string, unknown>>, where: string): string[] {
  if (!Object.hasOwn(entry, 'registrations')) return [];
  const registrations = entry['registrations'];
  if (!Array.isArray(registrations) || registrations.length === 0)
    return [`${where}.registrations: list at least one registration, or remove the field`];
  return registrations.flatMap((registration: unknown, index) => {
    const at = `${where}.registrations[${index}]`;
    if (!isObject(registration)) return [`${at}: use an object`];
    const keys = Object.keys(registration).sort();
    if (keys.join() !== [...registrationKeys].sort().join())
      return [`${at}: use exactly the fields ${registrationKeys.join(', ')}`];
    return registrationKeys.flatMap((key) =>
      (key === 'namespace' || key === 'registeredByModuleId' ? isText : isRepositoryPath)(
        registration[key],
      )
        ? []
        : [
            `${at}.${key}: set a non-empty ${key === 'namespace' || key === 'registeredByModuleId' ? 'string' : 'repository path'}`,
          ],
    );
  });
}

function moduleFailures(entry: unknown, index: number): string[] {
  const where = `modules[${index}]`;
  if (!isObject(entry)) return [`${where}: use an object`];
  const failures = Object.keys(entry)
    .filter((key) => !moduleKeys.has(key))
    .map((key) => `${where}.${key}: remove this field; a module has ${[...moduleKeys].join(', ')}`);
  const id = entry['id'];
  const roots = entry['roots'];
  if (!isText(id) || !moduleIdPattern.test(id))
    failures.push(`${where}.id: use a lowercase id made of words joined by hyphens`);
  if (!Array.isArray(roots) || roots.length === 0)
    failures.push(`${where}.roots: list at least one repository path`);
  else
    roots.forEach((root: unknown, rootIndex) => {
      if (!isRepositoryPath(root))
        failures.push(
          `${where}.roots[${rootIndex}]: use a repository path without a trailing slash`,
        );
    });
  for (const flag of flagKeys)
    if (Object.hasOwn(entry, flag) && entry[flag] !== true)
      failures.push(`${where}.${flag}: set it to true or remove it`);
  return [...failures, ...registrationFailures(entry, where)];
}

const isModule = (entry: unknown): entry is Module => moduleFailures(entry, 0).length === 0;

function crossModuleFailures(modules: readonly Module[]): string[] {
  const failures: string[] = [];
  const ids = new Set<string>();
  for (const entry of modules) {
    if (ids.has(entry.id)) failures.push(`${entry.id}: keep one module with this id`);
    ids.add(entry.id);
  }
  const roots = modules.flatMap((entry) => entry.roots.map((root) => ({ id: entry.id, root })));
  roots.forEach((first, index) => {
    for (const second of roots.slice(index + 1))
      if (contains(first.root, second.root) || contains(second.root, first.root))
        failures.push(
          `${first.id} ${first.root} and ${second.id} ${second.root}: overlapping roots; give each path one owner`,
        );
  });
  const namespaces = new Set<string>();
  for (const entry of modules)
    for (const registration of entry.registrations ?? []) {
      if (namespaces.has(registration.namespace))
        failures.push(`${registration.namespace}: declare each registration namespace once`);
      namespaces.add(registration.namespace);
      if (!ids.has(registration.registeredByModuleId))
        failures.push(
          `${entry.id} ${registration.namespace}: registeredByModuleId ${registration.registeredByModuleId} names no module`,
        );
      if (!entry.roots.some((root) => contains(root, registration.sourcePath)))
        failures.push(
          `${entry.id} ${registration.namespace}: move sourcePath ${registration.sourcePath} under one of this module's roots`,
        );
    }
  return failures;
}

export function parseModules(source: string): readonly Module[] {
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch (error) {
    throw new ModulesError([
      `not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  if (
    !isObject(document) ||
    Object.keys(document).join() !== 'modules' ||
    !Array.isArray(document.modules)
  )
    throw new ModulesError(['use an object whose only field is a modules array']);
  const entries: readonly unknown[] = document['modules'];
  const failures = entries.flatMap(moduleFailures);
  if (failures.length) throw new ModulesError(failures);
  const modules = entries.filter(isModule);
  const crossFailures = crossModuleFailures(modules);
  if (crossFailures.length) throw new ModulesError(crossFailures);
  return modules;
}

export function readModules(repoRoot: string): readonly Module[] {
  return parseModules(readFileSync(join(repoRoot, modulesPath), 'utf8'));
}

const testRoot = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.test\.[cm]?[jt]sx?$/;

export function moneyPathSourceRoots(modules: readonly Module[]): string[] {
  return modules
    .filter((entry) => entry.moneyPath === true)
    .flatMap((entry) => entry.roots.filter((root) => !testRoot.test(root)));
}

export function custodySourceRoots(modules: readonly Module[]): string[] {
  return modules
    .filter((entry) => entry.custody === true)
    .flatMap((entry) => entry.roots.filter((root) => !testRoot.test(root)));
}

export function ownershipFailures({
  modules,
  files,
}: {
  readonly modules: readonly Module[];
  readonly files: readonly string[];
}): string[] {
  const tracked = new Set(files);
  const failures: string[] = [];
  const roots = modules.flatMap((entry) => entry.roots.map((root) => ({ id: entry.id, root })));
  for (const file of files) {
    const owners = roots.filter(({ root }) => contains(root, file));
    if (owners.length === 0)
      failures.push(`${file}: assign this file to one module root in ${modulesPath}`);
  }
  for (const { id, root } of roots)
    if (!files.some((file) => contains(root, file)))
      failures.push(`${modulesPath}: ${id} root ${root} names no tracked file; remove it`);
  for (const entry of modules)
    for (const registration of entry.registrations ?? [])
      for (const field of ['sourcePath', 'targetInterface'] as const)
        if (!tracked.has(registration[field]))
          failures.push(
            `${modulesPath}: ${entry.id} ${registration.namespace} ${field} ${registration[field]} is not a tracked file`,
          );
  return failures;
}
