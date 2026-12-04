import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  damagedLockRepair,
  HeldProcessLock,
  unreleasedLockAdvice,
  unusableLockMessage,
} from '../src/integration/process-lock.js';
import { matching } from '../../../tests/matchers.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { heldLock } from './start-lock.js';
import { compileDiagnostics } from './type-probe.js';

const errors = compileDiagnostics(
  `import { HeldProcessLock } from './process-lock.js';
declare const take: (lock: HeldProcessLock) => void;
declare const slot: string;`,
  {
    attempted: `const attempt = await HeldProcessLock.attempt({ path: slot });
if (attempt.kind === 'held') take(attempt.lock);`,
    unexamined: `const attempt = await HeldProcessLock.attempt({ path: slot });
take(attempt.lock);`,
    minted: `take(new HeldProcessLock(slot, async () => undefined));`,
    forged: `take({ path: slot, release: async () => ({ kind: 'released' }), requireFor: () => undefined });`,
  },
);

const rawTakers = compileDiagnostics(`declare const slot: string;`, {
  acquired: `import { acquireProcessLock } from './process-lock.js';
void acquireProcessLock(slot);`,
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const slotDirectory = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-held-lock-'));
  roots.push(root);
  return root;
};

const attemptSlot = async (
  slot: string,
  dependencies?: Parameters<typeof HeldProcessLock.attempt>[0]['dependencies'],
) =>
  HeldProcessLock.attempt({
    path: slot,
    ...(dependencies === undefined ? {} : { dependencies }),
  });

describe('taking a process lock', () => {
  it('compiles a change that holds the lock its attempt reported as held', () => {
    expect(errors.attempted).toStrictEqual([]);
  });

  it('refuses to compile a lock read from an attempt that was not examined', () => {
    expect(codesOf(errors.unexamined)).toStrictEqual([diagnosticCodes.missingProperty]);
  });

  it('refuses to compile a lock that no attempt returned', () => {
    expect(codesOf(errors.minted)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(errors.forged)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('offers no way to take a lock that skips the four reported outcomes', () => {
    expect(codesOf(rawTakers.acquired)).toStrictEqual([diagnosticCodes.unexportedLocal]);
  });

  it('reports whether an entry is at the lock path when it cannot take the lock', async () => {
    const directory = slotDirectory();
    const damaged = path.join(directory, 'damaged.lock');
    mkdirSync(damaged);

    expect(await attemptSlot(damaged)).toEqual({
      kind: 'unreadable',
      detail: matching.stringContaining('is a directory, not a regular file'),
      entry: 'present',
    });
    expect(await attemptSlot(path.join(directory, 'gone', 'slot.lock'))).toEqual({
      kind: 'unavailable',
      detail: 'ENOENT',
      entry: 'absent',
    });
  });

  it('names the reclaim holder file, not only the lock, when that holder file is damaged', async () => {
    const directory = slotDirectory();
    const slot = path.join(directory, 'slot.lock');
    const holder = path.join(`${slot}.reclaim`, 'holder.json');
    writeFileSync(slot, `${JSON.stringify({ pid: 1 })}\n`);
    mkdirSync(`${slot}.reclaim`);
    writeFileSync(holder, 'not a lock\n');

    expect(await attemptSlot(slot, { isProcessAlive: () => false })).toEqual({
      kind: 'unreadable',
      detail: `is not valid JSON at ${holder}`,
      entry: 'present',
    });
  });

  it('names the reclaim directory, not only the lock, when that path is a regular file', async () => {
    const directory = slotDirectory();
    const slot = path.join(directory, 'slot.lock');
    writeFileSync(slot, `${JSON.stringify({ pid: 1 })}\n`);
    writeFileSync(`${slot}.reclaim`, 'in the way\n');

    expect(await attemptSlot(slot, { isProcessAlive: () => false })).toEqual({
      kind: 'unavailable',
      detail: `ENOTDIR at ${slot}.reclaim`,
      entry: 'present',
    });
  });

  it('gives up after its bounded attempts and names the reclaim directory it may have left behind, so the advice covers both paths', async () => {
    const directory = slotDirectory();
    const slot = path.join(directory, 'slot.lock');
    const reclaim = `${slot}.reclaim`;
    writeFileSync(slot, `${JSON.stringify({ pid: 1 })}\n`);
    mkdirSync(reclaim);
    writeFileSync(path.join(reclaim, 'holder.json'), `${JSON.stringify({ pid: 4242 })}\n`);

    const attempt = await attemptSlot(slot, { isProcessAlive: (pid) => pid === 4242 });

    expect(attempt).toEqual({
      kind: 'unreadable',
      detail: `changed under 200 attempts to take it, and ${reclaim} may be left behind too`,
      entry: 'present',
    });
    expect(
      attempt.kind === 'unreadable'
        ? unusableLockMessage({
            label: 'test lock',
            lock: slot,
            detail: attempt.detail,
            entry: attempt.entry,
            holder: 'test holder',
            again: 'stendar install',
          })
        : '',
    ).toBe(
      `Stendar could not take the test lock ${slot} (changed under 200 attempts to take it, and ${reclaim} may be left behind too), so Stendar did nothing. To fix it, remove that path, and ${reclaim} if it is there, once no test holder runs, then run stendar install again.`,
    );
  }, 30_000);
});

describe('giving a held process lock back', () => {
  it('reports the release, so a command that finished its work can warn instead of failing', async () => {
    const slot = path.join(slotDirectory(), 'slot.lock');
    const lock = await heldLock(slot);

    expect(await lock.release()).toEqual({ kind: 'released' });
  });

  it('reports what stopped it, without rejecting, when another entry took the lock path', async () => {
    const slot = path.join(slotDirectory(), 'slot.lock');
    const lock = await heldLock(slot);
    rmSync(slot);
    mkdirSync(slot);

    expect(await lock.release()).toEqual({
      kind: 'failed',
      detail: 'is a directory, not a regular file',
    });
  });
});

describe('the advice for a lock Stendar could not take', () => {
  it('says to remove the path only when an entry is there, and otherwise names the directory to fix', () => {
    const lock = '/home/ada/.stendar-install.lock';
    const repair = (entry: 'absent' | 'present' | 'unknown'): string =>
      damagedLockRepair({ lock, entry, holder: 'stendar install or uninstall' });

    expect(repair('present')).toBe(
      `remove that path, and ${lock}.reclaim if it is there, once no stendar install or uninstall runs`,
    );
    expect(repair('absent')).toBe(
      'nothing is at that path, so make /home/ada writable for this account',
    );
    expect(repair('unknown')).toBe(
      'make /home/ada readable and writable for this account, because Stendar could not read that path either',
    );
  });

  it('names the lock, what stopped it, the repair and the command to run again', () => {
    expect(
      unusableLockMessage({
        label: 'install lock',
        lock: '/home/ada/.stendar-install.lock',
        detail: 'EROFS',
        entry: 'absent',
        holder: 'stendar install or uninstall',
        again: 'stendar install',
      }),
    ).toBe(
      'Stendar could not take the install lock /home/ada/.stendar-install.lock (EROFS), so Stendar did nothing. To fix it, nothing is at that path, so make /home/ada writable for this account, then run stendar install again.',
    );
  });

  it('names the commands a lock left behind refuses and who must stop first', () => {
    expect(
      unreleasedLockAdvice({ refuses: 'A stendar install refuses', holder: 'stendar install' }),
    ).toBe(
      'A stendar install refuses while that path is there. Remove it once no stendar install runs.',
    );
  });
});

describe('HeldProcessLock.requireFor', () => {
  it('covers only its own path, and nothing once released', async () => {
    const directory = slotDirectory();
    const slot = path.join(directory, 'slot.lock');
    const lock = await heldLock(slot);

    expect(() => lock.requireFor(slot)).not.toThrow();
    expect(() => lock.requireFor(path.join(directory, 'other.lock'))).toThrow(
      `the lock at ${slot} does not cover`,
    );
    expect(await lock.release()).toEqual({ kind: 'released' });
    expect(() => lock.requireFor(slot)).toThrow(`the lock at ${slot} was released`);
  });
});
