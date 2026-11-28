#!/usr/bin/env node

import type Database from 'better-sqlite3-multiple-ciphers';
import { Schema } from 'effect';

interface NativeBindingCheck<Loaded> {
  readonly name: string;
  readonly load: () => Promise<unknown>;
  readonly validate: (loaded: unknown) => loaded is Loaded;
  readonly reportSuffix: (loaded: Loaded) => string;
}

interface Keytar {
  readonly getPassword: unknown;
  readonly setPassword: unknown;
  readonly deletePassword: unknown;
}

const versions = Schema.Struct({ cipherVersion: Schema.Unknown, sqliteVersion: Schema.Unknown });

const failures: string[] = [];

const defaultExport = (loaded: unknown): unknown =>
  typeof loaded === 'object' && loaded !== null && 'default' in loaded ? loaded.default : undefined;

const nativeBindingCheck =
  <Loaded>(check: NativeBindingCheck<Loaded>) =>
  async (): Promise<void> => {
    try {
      const loaded = defaultExport(await check.load());
      if (!check.validate(loaded)) {
        failures.push(`${check.name}: module shape did not match expected native binding API`);
        return;
      }
      console.info(`Loaded native module: ${check.name}${check.reportSuffix(loaded)}`);
    } catch (error) {
      failures.push(`${check.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

const checks = [
  nativeBindingCheck({
    name: 'keytar',
    load: () => import('keytar'),
    validate: (loaded): loaded is Keytar =>
      loaded !== null &&
      typeof loaded === 'object' &&
      'getPassword' in loaded &&
      typeof loaded.getPassword === 'function' &&
      'setPassword' in loaded &&
      typeof loaded.setPassword === 'function' &&
      'deletePassword' in loaded &&
      typeof loaded.deletePassword === 'function',
    reportSuffix: () => '',
  }),
  nativeBindingCheck({
    name: 'better-sqlite3-multiple-ciphers',
    load: () => import('better-sqlite3-multiple-ciphers'),
    validate: (loaded): loaded is typeof Database => typeof loaded === 'function',
    reportSuffix: (DatabaseConstructor) => {
      const database = new DatabaseConstructor(':memory:');
      try {
        const cipher = String(database.pragma('cipher', { simple: true }));
        const { cipherVersion, sqliteVersion } = Schema.decodeUnknownSync(versions)(
          database
            .prepare(
              'SELECT sqlite3mc_version() AS cipherVersion, sqlite_version() AS sqliteVersion',
            )
            .get(),
        );
        return ` (cipher ${cipher}, ${String(cipherVersion)}, SQLite ${String(sqliteVersion)})`;
      } finally {
        database.close();
      }
    },
  }),
];

for (const check of checks) {
  await check();
}

if (failures.length > 0) {
  console.error('Native binding load assertion failed');
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exitCode = 1;
}
