import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { firstValueOf } from '../../../../control/tests/support/stored-columns.js';

const localRuntimeRoot = path.resolve(import.meta.dirname, '../..');
const cipherPackage = 'better-sqlite3-multiple-ciphers';
const tempDirectories: string[] = [];

const installedPackageDirectory = (name: string): string =>
  fs.realpathSync(path.join(localRuntimeRoot, 'node_modules', name));

const runNode = (args: readonly string[]) =>
  spawnSync(process.execPath, args, {
    cwd: localRuntimeRoot,
    encoding: 'utf8',
    timeout: 60_000,
  });

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('cipher-capable SQLite binding', () => {
  it('opens product.sqlite through the product database adapter on the SQLite3MultipleCiphers build', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-cipher-binding-'));
    tempDirectories.push(directory);
    const databasePath = path.join(directory, 'product.sqlite');

    const cipherVersionFunctions = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
          () =>
            Effect.flatMap(
              openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
              (resource) =>
                resource.kind === 'healthy'
                  ? resource.read((context) =>
                      Effect.sync(() =>
                        firstValueOf(
                          resource
                            .readTransaction(context)
                            .queryRows(
                              "SELECT COUNT(*) FROM pragma_function_list WHERE name = 'sqlite3mc_version'",
                            ),
                        ),
                      ),
                    )
                  : Effect.fail(new Error('expected a healthy product database')),
            ),
        ),
      ),
    );

    expect(cipherVersionFunctions).toBe(1);
  });

  it('reports the cipher binding with its default cipher, SQLite3MultipleCiphers version, and SQLite version from the native-binding load check', () => {
    const loadCheck = runNode(['tests/redesign/assert-native-bindings-load.ts']);

    expect(loadCheck.stdout.split('\n'), loadCheck.stderr).toContain(
      `Loaded native module: ${cipherPackage} (cipher chacha20, SQLite3 Multiple Ciphers 2.4.0, SQLite 3.53.4)`,
    );
  });

  it('installs the cipher binding without its prebuilt binaries', () => {
    const prebuildsDirectory = path.join(installedPackageDirectory(cipherPackage), 'prebuilds');
    const prebuiltBinaries = fs.existsSync(prebuildsDirectory)
      ? fs
          .readdirSync(prebuildsDirectory, { recursive: true, encoding: 'utf8' })
          .filter((file) => file.endsWith('.node'))
      : [];

    expect(prebuiltBinaries).toEqual([]);
  });

  it('loads the cipher binding compiled from the locked source package', () => {
    const probe = runNode([
      '--input-type=module',
      '--eval',
      [
        "import { createRequire } from 'node:module';",
        'const require = createRequire(`${process.cwd()}/package.json`);',
        `const Database = require('${cipherPackage}');`,
        "new Database(':memory:').close();",
        "process.stdout.write(JSON.stringify(Object.keys(require.cache).filter((file) => file.endsWith('.node'))));",
      ].join('\n'),
    ]);

    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual([
      path.join(
        installedPackageDirectory(cipherPackage),
        'build',
        'Release',
        'better_sqlite3.node',
      ),
    ]);
  });
});
