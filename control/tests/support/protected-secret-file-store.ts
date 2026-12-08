import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { z } from 'zod';
import type { ProtectedSecretValueStore } from '@stendar/control/resources/protected-secret-custody';

const StoredValues = z.record(z.string(), z.string());

const readValues = (filePath: string): Readonly<Record<string, string>> =>
  existsSync(filePath) ? StoredValues.parse(JSON.parse(readFileSync(filePath, 'utf8'))) : {};

const writeValues = (filePath: string, values: Readonly<Record<string, string>>): void => {
  writeFileSync(filePath, JSON.stringify(values), { mode: 0o600 });
};

export const protectedSecretFileStore = (filePath: string): ProtectedSecretValueStore => ({
  get: (secretRef) => Effect.sync(() => readValues(filePath)[secretRef] ?? null),
  set: (secretRef, value) =>
    Effect.sync(() => {
      writeValues(filePath, { ...readValues(filePath), [secretRef]: value });
    }),
  remove: (secretRef) =>
    Effect.sync(() => {
      const values = readValues(filePath);
      const kept = Object.entries(values).filter(([reference]) => reference !== secretRef);
      if (kept.length === Object.keys(values).length) return false;
      writeValues(filePath, Object.fromEntries(kept));
      return true;
    }),
});
