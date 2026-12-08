import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { deriveWorkspacePackages, isRecord } from '../../scripts/ci/repository-facts.ts';
import { matching } from '../matchers.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dockerfilePath = 'apps/relay/Dockerfile';
const buildStage = readFileSync(join(root, dockerfilePath), 'utf8').split(/^FROM .*$/mu)[1] ?? '';

const operandsOf = (keyword: string): readonly string[] =>
  buildStage
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${keyword} `))
    .map((line) => line.slice(keyword.length + 1).trim());

const copiedPaths = operandsOf('COPY')
  .filter((operands) => !operands.startsWith('--from='))
  .flatMap((operands) => operands.split(/\s+/u).slice(0, -1));

const filteredPackages = operandsOf('RUN')
  .filter((command) => /(?:^|\s)pnpm\s/u.test(command))
  .flatMap((command) =>
    [...command.matchAll(/--filter[\s=]+(\S+)/gu)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    ),
  );

const workspacePackages = deriveWorkspacePackages(root);
const pathOfPackage = new Map(workspacePackages.map(({ name, path }) => [name, path]));

const workspaceDependenciesOf = (packagePath: string): readonly string[] => {
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, packagePath, 'package.json'), 'utf8'),
  );
  const specifiersIn = (field: string): Readonly<Record<string, unknown>> => {
    const value = isRecord(manifest) ? manifest[field] : undefined;
    return isRecord(value) ? value : {};
  };
  return Object.entries({ ...specifiersIn('dependencies'), ...specifiersIn('devDependencies') })
    .filter(([, specifier]) => typeof specifier === 'string' && specifier.startsWith('workspace:'))
    .map(([name]) => name);
};

const requiredPackages = (): readonly { readonly name: string; readonly path: string }[] => {
  const required = new Map<string, string>();
  const pending: { readonly name: string; readonly path: string }[] = [];
  for (const filtered of filteredPackages) {
    const name = filtered.replaceAll('...', '');
    const path = pathOfPackage.get(name);
    if (path === undefined) continue;
    required.set(name, path);
    if (filtered.endsWith('...')) pending.push({ name, path });
  }
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const dependency of workspaceDependenciesOf(next.path)) {
      const path = pathOfPackage.get(dependency);
      if (path === undefined || required.has(dependency)) continue;
      required.set(dependency, path);
      pending.push({ name: dependency, path });
    }
  }
  return [...required]
    .map(([name, path]) => ({ name, path }))
    .sort((first, second) => (first.name < second.name ? -1 : 1));
};

const uncopied = (packagePath: string): boolean =>
  !copiedPaths.some((copied) => copied === packagePath || packagePath.startsWith(`${copied}/`));

describe('the relay container image', () => {
  it('copies every workspace package that the packages its build stage installs and builds depend on, development dependencies included', () => {
    const required = requiredPackages();

    expect(required.map(({ name }) => name)).toEqual(
      matching.arrayContaining(['@stendar/control', '@stendar/phone-page', '@stendar/relay']),
    );
    expect(required.filter(({ path }) => uncopied(path)).map(({ name }) => name)).toEqual([]);
  });

  it('installs the pinned Corepack before the build stage first runs corepack, since Node no longer ships it', () => {
    const commands = operandsOf('RUN');
    const install = commands.findIndex((command) =>
      command.startsWith('node scripts/ci/install-corepack.ts'),
    );
    const firstUse = commands.findIndex((command) => /(?:^|[\s;&|(])corepack\s/u.test(command));

    expect({ installed: install !== -1, beforeFirstUse: install <= firstUse }).toEqual({
      installed: true,
      beforeFirstUse: true,
    });
  });

  it('builds and runs on the Node version that .nvmrc pins, in both stages', () => {
    const nodeVersion = readFileSync(join(root, '.nvmrc'), 'utf8').trim();
    const stageImages = [
      ...readFileSync(join(root, dockerfilePath), 'utf8').matchAll(/^FROM (\S+)/gmu),
    ].map((match) => match[1]?.split('@')[0]);

    expect(stageImages).toEqual([
      `node:${nodeVersion}-bookworm-slim`,
      `node:${nodeVersion}-bookworm-slim`,
    ]);
  });
});
