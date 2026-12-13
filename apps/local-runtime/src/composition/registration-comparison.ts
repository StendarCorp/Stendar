import path from 'node:path';
import { z } from 'zod';

const repositoryPathSchema = z.string().min(1);

export const RegistrationInventorySchema = z
  .object({
    modules: z.array(
      z
        .object({
          id: z.string().min(1),
          role: z.enum(['control', 'feature', 'other']),
          testOnly: z.boolean(),
          tooling: z.boolean(),
          roots: z.array(repositoryPathSchema),
        })
        .strict(),
    ),
    registrations: z.array(
      z
        .object({
          namespace: z.string().min(1),
          ownerModuleId: z.string().min(1),
          sourcePath: repositoryPathSchema,
          targetInterface: repositoryPathSchema,
          registeredByModuleId: z.string().min(1),
        })
        .strict(),
    ),
    packages: z.array(
      z.object({ name: z.string().min(1), directory: repositoryPathSchema }).strict(),
    ),
  })
  .strict();

export type RegistrationInventory = z.infer<typeof RegistrationInventorySchema>;

export type RegistrationHandler =
  | { readonly kind: 'module'; readonly repositoryPath: string }
  | { readonly kind: 'packaged' };

export interface CompositionRegistrationSnapshotEntry {
  readonly namespace: string;
  readonly ownerModuleId: string;
  readonly sourcePath: string;
  readonly targetInterface: string;
  readonly handler: RegistrationHandler;
  readonly registeredByModuleId: string;
  readonly capturedModuleIds: readonly string[];
}

export interface RegistrationComparisonFailure {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

const posixPath = (value: string): string => value.split(path.sep).join('/');

const nodeModulesMarker = '/node_modules/';

export const repositoryPathOfModule = (input: {
  readonly modulePath: string;
  readonly packages: RegistrationInventory['packages'];
  readonly runtimePackage: { readonly name: string; readonly root: string };
}): string | undefined => {
  const modulePath = posixPath(input.modulePath);
  const runtimeRoot = posixPath(input.runtimePackage.root).replace(/\/+$/u, '');
  const runtimeDirectory = input.packages.find(
    (entry) => entry.name === input.runtimePackage.name,
  )?.directory;
  let repositoryPath: string | undefined;
  if (runtimeDirectory !== undefined && runtimeRoot.endsWith(`/${runtimeDirectory}`)) {
    const repositoryRoot = runtimeRoot.slice(0, runtimeRoot.length - runtimeDirectory.length);
    if (modulePath.startsWith(repositoryRoot)) {
      repositoryPath = modulePath.slice(repositoryRoot.length);
    }
  }
  const installed = modulePath.lastIndexOf(nodeModulesMarker);
  if (repositoryPath === undefined && installed >= 0) {
    const segments = modulePath.slice(installed + nodeModulesMarker.length).split('/');
    const nameLength = segments[0]?.startsWith('@') === true ? 2 : 1;
    const owner = input.packages.find(
      (entry) => entry.name === segments.slice(0, nameLength).join('/'),
    );
    if (owner !== undefined) {
      repositoryPath = [owner.directory, ...segments.slice(nameLength)].join('/');
    }
  }
  if (repositoryPath === undefined) return undefined;
  const located = repositoryPath;
  const built = input.packages.find(
    (entry) => located.startsWith(`${entry.directory}/dist/`) && located.endsWith('.js'),
  );
  if (built === undefined) return located;
  const compiled = located.slice(`${built.directory}/dist/`.length, -'.js'.length);
  return `${built.directory}/src/${compiled}.ts`;
};

const normalizedRepositoryPath = (repositoryPath: string): string =>
  path.normalize(repositoryPath).split(path.sep).join('/');

const rootContains = (parent: string, child: string): boolean => {
  const normalizedParent = normalizedRepositoryPath(parent);
  const normalizedChild = normalizedRepositoryPath(child);
  if (normalizedParent === '' || normalizedParent === '.') return true;
  return normalizedParent === normalizedChild || normalizedChild.startsWith(`${normalizedParent}/`);
};

const pathBelongsToRoots = (repositoryPath: string, roots: readonly string[]): boolean =>
  roots.some((root) => rootContains(root, repositoryPath));

const registrationKey = (registration: {
  readonly namespace: string;
  readonly ownerModuleId: string;
  readonly sourcePath: string;
  readonly targetInterface: string;
}): string =>
  [
    registration.namespace,
    registration.ownerModuleId,
    normalizedRepositoryPath(registration.sourcePath),
    normalizedRepositoryPath(registration.targetInterface),
  ].join('\0');

const groupBy = <Item>(
  items: readonly Item[],
  keyOf: (item: Item) => string,
): ReadonlyMap<string, readonly Item[]> => {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
};

export const compareRegistrationSnapshot = ({
  inventory,
  snapshot,
}: {
  readonly inventory: RegistrationInventory;
  readonly snapshot: readonly CompositionRegistrationSnapshotEntry[];
}): readonly RegistrationComparisonFailure[] => {
  const failures: RegistrationComparisonFailure[] = [];
  const modulesById = new Map(inventory.modules.map((entry) => [entry.id, entry]));
  const declaredByKey = new Map<string, RegistrationInventory['registrations'][number]>();
  const duplicateNamespaces = new Set<string>();
  for (const [namespace, declarations] of groupBy(
    inventory.registrations,
    (registration) => registration.namespace,
  )) {
    const owners = new Set(declarations.map((registration) => registration.ownerModuleId));
    if (owners.size > 1 || declarations.length > 1) {
      duplicateNamespaces.add(namespace);
      failures.push({
        code: 'duplicate-registration-ownership',
        path: `inventory.registrations.${namespace}`,
        message: `${namespace}: keep one declared owner for each built-in registration namespace`,
      });
    }
    for (const registration of declarations) {
      declaredByKey.set(registrationKey(registration), registration);
    }
  }
  const snapshotsByKey = groupBy(snapshot, registrationKey);
  const snapshotsByNamespace = groupBy(snapshot, (entry) => entry.namespace);
  for (const [namespace, entries] of snapshotsByNamespace) {
    if (entries.length > 1) {
      failures.push({
        code: 'duplicate-registration-ownership',
        path: `snapshot.${namespace}`,
        message: `${namespace}: capture each built-in registration namespace exactly once`,
      });
    }
  }
  for (const [first, ...rest] of snapshotsByKey.values()) {
    if (
      first !== undefined &&
      rest.length > 0 &&
      snapshotsByNamespace.get(first.namespace)?.length === 1
    ) {
      failures.push({
        code: 'duplicate-registration-ownership',
        path: `snapshot.${first.namespace}`,
        message: `${first.namespace}: capture each built-in registration exactly once`,
      });
    }
  }
  snapshot.forEach((entry, index) => {
    const entryPath = `snapshot[${index}]`;
    const declaration = declaredByKey.get(registrationKey(entry));
    if (declaration === undefined) {
      failures.push({
        code: 'undeclared-registration',
        path: entryPath,
        message: `${entry.namespace}: declare the built-in registration in the static inventory`,
      });
      return;
    }
    const owner = modulesById.get(entry.ownerModuleId);
    entry.capturedModuleIds.forEach((moduleId, capturedIndex) => {
      if (!modulesById.has(moduleId)) {
        failures.push({
          code: 'unknown-captured-registration-module',
          path: `${entryPath}.capturedModuleIds[${capturedIndex}]`,
          message: `${moduleId}: declare every captured implementation module in the static inventory`,
        });
      }
    });
    const moduleHandler = entry.handler.kind === 'module' ? entry.handler : undefined;
    const handlerOwners =
      moduleHandler === undefined
        ? []
        : inventory.modules.filter((module) =>
            pathBelongsToRoots(moduleHandler.repositoryPath, module.roots),
          );
    if (moduleHandler !== undefined && handlerOwners.length !== 1) {
      failures.push({
        code: 'registration-handler-owner-mismatch',
        path: `${entryPath}.handler`,
        message: `${moduleHandler.repositoryPath}: resolve the handler through exactly one declared module root`,
      });
    }
    const handlerOwner = handlerOwners.length === 1 ? handlerOwners[0] : undefined;
    const capturedRole = (moduleId: string) => modulesById.get(moduleId)?.role;
    if (
      owner?.role === 'feature' &&
      ((handlerOwner?.role === 'feature' && handlerOwner.id !== owner.id) ||
        entry.capturedModuleIds.some(
          (moduleId) => capturedRole(moduleId) === 'feature' && moduleId !== owner.id,
        ))
    ) {
      failures.push({
        code: 'feature-to-feature-implementation-capture',
        path: `${entryPath}.capturedModuleIds`,
        message: `${entry.namespace}: inject shared behavior through a control-owned interface`,
      });
    }
    if (
      owner?.role === 'control' &&
      (handlerOwner?.role === 'feature' ||
        entry.capturedModuleIds.some((moduleId) => capturedRole(moduleId) === 'feature'))
    ) {
      failures.push({
        code: 'control-to-feature-registration-dependency',
        path: `${entryPath}.capturedModuleIds`,
        message: `${entry.namespace}: inject the feature implementation through a control-owned contract`,
      });
    }
    if (entry.registeredByModuleId !== declaration.registeredByModuleId) {
      failures.push({
        code: 'registration-through-unapproved-owner',
        path: `${entryPath}.registeredByModuleId`,
        message: `${entry.namespace}: register through an owner approved by ${entry.ownerModuleId}`,
      });
    }
  });
  inventory.registrations.forEach((registration, index) => {
    if (duplicateNamespaces.has(registration.namespace)) return;
    if (!snapshotsByKey.has(registrationKey(registration))) {
      failures.push({
        code: 'missing-declared-registration',
        path: `inventory.registrations[${index}]`,
        message: `${registration.namespace}: include the declared built-in registration in the boot snapshot`,
      });
    }
  });
  return failures;
};
