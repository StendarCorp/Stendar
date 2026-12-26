import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ReadSnapshot,
  Unchanged,
  type SnapshotReader,
  type TransactionContext,
} from '../src/resources/index.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compileFailDirectory = resolve(packageRoot, 'tests/fixtures/read-snapshot-compile-fail');
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorIn = (fixture: string, diagnostic = ''): string => {
  const lines = compilerOutput.split('\n');
  const start = lines.findIndex(
    (line) =>
      line.startsWith(`tests/fixtures/read-snapshot-compile-fail/${fixture}(`) &&
      line.includes(diagnostic),
  );
  if (start === -1) return '';
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(' '));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
};

describe('a write that depends on an earlier read', () => {
  beforeAll(() => {
    const directory = mkdtempSync(resolve(tmpdir(), 'stendar-compile-fail-'));
    try {
      const output = resolve(directory, 'diagnostics');
      const descriptor = openSync(output, 'w');
      try {
        const result = spawnSync(
          process.execPath,
          [
            resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
            '-p',
            resolve(compileFailDirectory, 'tsconfig.json'),
            '--pretty',
            'false',
          ],
          { cwd: packageRoot, stdio: ['ignore', descriptor, descriptor], timeout: 30_000 },
        );
        if (result.error !== undefined) throw result.error;
        compilerStatus = result.status;
      } finally {
        closeSync(descriptor);
      }
      compilerOutput = readFileSync(output, 'utf8');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 35_000);

  it('refuses to compile a token replace with no proof that its own transaction checked the channel bot again', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('replace-without-recheck.ts')).toContain(
      "Property 'checkedBot' is missing",
    );
  });

  it('refuses to compile a recheck proof built as an object literal', () => {
    expect(compilerErrorIn('replace-with-forged-recheck.ts')).toContain(
      "Property '#private' is missing",
    );
  });

  it('refuses to compile a recheck proof built with its constructor', () => {
    expect(compilerErrorIn('minted-proof.ts')).toContain(
      "Constructor of class 'Unchanged<Subject>' is private",
    );
  });

  it('refuses to compile an unreadable record that no failed read made', () => {
    expect(compilerErrorIn('minted-unreadable.ts')).toContain(
      "Property '[madeByAttemptRead]' is missing",
    );
  });

  it('refuses to compile a recheck proof for another subject', () => {
    expect(compilerErrorIn('replace-with-other-subject.ts')).toContain(
      'Type \'"connection_open_actions"\' is not assignable to type \'"messaging_channel_bot"\'',
    );
  });

  it('refuses to compile a checkpoint write after a separate trusted-time observation', () => {
    expect(
      compilerErrorIn('write-clock-after-observation.ts', "Property 'writeCheckpoint'"),
    ).toContain("Property 'writeCheckpoint' does not exist on type 'TrustedClockResource'");
  });

  it('refuses to compile a standalone trusted-time read with only a separate checkpoint read', () => {
    expect(compilerErrorIn('write-clock-after-observation.ts', 'Argument of type')).toContain(
      "Property 'withCheckpoint' is missing",
    );
  });

  it('keeps the raw trusted clock checkpoint writer private', () => {
    expect(
      compilerErrorIn('write-clock-after-observation.ts', "'writeTrustedClockCheckpoint'"),
    ).toContain("has no exported member named 'writeTrustedClockCheckpoint'");
  });

  it('keeps the split checkpoint persistence factory out of the public assembly', () => {
    expect(
      compilerErrorIn(
        'write-clock-after-observation.ts',
        "'makeTrustedClockCheckpointPersistence'",
      ),
    ).toContain("has no exported member 'makeTrustedClockCheckpointPersistence'");
  });
});

describe('Unchanged.confirm', () => {
  const contexts = [Object.freeze({}), Object.freeze({})] as unknown as readonly [
    TransactionContext,
    TransactionContext,
  ];
  const counter = (value: { current: number }): SnapshotReader<'counter', number> => ({
    subject: 'counter',
    read: () => value.current,
    holds: (taken, current) => taken === current,
  });

  it('returns a proof only when the subject still holds in the later transaction', () => {
    const value = { current: 1 };
    const snapshot = ReadSnapshot.take(contexts[0], counter(value));
    expect(Unchanged.confirm(contexts[1], snapshot).kind).toBe('unchanged');
    value.current = 2;
    expect(Unchanged.confirm(contexts[1], snapshot)).toStrictEqual({ kind: 'changed', current: 2 });
  });

  it('refuses a proof in any transaction other than the one that checked it', () => {
    const snapshot = ReadSnapshot.take(contexts[0], counter({ current: 1 }));
    const confirmed = Unchanged.confirm(contexts[1], snapshot);
    if (confirmed.kind !== 'unchanged') throw new Error('expected the proof');
    expect(() => confirmed.proof.requireIn(contexts[1])).not.toThrow();
    expect(() => confirmed.proof.requireIn(contexts[0])).toThrow(
      'the counter check ran in another transaction than its write',
    );
  });
});
