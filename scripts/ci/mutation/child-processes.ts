import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema } from 'effect';
import { afterEach, beforeEach } from 'vitest';
import { childPreloadUrl, coverTest, mutantNamespace } from './child-coverage.ts';

const hitsSchema = Schema.Record(Schema.String, Schema.Number);
const inheritedOptions = process.env.NODE_OPTIONS;
let coverageDirectory: string | undefined;

const restoreOptions = (): void => {
  if (inheritedOptions === undefined) {
    delete process.env.NODE_OPTIONS;
  } else {
    process.env.NODE_OPTIONS = inheritedOptions;
  }
};

beforeEach(() => {
  coverageDirectory = mkdtempSync(join(tmpdir(), 'stendar-mutation-children-'));
  const preload = childPreloadUrl({
    coverageDirectory,
    activeMutant: mutantNamespace().activeMutant,
  });
  process.env.NODE_OPTIONS = [inheritedOptions, `--import=${preload}`]
    .filter((option) => option !== undefined)
    .join(' ');
});

afterEach(() => {
  restoreOptions();
  const directory = coverageDirectory;
  coverageDirectory = undefined;
  if (directory === undefined) return;
  const { currentTestId } = mutantNamespace();
  if (currentTestId !== undefined) {
    for (const file of readdirSync(directory)) {
      coverTest(
        currentTestId,
        Schema.decodeUnknownSync(hitsSchema)(
          JSON.parse(readFileSync(join(directory, file), 'utf8')),
        ),
      );
    }
  }
  rmSync(directory, { recursive: true, force: true });
});
