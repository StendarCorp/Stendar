import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
import { enumerateWorkspacePackages } from '../../scripts/open-source/check-readiness-classifications.ts';
import {
  manifestDependencySections,
  parseDependencyConfiguration,
} from '../../scripts/security/ioc-rules.ts';

const require = createRequire(import.meta.url);
const semver: unknown = require('semver');

function callSemver(name: string, args: readonly string[]): unknown {
  const method: unknown =
    typeof semver === 'object' && semver !== null && name in semver
      ? Reflect.get(semver, name)
      : undefined;
  if (typeof method !== 'function') {
    throw new Error(`The semver package has no ${name} function`);
  }
  const result: unknown = Reflect.apply(method, semver, args);
  return result;
}

function satisfies(version: string, range: string): boolean {
  const result = callSemver('satisfies', [version, range]);
  if (typeof result !== 'boolean') throw new Error('semver.satisfies did not return a boolean');
  return result;
}

function valid(version: string): string | null {
  const result = callSemver('valid', [version]);
  if (result !== null && typeof result !== 'string') {
    throw new Error('semver.valid did not return a version string or null');
  }
  return result;
}

function isSubrange(range: unknown, floor: string): boolean {
  return (
    typeof range === 'string' &&
    typeof callSemver('validRange', [range]) === 'string' &&
    callSemver('subset', [range, floor]) === true
  );
}

function entries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a configuration mapping');
  }
  return Object.entries(value);
}

function stringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    entries(value).map(([name, spec]) => {
      if (typeof spec !== 'string') {
        throw new Error(`Expected a dependency specifier for ${name}`);
      }
      return [name, spec];
    }),
  );
}

function dependencyDeclarations(configuration: unknown) {
  return manifestDependencySections.flatMap((section) =>
    entries(fieldOf(configuration, section) ?? {}).map(([name, value]) => ({
      section,
      name,
      value,
    })),
  );
}

function resolvedVersions(lockfile: Record<string, unknown>, packageName: string): string[] {
  const prefix = `${packageName}@`;
  return entries(lockfile.packages)
    .map(([key]) => key.replace(/^\//, ''))
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length).replace(/\(.*$/s, ''));
}

function selectorParts(selector: string): { name: string; version: string } {
  const versionStart = selector.lastIndexOf('@');
  return versionStart > 0
    ? { name: selector.slice(0, versionStart), version: selector.slice(versionStart + 1) }
    : { name: selector, version: '' };
}

function unresolvedPackages(lockfile: Record<string, unknown>, names: Iterable<string>): string[] {
  return [...names].filter((name) => resolvedVersions(lockfile, name).length === 0);
}

const root = process.cwd();
const workspaceYaml = readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8');
const lockfileYaml = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
const workspace = parseDependencyConfiguration(workspaceYaml);
const lockfile = parseDependencyConfiguration(lockfileYaml);
const overrides = stringMap(workspace.overrides);
const securityFloors = new Map([
  ['axios', '>=1.18.1'],
  ['astro', '>=6.4.6'],
  ['dompurify', '>=3.4.11'],
  ['form-data', '>=4.0.6'],
  ['hono', '>=4.12.25'],
  ['lodash', '>=4.18.1'],
  ['qs', '>=6.15.3'],
  ['sharp', '>=0.35.5'],
  ['smol-toml', '>=1.9.0'],
  ['@ungap/structured-clone', '>=1.3.2'],
  ['js-yaml', '^3.15.1 || >=4.3.1'],
  ['undici', '>=7.29.0'],
  ['vite', '^7.3.5 || >=8.0.16'],
  ['ws', '^7.5.11 || >=8.21.0'],
]);

function securityFloorViolations({
  declarations,
  workspace,
}: {
  readonly declarations: readonly {
    readonly location: string;
    readonly name: string;
    readonly range: unknown;
  }[];
  readonly workspace: ReturnType<typeof parseDependencyConfiguration>;
}): string[] {
  return declarations.flatMap(({ location, name, range: declaredRange }) => {
    let range = declaredRange;
    if (typeof range === 'string' && range.startsWith('catalog:')) {
      const catalogName = range.slice('catalog:'.length).trim() || 'default';
      const namedCatalog = fieldOf(workspace.catalogs, catalogName);
      const catalog =
        catalogName === 'default' ? (namedCatalog ?? workspace.catalog) : namedCatalog;
      range = fieldOf(catalog, name);
    }
    const dependency =
      typeof range === 'string' && range.startsWith('npm:')
        ? selectorParts(range.slice('npm:'.length))
        : { name, version: range };
    const floor = securityFloors.get(dependency.name);
    return floor === undefined || isSubrange(dependency.version, floor)
      ? []
      : [`${location} must declare a range contained in ${floor}`];
  });
}

describe('integration: pnpm lockfile overrides', () => {
  it('keeps pnpm policy out of package.json so workspace configuration remains its single writer', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
    );

    expect(manifest).not.toHaveProperty('pnpm');
  });

  it('enforces store integrity, release delay, and reviewed dependency builds', () => {
    expect(workspace).toMatchObject({
      shamefullyHoist: false,
      engineStrict: true,
      verifyStoreIntegrity: true,
      strictStorePkgContentCheck: true,
      strictDepBuilds: true,
      blockExoticSubdeps: true,
    });
    expect(workspace.minimumReleaseAge).toBeGreaterThanOrEqual(4320);
  });

  it('records every current workspace override in the regenerated lockfile without stale overrides', () => {
    expect(stringMap(lockfile.overrides)).toEqual(overrides);
  });

  it('excludes the optional Rolldown WASI runtime subtree from locked installations', () => {
    expect(workspace.ignoredOptionalDependencies).toEqual(['@rolldown/binding-wasm32-wasi']);
    expect(lockfile.ignoredOptionalDependencies).toEqual(workspace.ignoredOptionalDependencies);

    for (const packageName of [
      '@rolldown/binding-wasm32-wasi',
      '@napi-rs/wasm-runtime',
      '@tybys/wasm-util',
    ]) {
      expect(resolvedVersions(lockfile, packageName), packageName).toEqual([]);
    }
  });

  it('names only lockfile-resolved packages in every workspace override selector', () => {
    const selectorPackages = Object.keys(overrides).flatMap((selector) =>
      selector.split(/>(?=[@a-z])/i).map((part) => selectorParts(part).name),
    );

    expect(unresolvedPackages(lockfile, new Set(selectorPackages))).toEqual([]);
  });

  it('keeps build decisions lock-resolved except the retained wasm-util denial under the WASI exclusion', () => {
    const hasWasiExclusion =
      Array.isArray(workspace.ignoredOptionalDependencies) &&
      workspace.ignoredOptionalDependencies.includes('@rolldown/binding-wasm32-wasi') &&
      Array.isArray(lockfile.ignoredOptionalDependencies) &&
      lockfile.ignoredOptionalDependencies.includes('@rolldown/binding-wasm32-wasi');

    expect(
      unresolvedPackages(
        lockfile,
        entries(workspace.allowBuilds)
          .filter(
            ([name, decision]) =>
              name !== '@tybys/wasm-util' || decision !== false || !hasWasiExclusion,
          )
          .map(([name]) => name),
      ),
    ).toEqual([]);
  });

  it('exempts from the release delay only package versions the lockfile resolves', () => {
    const exclusions = workspace.minimumReleaseAgeExclude;
    if (!Array.isArray(exclusions)) {
      throw new Error('Expected a release-age exclusion list');
    }

    const unresolved = exclusions.filter((exclusion: unknown) => {
      if (typeof exclusion !== 'string') {
        return true;
      }
      const { name, version } = selectorParts(exclusion);
      return !resolvedVersions(lockfile, name).includes(version);
    });

    expect(unresolved).toEqual([]);
  });

  it('resolves unconditional dependency pins to the current workspace override version', () => {
    for (const [selector, version] of Object.entries(overrides)) {
      if (selector.includes('>') || selector.lastIndexOf('@') > 0 || !valid(version)) {
        continue;
      }
      for (const resolved of resolvedVersions(lockfile, selector)) {
        expect(resolved, `${selector} must resolve to its workspace override`).toBe(version);
      }
    }
  });

  it('replaces versions matched by workspace security override ranges', () => {
    for (const [selector, version] of Object.entries(overrides)) {
      const rangeStart = selector.lastIndexOf('@');
      if (rangeStart <= 0 || !valid(version)) {
        continue;
      }
      const packageName = selector.slice(0, rangeStart);
      if (packageName.includes('>')) {
        continue;
      }
      const range = selector.slice(rangeStart + 1);
      for (const resolved of resolvedVersions(lockfile, packageName)) {
        if (satisfies(resolved, range)) {
          expect(resolved, `${selector} must resolve to its workspace replacement`).toBe(version);
        }
      }
    }
  });

  it.each([...securityFloors])(
    'keeps resolved %s outside previously remediated vulnerable releases',
    (packageName, safeRange) => {
      for (const version of resolvedVersions(lockfile, packageName)) {
        expect(
          satisfies(version, safeRange),
          `${packageName}@${version} must satisfy ${safeRange}`,
        ).toBe(true);
      }
    },
  );

  it('keeps manifest ranges and lockfile importer specifiers within the security floors', () => {
    const manifestPaths = [
      'package.json',
      ...enumerateWorkspacePackages(root, workspaceYaml).map((path) => `${path}/package.json`),
    ];
    const declarations = [
      ...manifestPaths.flatMap((path) => {
        const manifest: unknown = JSON.parse(readFileSync(resolve(root, path), 'utf8'));
        return dependencyDeclarations(manifest).map(({ section, name, value }) => ({
          location: `${path} ${section}.${name}`,
          name,
          range: value,
        }));
      }),
      ...entries(lockfile.importers).flatMap(([path, importer]) =>
        dependencyDeclarations(importer).map(({ section, name, value }) => ({
          location: `pnpm-lock.yaml importers[${path}].${section}.${name}.specifier`,
          name,
          range: fieldOf(value, 'specifier'),
        })),
      ),
    ];
    expect(securityFloorViolations({ declarations, workspace })).toEqual([]);
  });

  describe('catalog declarations', () => {
    const catalogWorkspace = parseDependencyConfiguration(`catalog:
  astro: ^6.4.7
  vite: ^7.3.4
catalogs:
  tools:
    astro: ^6.4.5
    astro-alias: npm:astro@^6.4.5
    vite: ^7.3.6
`);

    it.each([
      ['astro', 'catalog:'],
      ['astro', 'catalog:default'],
      ['vite', 'catalog:tools'],
    ])('accepts %s using %s when the catalog range meets the floor', (name, range) => {
      const declarations = [{ location: `package.json dependencies.${name}`, name, range }];

      expect(securityFloorViolations({ declarations, workspace: catalogWorkspace })).toEqual([]);
    });

    it.each([
      ['vite', 'catalog:', '^7.3.5 || >=8.0.16'],
      ['astro', 'catalog:tools', '>=6.4.6'],
      ['astro-alias', 'catalog:tools', '>=6.4.6'],
    ])(
      'rejects %s using %s when the catalog range admits a version below the floor',
      (name, range, floor) => {
        const location = `pnpm-lock.yaml importers[.].dependencies.${name}.specifier`;
        const declarations = [{ location, name, range }];

        expect(securityFloorViolations({ declarations, workspace: catalogWorkspace })).toEqual([
          `${location} must declare a range contained in ${floor}`,
        ]);
      },
    );
  });

  it('does not restore known unsafe release deprecation markers', () => {
    expect(lockfileYaml).not.toContain('Potential CWE-502 - Update to 1.3.1 or higher');
    expect(lockfileYaml).not.toContain('Bad release. Please use lodash@4.17.21 instead.');
  });
});
