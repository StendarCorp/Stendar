import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FrozenMigrationUnit } from './released-migration-sequence.js';

export const FROZEN_LEDGER_PATH =
  'apps/local-runtime/tests/fixtures/redesign/released-migration-sequence.ts';

export const PROTECTED_MAIN_REF = 'refs/remotes/origin/main';

export interface TrustedLedger {
  readonly base: string;
  readonly units: readonly FrozenMigrationUnit[];
}

const git = (repository: string, args: readonly string[]): string =>
  execFileSync('git', ['-C', repository, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const isFrozenMigrationUnit = (value: unknown): value is FrozenMigrationUnit =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'unitId') === 'string' &&
  typeof Reflect.get(value, 'factId') === 'string' &&
  typeof Reflect.get(value, 'definitionChecksum') === 'string' &&
  /^[0-9a-f]{64}$/u.test(String(Reflect.get(value, 'definitionChecksum')));

export const readTrustedLedger = async (input: {
  readonly repository: string;
  readonly mainRef: string;
}): Promise<TrustedLedger> => {
  const base = git(input.repository, ['merge-base', 'HEAD', input.mainRef]).trim();
  if (!/^[0-9a-f]{40}$/u.test(base)) {
    throw new Error(`git merge-base returned ${JSON.stringify(base)}, not a commit`);
  }
  const source = git(input.repository, ['show', `${base}:${FROZEN_LEDGER_PATH}`]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-trusted-ledger-'));
  try {
    const modulePath = path.join(directory, 'released-migration-sequence.ts');
    fs.writeFileSync(modulePath, source);
    const loaded: unknown = Reflect.get(
      await import(pathToFileURL(modulePath).href),
      'FROZEN_MIGRATION_UNITS',
    );
    if (!Array.isArray(loaded) || !loaded.every(isFrozenMigrationUnit)) {
      throw new Error(`FROZEN_MIGRATION_UNITS at ${base} is not a list of frozen migration units`);
    }
    return { base, units: loaded };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const RESTORE_ROUTE =
  'Restore the released row and its definition, and append a new migration unit at the end of PRODUCTION_PERSISTENCE_DEFINITIONS instead.';

export const trustedLedgerDrift = (input: {
  readonly trusted: TrustedLedger;
  readonly candidate: readonly FrozenMigrationUnit[];
}): readonly string[] =>
  input.trusted.units.flatMap((trusted, index) => {
    const candidate = input.candidate[index];
    if (candidate === undefined) {
      return [
        `Released ledger row ${trusted.unitId} (${trusted.factId}) on protected main at ${input.trusted.base} was removed from FROZEN_MIGRATION_UNITS. ${RESTORE_ROUTE}`,
      ];
    }
    return candidate.unitId === trusted.unitId &&
      candidate.factId === trusted.factId &&
      candidate.definitionChecksum === trusted.definitionChecksum
      ? []
      : [
          `Released ledger row ${trusted.unitId} (${trusted.factId}) differs from FROZEN_MIGRATION_UNITS on protected main at ${input.trusted.base}. ${RESTORE_ROUTE}`,
        ];
  });
