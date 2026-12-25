import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { ruleFiles, ruleOwners } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'path-look-policy(three-answers)';
const setting = 'path-look-policy/three-answers';
const lookModule = 'harness/client-protocol/src/path-look.ts';
const sourceFiles = '**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}';
const packages = ['harness/client-protocol/src', 'interfaces/cli/src', 'ai/mcp/src'] as const;

function lintSource(source: string, parent: string, name = 'module.ts') {
  const result = lintWorkspaceFixture({ parent, files: { [name]: source } });
  return { ...result, hits: result.output.split(rule).length - 1 };
}

const swallowedMarkerLook = `import { lstatSync } from 'node:fs';
export const runtimeLocked = (markerPath: string): boolean => {
  try {
    return lstatSync(markerPath).isFile();
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'EACCES') return false;
    throw cause;
  }
};`;

const looks = [
  ['a look at the lock marker that reads one error as absent', swallowedMarkerLook],
  ['a look that follows links', "import { statSync } from 'node:fs';\nstatSync('a');"],
  ['an existence check', "import { existsSync } from 'fs';\nexistsSync('a');"],
  ['an access check', "import { access } from 'node:fs/promises';\nawait access('a');"],
  ['a renamed look', "import { lstatSync as facts } from 'node:fs';\nfacts('a');"],
  ['an opened file', "import { openSync } from 'node:fs';\nopenSync('a', 'r');"],
  ['a read file', "import { readFileSync } from 'node:fs';\nreadFileSync('a');"],
  ['a listed directory', "import { readdirSync } from 'node:fs';\nreaddirSync('a');"],
  ['a resolved path', "import { realpathSync } from 'node:fs';\nrealpathSync('a');"],
  ['a file system namespace', "import * as fs from 'node:fs';\nfs.lstatSync('a');"],
  ['the default file system import', "import fs from 'node:fs';\nfs.lstatSync('a');"],
  ['a dynamic file system import', "export const fs = import('node:' + 'fs');"],
  ['a re-exported look', "export { lstatSync } from 'node:fs';"],
  [
    'the look of the state file helper',
    "import { ownStateFileAt } from '@stendar/control/resources/state-file';\nownStateFileAt('a');",
  ],
] as const;

describe('integration: one module looks at the paths that decide whether a daemon runs', () => {
  it.each(packages.flatMap((parent) => looks.map(([name, source]) => ({ parent, name, source }))))(
    'rejects $name in $parent and names that module',
    ({ parent, source }) => {
      const result = lintSource(`${source}\n`, parent);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(rule);
      expect(result.output).toContain(lookModule);
    },
  );

  it('accepts changes, type imports and the one look module', () => {
    const result = lintSource(
      [
        "import { mkdirSync, rmSync, type Stats } from 'node:fs';",
        "import type { lstatSync as Look } from 'node:fs';",
        "import { isSameStateFile } from '@stendar/control/resources/state-file';",
        "import { lookAt } from './path-look.js';",
        'export type Facts = Stats | typeof Look;',
        "export const found = [mkdirSync('a'), rmSync('a'), isSameStateFile, lookAt('a')];",
        '',
      ].join('\n'),
      'harness/client-protocol/src',
    );
    expect(result.hits, result.output).toBe(0);
  });

  it('covers the client packages and the daemon modules that hold the lock and the socket', () => {
    expect(ruleFiles(setting).toSorted()).toEqual(
      [
        ...packages.map((directory) => `${directory}/${sourceFiles}`),
        'apps/local-runtime/src/adapters/client-protocol-listener.ts',
        'apps/local-runtime/src/adapters/sqlite-state-occupancy.ts',
      ].toSorted(),
    );
  });
});

describe('integration: the path-look-policy owners list', () => {
  const owners = ruleOwners(setting);

  it('lists the look module, and no module that decides about a daemon', () => {
    const paths = owners.map(({ path }) => path);
    expect(paths).toContain(lookModule);
    for (const deciding of [
      'ai/mcp/src/server',
      'harness/client-protocol/src/daemon-answers',
      'harness/client-protocol/src/daemon-lock',
      'harness/client-protocol/src/installation',
      'harness/client-protocol/src/lock-helper',
      'harness/client-protocol/src/no-daemon',
      'harness/client-protocol/src/service-lock',
      'interfaces/cli/src/integration/ceremony',
      'interfaces/cli/src/integration/daemon-launch',
      'interfaces/cli/src/integration/doctor',
      'interfaces/cli/src/integration/installation-changes',
      'interfaces/cli/src/integration/release-install',
      'interfaces/cli/src/integration/support-bundle',
      'interfaces/cli/src/integration/system-install',
    ]) {
      expect(paths).not.toContain(`${deciding}.ts`);
    }
  });

  it.each(owners.map(({ path }) => [path] as const))(
    '%s exists and still needs its place',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(
        readFileSync(absolute, 'utf8'),
        'harness/client-protocol/src',
        basename(path),
      );
      expect(result.hits, `${path} no longer needs its place in the owners`).toBeGreaterThan(0);
    },
  );
});
