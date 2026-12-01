import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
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

function validRange(range: string): string | null {
  const result = callSemver('validRange', [range]);
  return typeof result === 'string' ? result : null;
}

function comparatorBoundaryVersions(comparator: string): string[] {
  const boundary = comparator.replace(/^[<>=]+/, '');
  const release = boundary.replace(/-.*$/s, '');
  if (release === '*') return [];

  const nextRelease = ['patch', 'minor', 'major']
    .map((part) => callSemver('inc', [release, part]))
    .find((version) => typeof version === 'string' && valid(version) !== null);
  const versions = typeof nextRelease === 'string' ? [release, nextRelease] : [release];
  if (boundary !== release) {
    versions.push(`${release}-0`, boundary, `${boundary}.0`);
  }
  return versions;
}

function isSubrange(range: unknown, floor: string): boolean {
  if (typeof range !== 'string') return false;
  const declaration = validRange(range);
  const allowed = validRange(floor);
  if (declaration === null || allowed === null) return false;

  const comparators = `${declaration}||${allowed}`.split(/[\s|]+/);
  const versions = new Set(['0.0.0', ...comparators.flatMap(comparatorBoundaryVersions)]);
  return [...versions].every(
    (version) =>
      valid(version) !== null && (!satisfies(version, range) || satisfies(version, floor)),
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

function dependencySpecifier(name: string, range: unknown) {
  if (typeof range !== 'string' || !range.startsWith('npm:')) {
    return { name, version: range };
  }
  const specifier = range.slice('npm:'.length);
  return validRange(specifier) === null ? selectorParts(specifier) : { name, version: specifier };
}

function unresolvedPackages(lockfile: Record<string, unknown>, names: Iterable<string>): string[] {
  return [...names].filter((name) => resolvedVersions(lockfile, name).length === 0);
}

const root = process.cwd();
const lockfileYaml = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
const workspace = parseDependencyConfiguration(
  readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8'),
);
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
    const dependency = dependencySpecifier(name, range);
    const floor = securityFloors.get(dependency.name);
    return floor === undefined || isSubrange(dependency.version, floor)
      ? []
      : [`${location} must declare a range contained in ${floor}`];
  });
}

function declaredSecurityFloorViolations({
  root,
  workspace,
  lockfile,
}: {
  readonly root: string;
  readonly workspace: ReturnType<typeof parseDependencyConfiguration>;
  readonly lockfile: ReturnType<typeof parseDependencyConfiguration>;
}): string[] {
  const importers = entries(lockfile.importers);
  if (!importers.some(([path]) => path !== '.')) {
    throw new Error('Expected pnpm-lock.yaml to contain at least one non-root workspace importer');
  }
  const manifestPaths = importers.map(([path]) =>
    path === '.' ? 'package.json' : `${path}/package.json`,
  );
  const declarations = [
    ...manifestPaths.flatMap((path) => {
      const manifest: unknown = JSON.parse(readFileSync(resolve(root, path), 'utf8'));
      return dependencyDeclarations(manifest).map(({ section, name, value }) => ({
        location: `${path} ${section}.${name}`,
        name,
        range: value,
      }));
    }),
    ...importers.flatMap(([path, importer]) =>
      dependencyDeclarations(importer).map(({ section, name, value }) => ({
        location: `pnpm-lock.yaml importers[${path}].${section}.${name}.specifier`,
        name,
        range: fieldOf(value, 'specifier'),
      })),
    ),
  ];
  return securityFloorViolations({ declarations, workspace });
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
    expect(declaredSecurityFloorViolations({ root, workspace, lockfile })).toEqual([]);
  });

  it('rejects the old sharp declaration with either a block or inline workspace packages list', () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'stendar-lockfile-overrides-'));
    try {
      mkdirSync(resolve(fixtureRoot, 'docs'));
      writeFileSync(resolve(fixtureRoot, 'package.json'), '{}');
      writeFileSync(
        resolve(fixtureRoot, 'docs/package.json'),
        '{"dependencies":{"sharp":"^0.34.5"}}',
      );
      const fixtureLockfile = parseDependencyConfiguration('importers:\n  .: {}\n  docs: {}\n');

      for (const packagesYaml of ['packages:\n  - docs\n', 'packages: [docs]\n']) {
        expect(
          declaredSecurityFloorViolations({
            root: fixtureRoot,
            workspace: parseDependencyConfiguration(packagesYaml),
            lockfile: fixtureLockfile,
          }),
          packagesYaml,
        ).toEqual([
          'docs/package.json dependencies.sharp must declare a range contained in >=0.35.5',
        ]);
      }
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  describe('dependency declarations', () => {
    it.each([
      ['sharp', '>0.35.4'],
      ['sharp', '>0.35.4 <0.36.0'],
      ['astro', '>6.4.5 <7.0.0'],
      ['sharp', '^0.35.5 || >0.34.5 <0.34.6'],
      ['vite', '>7.3.4 <8.0.0 || >=8.0.16'],
    ])('accepts %s at %s when every matching version is patched', (name, range) => {
      const declarations = [{ location: `package.json dependencies.${name}`, name, range }];

      expect(securityFloorViolations({ declarations, workspace })).toEqual([]);
    });

    it.each([
      ['astro', '^6.4.3', '>=6.4.6'],
      ['sharp', '^0.34.5', '>=0.35.5'],
      ['sharp', 'npm:^0.34.5', '>=0.35.5'],
      ['astro', '>6.4.5 <6.4.6-beta.1', '>=6.4.6'],
      ['vite', '>=7.3.5 <8.0.17', '^7.3.5 || >=8.0.16'],
    ])('rejects %s at %s when a matching version is outside the floor', (name, range, floor) => {
      const location = `package.json dependencies.${name}`;
      const declarations = [{ location, name, range }];

      expect(securityFloorViolations({ declarations, workspace })).toEqual([
        `${location} must declare a range contained in ${floor}`,
      ]);
    });

    it('rejects a sharp range that admits an unpatched prerelease above a 256-character bound', () => {
      const location = 'package.json dependencies.sharp';
      const range = `>0.35.4-${'a'.repeat(249)} <0.35.4`;
      const declarations = [{ location, name: 'sharp', range }];

      expect(securityFloorViolations({ declarations, workspace })).toEqual([
        `${location} must declare a range contained in >=0.35.5`,
      ]);
    });
  });

  describe('catalog declarations', () => {
    const catalogWorkspace = parseDependencyConfiguration(`catalog:
  astro: ^6.4.7
  vite: ^7.3.4
catalogs:
  tools:
    astro: ^6.4.5
    astro-alias: npm:astro@^6.4.5
    sharp: npm:^0.34.5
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
      ['sharp', 'catalog:tools', '>=0.35.5'],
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
