import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDependencyConfiguration } from '../../scripts/security/ioc-rules.ts';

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

function readConfiguration(file: string): Record<string, unknown> {
  const parsed: unknown = parseDependencyConfiguration(
    readFileSync(resolve(process.cwd(), file), 'utf8'),
  );
  return Object.fromEntries(entries(parsed));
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

const workspace = readConfiguration('pnpm-workspace.yaml');
const lockfile = readConfiguration('pnpm-lock.yaml');
const overrides = stringMap(workspace.overrides);
const manifest: unknown = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));

const securityFloors: [string, string][] = [
  ['@modelcontextprotocol/client', '>=2.3.0'],
  ['@modelcontextprotocol/core', '>=2.3.0'],
  ['@modelcontextprotocol/server', '>=2.3.0'],
  ['axios', '>=1.18.1'],
  ['astro', '>=7.4.7'],
  ['cross-spawn', '>=7.1.0'],
  ['devalue', '>=5.9.3'],
  ['dompurify', '>=3.4.11'],
  ['form-data', '>=4.0.6'],
  ['hono', '>=4.12.25'],
  ['lodash', '>=4.18.1'],
  ['minimatch', '>=11.0.8'],
  ['qs', '>=6.15.3'],
  ['terser', '>=5.51.3'],
  ['tinypool', '>=2.1.2'],
  ['@ungap/structured-clone', '>=1.3.2'],
  ['happy-dom', '>=21.0.4'],
  ['js-yaml', '^3.15.2 || >=4.3.2'],
  ['source-map-js', '>=1.2.2'],
  ['undici', '^6.29.1 || ^7.30.1 || >=8.12.2'],
  ['vite', '^7.3.7 || ~8.1.6 || ~8.2.4 || >=8.3.3'],
  ['ws', '^7.5.14 || >=8.23.0'],
];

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

  it('excludes workspace-ignored optional packages and the WASI runtimes from the lockfile', () => {
    const ignoredPackages = workspace.ignoredOptionalDependencies;
    if (
      !Array.isArray(ignoredPackages) ||
      !ignoredPackages.every((name: unknown) => typeof name === 'string')
    ) {
      throw new Error('Expected pnpm-workspace.yaml to list ignored optional package names');
    }
    expect(lockfile.ignoredOptionalDependencies).toEqual(ignoredPackages);

    for (const packageName of [...ignoredPackages, '@napi-rs/wasm-runtime', '@tybys/wasm-util']) {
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

  it.each(securityFloors)(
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
    const { terser: floor } = Object.fromEntries(securityFloors);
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
    ['cross-spawn', '7.0.6', '7.1.0'],
    ['happy-dom', '21.0.3', '21.0.4'],
    ['js-yaml', '3.15.1', '3.15.2'],
    ['js-yaml', '4.3.1', '4.3.2'],
    ['minimatch', '10.2.6', '11.0.8'],
    ['source-map-js', '1.2.1', '1.2.2'],
    ['terser', '5.51.2', '5.51.3'],
    ['undici', '6.29.0', '6.29.1'],
    ['undici', '7.30.0', '7.30.1'],
    ['undici', '8.12.1', '8.12.2'],
    ['vite', '7.3.6', '7.3.7'],
    ['vite', '8.1.5', '8.1.6'],
    ['vite', '8.2.3', '8.2.4'],
    ['vite', '8.3.2', '8.3.3'],
    ['ws', '7.5.13', '7.5.14'],
    ['ws', '8.21.0', '8.23.0'],
  ])(
    'rejects advisory-affected %s %s and accepts the patched %s in its security floor',
    (packageName, affected, patched) => {
      const floor = Object.fromEntries(securityFloors)[packageName];
      if (floor === undefined) throw new Error(`Expected a security floor for ${packageName}`);
      expect(satisfies(affected, floor)).toBe(false);
      expect(satisfies(patched, floor)).toBe(true);
    },
  );

  it('does not restore known unsafe release deprecation markers', () => {
    const text = readFileSync(resolve(process.cwd(), 'pnpm-lock.yaml'), 'utf8');

    expect(text).not.toContain('Potential CWE-502 - Update to 1.3.1 or higher');
    expect(text).not.toContain('Bad release. Please use lodash@4.17.21 instead.');
  });
});
