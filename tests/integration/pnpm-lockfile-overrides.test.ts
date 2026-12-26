import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { fieldOf } from '../../scripts/ci/unknown-fields.ts';
import {
  manifestDependencySections,
  parseDependencyConfiguration,
} from '../../scripts/security/ioc-rules.ts';
import { matching } from '../matchers.ts';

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

function firstIntegerWhere(upper: bigint, matches: (value: number) => boolean): bigint {
  let lower = 0n;
  while (lower < upper) {
    const middle = (lower + upper) / 2n;
    if (matches(Number(middle))) upper = middle;
    else lower = middle + 1n;
  }
  return lower;
}

const prereleaseIdentifierCharacters =
  '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function nextPrereleaseIdentifier(identifier: string, width: number): string | undefined {
  if (/^\d+$/u.test(identifier)) {
    const upper = 10n ** BigInt(width) - 1n;
    const value = Number(identifier);
    return Number(upper) > value ? String(firstIntegerWhere(upper, (next) => next > value)) : '-';
  }
  if (identifier.length < width) return `${identifier}-`;

  for (let index = identifier.length - 1; index >= 0; index--) {
    const charactersAfter = prereleaseIdentifierCharacters.slice(
      prereleaseIdentifierCharacters.indexOf(identifier.charAt(index)) + 1,
    );
    for (const character of charactersAfter) {
      const candidate = `${identifier.slice(0, index)}${character}`;
      if (/\D/u.test(candidate)) return candidate;
      if (candidate.length < width) return `${candidate}-`;
    }
  }
  return undefined;
}

function lastPrereleaseIdentifier(boundary: string): { stem: string; spelling: string } {
  const start = Math.max(boundary.indexOf('-'), boundary.lastIndexOf('.')) + 1;
  return { stem: boundary.slice(0, start), spelling: boundary.slice(start) };
}

function prereleaseBoundaryVersions(boundary: string): string[] {
  const release = boundary.slice(0, boundary.indexOf('-'));
  const versions = [`${release}-0`, boundary];
  const child = `${boundary}.0`;
  if (valid(child) !== null) versions.push(child);

  const { stem, spelling } = lastPrereleaseIdentifier(boundary);
  const width = spelling.length + Number(valid(`${boundary}-`) !== null);
  const sibling = nextPrereleaseIdentifier(spelling, width);
  if (sibling !== undefined) versions.push(`${stem}${sibling}`);
  return versions;
}

function stableBoundaryVersions(boundary: string): string[] {
  const release = boundary.replace(/-.*$/s, '');
  if (release === '*') return [];

  const nextRelease = ['patch', 'minor', 'major']
    .map((part) => callSemver('inc', [release, part]))
    .find((version) => typeof version === 'string' && valid(version) !== null);
  return typeof nextRelease === 'string' ? [release, nextRelease] : [release];
}

function prereleasePrefixes(boundary: string): string[] {
  const releaseEnd = boundary.indexOf('-');
  if (releaseEnd === -1) return [];

  const prefixes = [boundary];
  for (
    let end = boundary.lastIndexOf('.');
    end > releaseEnd;
    end = boundary.lastIndexOf('.', end - 1)
  ) {
    prefixes.push(boundary.slice(0, end));
  }
  return prefixes;
}

function alternateRoundedPrereleases(prefixes: Iterable<string>): string[] {
  const groups = new Map<
    string,
    { stem: string; rounded: number; example: bigint; spellings: Set<string> }
  >();
  for (const prefix of prefixes) {
    const { stem, spelling } = lastPrereleaseIdentifier(prefix);
    if (!/^\d+$/u.test(spelling)) continue;

    const rounded = Number(spelling);
    if (Number.isSafeInteger(rounded)) continue;

    const key = `${stem}:${rounded}`;
    const group = groups.get(key) ?? {
      stem,
      rounded,
      example: BigInt(spelling),
      spellings: new Set<string>(),
    };
    group.spellings.add(spelling);
    groups.set(key, group);
  }

  return [...groups.values()].flatMap(({ stem, rounded, example, spellings }) => {
    let alternate = firstIntegerWhere(example, (candidate) => candidate >= rounded);
    while (spellings.has(String(alternate))) alternate += 1n;
    const version = `${stem}${alternate}`;
    return Number(alternate) === rounded && valid(version) !== null ? [version] : [];
  });
}

function isSubrange(range: unknown, floor: string): boolean {
  if (typeof range !== 'string') return false;
  const declaration = validRange(range);
  const allowed = validRange(floor);
  if (declaration === null || allowed === null) return false;

  const boundaries = [
    ...new Set(
      `${declaration}||${allowed}`
        .split(/[\s|]+/u)
        .map((comparator) => comparator.replace(/^[<>=]+/, '')),
    ),
  ];
  const prefixes = new Set(boundaries.flatMap(prereleasePrefixes));
  const versions = new Set([
    '0.0.0',
    ...boundaries.flatMap(stableBoundaryVersions),
    ...[...prefixes].flatMap(prereleaseBoundaryVersions),
    ...alternateRoundedPrereleases(prefixes),
  ]);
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

const floorOverride =
  /^(?<name>(?:@[\w.-]+\/)?[\w.-]+)@<(?<floor>(?!0\.0\.)(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})$/u;

interface Dependent {
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
}

function lockedDependents(root: string, lockfile: Record<string, unknown>): Dependent[] {
  const locked = new Set(entries(lockfile.packages).map(([key]) => key));
  return globSync('node_modules/.pnpm/*/node_modules/{*,@*/*}/package.json', { cwd: root })
    .map((file): unknown => JSON.parse(readFileSync(resolve(root, file), 'utf8')))
    .filter((dependent) =>
      locked.has(`${String(fieldOf(dependent, 'name'))}@${String(fieldOf(dependent, 'version'))}`),
    )
    .map((dependent) => ({
      dependencies: fieldOf(dependent, 'dependencies'),
      optionalDependencies: fieldOf(dependent, 'optionalDependencies'),
    }));
}

function overrideFaults(
  overrides: Readonly<Record<string, string>>,
  dependents: readonly Dependent[],
  lockfile: Record<string, unknown>,
): string[] {
  const named = new Set<string>();
  return Object.entries(overrides).flatMap(([selector, target]) => {
    const line = `'${selector}': ${target}`;
    const { name, floor } = floorOverride.exec(selector)?.groups ?? {};
    if (name === undefined || floor === undefined || target !== `^${floor}` || named.has(name)) {
      return [
        `${line} must read 'name@<X': ^X, with one stable version X and one line per package`,
      ];
    }
    named.add(name);
    if (unresolvedPackages(lockfile, [name]).length > 0) {
      return [
        `${line} is for a package that is not locked. Delete it from pnpm-workspace.yaml and run pnpm install.`,
      ];
    }
    const replaced = dependents
      .flatMap(({ dependencies, optionalDependencies }) => [
        fieldOf(dependencies, name),
        fieldOf(optionalDependencies, name),
      ])
      .filter((range) => typeof range === 'string')
      .filter((range) => callSemver('intersects', [range, `<${floor}`]) === true);
    if (!replaced.some((range) => callSemver('gtr', [floor, range]) === true)) {
      return [`${line} lifts nothing. Delete it from pnpm-workspace.yaml and run pnpm install.`];
    }
    const later = String(validRange(target)).replace(/^.*</u, '>=');
    return replaced.some((range) => callSemver('intersects', [range, later]) === true)
      ? [`${line} keeps ${name} back for a package that accepts ${later}`]
      : [];
  });
}

function dependencySpecifier(name: string, range: unknown) {
  if (typeof range !== 'string' || !range.startsWith('npm:')) {
    return { name, range };
  }
  const specifier = range.slice('npm:'.length);
  if (validRange(specifier) !== null) return { name, range: specifier };
  const alias = selectorParts(specifier);
  return { name: alias.name, range: alias.version };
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
const manifest: unknown = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));

const securityFloors = new Map([
  ['@modelcontextprotocol/client', '>=2.3.0'],
  ['@modelcontextprotocol/core', '>=2.3.0'],
  ['@modelcontextprotocol/server', '>=2.3.0'],
  ['@vitest/mocker', '^4.1.12 || >=5.0.3'],
  ['axios', '>=1.18.1'],
  ['astro', '>=7.4.7'],
  ['cross-spawn', '>=7.1.0'],
  ['css-what', '>=8.1.0'],
  ['devalue', '>=5.9.3'],
  ['dompurify', '>=3.4.11'],
  ['domutils', '>=4.1.0'],
  ['esbuild', '>=0.28.1'],
  ['form-data', '>=4.0.6'],
  ['hono', '>=4.12.25'],
  ['i18next', '>=26.3.4'],
  ['lodash', '>=4.18.1'],
  ['minimatch', '>=11.0.10'],
  ['nanoid', '^3.3.18 || >=5.1.16'],
  ['parse5', '>=8.1.1'],
  ['postcss', '>=8.5.23'],
  ['qs', '>=6.16.1'],
  ['semver', '>=7.8.6'],
  ['sharp', '>=0.35.5'],
  ['smol-toml', '>=1.9.1'],
  ['svgo', '>=4.1.0'],
  ['terser', '>=5.51.3'],
  ['tinypool', '>=2.1.2'],
  ['@ungap/structured-clone', '>=1.3.2'],
  ['happy-dom', '>=21.0.4'],
  ['js-yaml', '^3.15.2 || >=4.3.2'],
  ['source-map-js', '>=1.2.2'],
  ['undici', '^6.29.1 || ^7.30.2 || >=8.12.4'],
  ['vite', '^7.3.8 || ~8.1.7 || ~8.2.5 || >=8.3.7'],
  ['vitest', '>=4.1.11'],
  ['ws', '^7.5.14 || >=8.23.0'],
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
    return floor === undefined || isSubrange(dependency.range, floor)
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

  it('supports the minimum workspace Node version in every required locked package with a Node engine range', () => {
    const { engines } = Object.fromEntries(entries(manifest));
    const { node: workspaceRange } = stringMap(engines);
    if (workspaceRange === undefined)
      throw new Error('Expected package.json to declare engines.node');

    const minimum = callSemver('minVersion', [workspaceRange]);
    if (
      typeof minimum !== 'object' ||
      minimum === null ||
      !('version' in minimum) ||
      typeof minimum.version !== 'string'
    ) {
      throw new Error(
        `Expected a minimum Node version for package.json engines.node ${workspaceRange}`,
      );
    }
    const { version: minimumVersion } = minimum;

    const requiredPackages = new Set(
      entries(lockfile.snapshots).flatMap(([key, snapshot]) =>
        Object.fromEntries(entries(snapshot)).optional === true ? [] : [key.replace(/\(.*$/s, '')],
      ),
    );
    const incompatiblePackages = entries(lockfile.packages).flatMap(([name, metadata]) => {
      const { engines: packageEngines } = Object.fromEntries(entries(metadata));
      if (packageEngines === undefined || !requiredPackages.has(name)) return [];

      const { node } = stringMap(packageEngines);
      return node !== undefined && !satisfies(minimumVersion, node)
        ? [`${name} requires Node ${node}`]
        : [];
    });

    expect(incompatiblePackages, `Locked packages must support Node ${minimumVersion}`).toEqual([]);
  });

  it('records every current workspace override in the regenerated lockfile without stale overrides', () => {
    expect(stringMap(lockfile.overrides)).toEqual(overrides);
  });

  it('excludes workspace-ignored optional packages, wasm32 fallback builds and their runtimes from the lockfile', () => {
    const ignoredPackages = workspace.ignoredOptionalDependencies;
    if (
      !Array.isArray(ignoredPackages) ||
      !ignoredPackages.every((name: unknown) => typeof name === 'string')
    ) {
      throw new Error('Expected pnpm-workspace.yaml to list ignored optional package names');
    }
    expect(lockfile.ignoredOptionalDependencies).toEqual(ignoredPackages);

    for (const packageName of ignoredPackages) {
      expect(resolvedVersions(lockfile, packageName), packageName).toEqual([]);
    }

    const wasmRuntimes = new Set([
      '@emnapi/core',
      '@emnapi/runtime',
      '@napi-rs/wasm-runtime',
      '@tybys/wasm-util',
    ]);
    const lockedWasmPackages = entries(lockfile.packages)
      .map(([key]) => selectorParts(key.replace(/^\//, '')).name)
      .filter((name) => /-wasm32(?:-wasi)?$/.test(name) || wasmRuntimes.has(name));
    expect(lockedWasmPackages).toEqual([]);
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
    const { minimumReleaseAgeExclude: exclusions = [] } = workspace;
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

  it('overrides a dependency only with a floor that a locked package cannot reach by itself', () => {
    expect(overrideFaults(overrides, lockedDependents(root, lockfile), lockfile)).toEqual([]);
  });

  it('locks no version that an override replaces', () => {
    const replaced = Object.keys(overrides).flatMap((selector) => {
      const { name, version } = selectorParts(selector);
      return resolvedVersions(lockfile, name)
        .filter((resolved) => satisfies(resolved, version))
        .map((resolved) => `${name}@${resolved}`);
    });
    expect(replaced).toEqual([]);
  });

  describe('override rule', () => {
    const old = { dependencies: { library: '^6.0.0', pinned: '8.21.0', patch: '0.0.2' } };
    const open = { dependencies: { library: '^6.0.0 || ^7.0.0 || ^8.0.0' } };
    const excluded = { optionalDependencies: { 'platform-binary': '1.0.0' } };
    const locked = {
      packages: {
        'library@7.0.0': {},
        'pinned@8.23.0': {},
        'patch@0.0.3': {},
        'unasked@1.0.0': {},
      },
    };

    it.each([
      [{ 'library@<7.0.0': '^7.0.0', 'pinned@<8.23.0': '^8.23.0' }, [old]],
      [{ 'pinned@<8.23.0': '^8.23.0' }, [old, open]],
      [{ 'library@<7.0.0': '^7.0.0' }, [{ optionalDependencies: { library: '^6.0.0' } }]],
    ])('accepts %j', (candidate, dependents) => {
      expect(overrideFaults(candidate, dependents, locked)).toEqual([]);
    });

    it.each([
      [{ 'library@<7.0.0': '7.0.0' }, [old], 'must read'],
      [{ 'library@<7.0.0': '>=7.0.0' }, [old], 'must read'],
      [{ 'library@<7.0.0': '^7.0.1' }, [old], 'must read'],
      [{ 'library@<7.0.0-rc.1': '^7.0.0-rc.1' }, [old], 'must read'],
      [{ 'library@>=6.0.0 <7.0.0': '^7.0.0' }, [old], 'must read'],
      [{ 'patch@<0.0.3': '^0.0.3' }, [old], 'must read'],
      [{ library: '7.0.0' }, [old], 'must read'],
      [{ 'old@^1.0.0>pinned@<8.23.0': '^8.23.0' }, [old], 'must read'],
      [{ 'library@<7.0.0': '^7.0.0' }, [open], 'lifts nothing. Delete it'],
      [{ 'unasked@<1.0.0': '^1.0.0' }, [old], 'lifts nothing. Delete it'],
      [{ 'platform-binary@<2.0.0': '^2.0.0' }, [excluded], 'is for a package that is not locked'],
      [{ 'library@<7.0.0': '^7.0.0' }, [old, open], 'keeps library back'],
    ])('rejects %j', (candidate, dependents, fault) => {
      expect(overrideFaults(candidate, dependents, locked)).toEqual([
        matching.stringContaining(fault),
      ]);
    });

    it('rejects a second line for one package', () => {
      const candidate = { 'pinned@<8.23.0': '^8.23.0', 'pinned@<8.22.0': '^8.22.0' };
      expect(overrideFaults(candidate, [old], locked)).toEqual([
        matching.stringContaining("'pinned@<8.22.0': ^8.22.0 must read"),
      ]);
    });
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

  it('resolves patched Terser from every Vite snapshot', () => {
    const floor = securityFloors.get('terser');
    if (floor === undefined) throw new Error('Expected a security floor for terser');

    const snapshots = Object.fromEntries(entries(lockfile.snapshots));
    const viteSnapshots = Object.entries(snapshots).filter(([name]) => name.startsWith('vite@'));
    expect(viteSnapshots.length).toBeGreaterThan(0);

    const invalid = viteSnapshots.flatMap(([name, snapshot]) => {
      const { dependencies, optionalDependencies } = Object.fromEntries(entries(snapshot));
      const terser =
        stringMap(dependencies ?? {}).terser ?? stringMap(optionalDependencies ?? {}).terser;
      return terser !== undefined &&
        satisfies(terser.replace(/\(.*$/s, ''), floor) &&
        Object.hasOwn(snapshots, `terser@${terser}`)
        ? []
        : [`${name}: ${terser ?? 'missing Terser'}`];
    });

    expect(invalid, `Every Vite snapshot must resolve Terser ${floor}`).toEqual([]);
  });

  it.each([
    ['@vitest/mocker', '4.1.11', '4.1.12'],
    ['@vitest/mocker', '5.0.2', '5.0.3'],
    ['cross-spawn', '7.0.6', '7.1.0'],
    ['css-what', '8.0.0', '8.1.0'],
    ['domutils', '4.0.2', '4.1.0'],
    ['esbuild', '0.28.0', '0.28.1'],
    ['happy-dom', '21.0.3', '21.0.4'],
    ['i18next', '26.3.3', '26.3.4'],
    ['js-yaml', '3.15.1', '3.15.2'],
    ['js-yaml', '4.3.1', '4.3.2'],
    ['minimatch', '11.0.9', '11.0.10'],
    ['nanoid', '3.3.17', '3.3.18'],
    ['nanoid', '5.1.15', '5.1.16'],
    ['parse5', '8.1.0', '8.1.1'],
    ['postcss', '8.5.22', '8.5.23'],
    ['qs', '6.16.0', '6.16.1'],
    ['semver', '7.8.5', '7.8.6'],
    ['sharp', '0.35.4', '0.35.5'],
    ['smol-toml', '1.9.0', '1.9.1'],
    ['source-map-js', '1.2.1', '1.2.2'],
    ['svgo', '4.0.2', '4.1.0'],
    ['terser', '5.51.2', '5.51.3'],
    ['undici', '6.29.0', '6.29.1'],
    ['undici', '7.30.1', '7.30.2'],
    ['undici', '8.12.3', '8.12.4'],
    ['vite', '7.3.7', '7.3.8'],
    ['vite', '8.1.6', '8.1.7'],
    ['vite', '8.2.4', '8.2.5'],
    ['vite', '8.3.6', '8.3.7'],
    ['vitest', '4.1.10', '4.1.11'],
    ['ws', '7.5.13', '7.5.14'],
    ['ws', '8.21.0', '8.23.0'],
    ['@ungap/structured-clone', '1.3.1', '1.3.2'],
  ])('rejects %s %s and accepts %s in its security floor', (packageName, affected, patched) => {
    const floor = securityFloors.get(packageName);
    if (floor === undefined) throw new Error(`Expected a security floor for ${packageName}`);
    expect(satisfies(affected, floor)).toBe(false);
    expect(satisfies(patched, floor)).toBe(true);
  });

  it.each([
    ['cross-spawn', `7.0.${Number.MAX_SAFE_INTEGER}`],
    ['css-what', `8.0.${Number.MAX_SAFE_INTEGER}`],
    ['domutils', `4.0.${Number.MAX_SAFE_INTEGER}`],
    ['ws', `8.22.${Number.MAX_SAFE_INTEGER}`],
  ])('excludes %s %s at the last stable version below the cutoff', (packageName, version) => {
    const floor = securityFloors.get(packageName);
    if (floor === undefined) throw new Error(`Expected a security floor for ${packageName}`);

    expect(valid(version)).toBe(version);
    expect(satisfies(version, floor)).toBe(false);
  });

  it('keeps manifest ranges and lockfile importer specifiers within the security floors', () => {
    expect(declaredSecurityFloorViolations({ root, workspace, lockfile })).toEqual([]);
  });

  it.each([
    ['docs/package.json dependencies.sharp', '^0.34.5', '^0.35.5'],
    ['pnpm-lock.yaml importers[docs].dependencies.sharp.specifier', '^0.35.5', '^0.34.5'],
  ])(
    'rejects the old sharp range in %s with either workspace packages list syntax',
    (location, manifestRange, importerRange) => {
      const fixtureRoot = mkdtempSync(resolve(tmpdir(), 'stendar-lockfile-overrides-'));
      try {
        mkdirSync(resolve(fixtureRoot, 'docs'));
        writeFileSync(resolve(fixtureRoot, 'package.json'), '{}');
        writeFileSync(
          resolve(fixtureRoot, 'docs/package.json'),
          JSON.stringify({ dependencies: { sharp: manifestRange } }),
        );
        const fixtureLockfile = parseDependencyConfiguration(`importers:
  .: {}
  docs:
    dependencies:
      sharp:
        specifier: ${importerRange}
        version: 0.35.5
`);

        for (const packagesYaml of ['packages:\n  - docs\n', 'packages: [docs]\n']) {
          expect(
            declaredSecurityFloorViolations({
              root: fixtureRoot,
              workspace: parseDependencyConfiguration(packagesYaml),
              lockfile: fixtureLockfile,
            }),
            packagesYaml,
          ).toEqual([`${location} must declare a range contained in >=0.35.5`]);
        }
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
  );

  describe('dependency declarations', () => {
    it.each([
      '>=1.2.3-9007199254740993.z <1.2.3-9007199254740992.a',
      '>=1.2.3-9007199254740993.z <=1.2.3-9007199254740993.a',
      '>1.2.3-9007199254740992.a >1.2.3-9007199254740993.a <1.2.3',
    ])('preserves prerelease ordering for numeric spellings in %s', (range) => {
      expect(isSubrange(range, '>=1.2.3')).toBe(false);
    });

    it.each([
      ['sharp', '>0.35.4'],
      ['sharp', '>0.35.4 <0.36.0'],
      ['astro', '>7.4.6 <8.0.0'],
      ['sharp', '^0.35.5 || >0.34.5 <0.34.6'],
      ['vite', '>7.3.7 <8.0.0 || >=8.3.7'],
      ['sharp', `>0.35.4-${'a'.repeat(249)} >=0.35.5`],
      ['sharp', `>0.35.4-${'a'.repeat(249)} 0.35.5`],
      ['sharp', `^0.35.5 <0.37.0-${'a'.repeat(249)}`],
      ['sharp', `>0.35.4-${'z'.repeat(249)} <0.35.4 || ^0.35.5`],
      ['sharp', `>0.35.5-${'z'.repeat(249)} <=0.35.5`],
      ['sharp', `>0.35.5-${'a'.repeat(248)} <0.35.5-${'a'.repeat(248)}- || ^0.35.5`],
      ['sharp', `>0.35.5-aa.${'z'.repeat(246)} <0.35.5-aa- || ^0.35.5`],
      ['sharp', `>0.35.5-${'9'.repeat(249)} <0.35.5-- || ^0.35.5`],
    ])('accepts %s at %s when every matching version is patched', (name, range) => {
      const declarations = [{ location: `package.json dependencies.${name}`, name, range }];

      expect(securityFloorViolations({ declarations, workspace })).toEqual([]);
    });

    it.each([
      ['astro', '^7.4.6', '>=7.4.7'],
      ['sharp', '^0.34.5', '>=0.35.5'],
      ['sharp', 'npm:^0.34.5', '>=0.35.5'],
      ['astro', '>7.4.6 <7.4.7-beta.1', '>=7.4.7'],
      ['vite', '>=7.3.7 <8.0.0', '^7.3.8 || ~8.1.7 || ~8.2.5 || >=8.3.7'],
      ['vite', '>=7.3.8 <8.1.8', '^7.3.8 || ~8.1.7 || ~8.2.5 || >=8.3.7'],
      ['sharp', `>0.35.5-${'1'.repeat(249)} <0.35.5--`, '>=0.35.5'],
      ['sharp', `>0.35.5-9007199254740993.${'a'.repeat(232)} <0.35.5`, '>=0.35.5'],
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
  astro: ^7.4.8
  vite: ^7.3.7
catalogs:
  tools:
    astro: ^7.4.6
    astro-alias: npm:astro@^7.4.6
    sharp: npm:^0.34.5
    vite: ^7.3.8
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
      ['vite', 'catalog:', '^7.3.8 || ~8.1.7 || ~8.2.5 || >=8.3.7'],
      ['astro', 'catalog:tools', '>=7.4.7'],
      ['astro-alias', 'catalog:tools', '>=7.4.7'],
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
