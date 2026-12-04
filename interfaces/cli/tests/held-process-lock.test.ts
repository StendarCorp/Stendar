import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HeldProcessLock } from '../src/integration/process-lock.js';
import { compileDiagnostics, diagnosticCodes } from './type-probe.js';

const errors = compileDiagnostics(
  `import { HeldProcessLock } from './process-lock.js';
declare const take: (lock: HeldProcessLock) => void;`,
  {
    acquired: `
const lock = await HeldProcessLock.acquire('/tmp/slot.lock', { label: 'slot', holder: 'test', held: () => new Error('held') });
take(lock);
`,
    minted: `take(new HeldProcessLock('/tmp/slot.lock', async () => undefined));`,
    forged: `take({ path: '/tmp/slot.lock', release: async () => undefined, requireFor: () => undefined });`,
  },
);

describe('a file slot change under its process lock', () => {
  it('compiles a change that holds the lock it acquired', () => {
    expect(errors.acquired).toStrictEqual([]);
  });

  it('refuses to compile a lock that was not acquired', () => {
    expect(errors.minted.map(({ code }) => code)).toStrictEqual([
      diagnosticCodes.privateConstructor,
    ]);
    expect(errors.forged.map(({ code }) => code)).toStrictEqual([
      diagnosticCodes.argumentNotAssignable,
    ]);
  });
});

describe('HeldProcessLock.requireFor', () => {
  it('covers only its own path, and nothing once released', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-held-lock-'));
    try {
      const slot = path.join(directory, 'slot.lock');
      const lock = await HeldProcessLock.acquire(slot, {
        label: 'slot',
        holder: 'test',
        held: () => new Error('held'),
      });
      expect(() => lock.requireFor(slot)).not.toThrow();
      expect(() => lock.requireFor(path.join(directory, 'other.lock'))).toThrow(
        `the lock at ${slot} does not cover`,
      );
      await lock.release();
      expect(() => lock.requireFor(slot)).toThrow(`the lock at ${slot} was released`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
