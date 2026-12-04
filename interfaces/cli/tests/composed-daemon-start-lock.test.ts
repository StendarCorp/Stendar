import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { attemptComposedDaemonStartLock } from '../src/integration/child-env.js';
import type { ProcessLockAttempt } from '../src/integration/process-lock.js';
import { heldStartLock } from './start-lock.js';

const jsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const printedField = (text: string, ...path: readonly string[]): unknown =>
  path.reduce<unknown>((value, key) => jsonRecord(value)[key], JSON.parse(text));

const roots: string[] = [];

const createDeferred = (): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} => {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => {
      resolvePromise?.();
    },
  };
};

const releaseHeld = async (attempts: readonly ProcessLockAttempt[]): Promise<void> => {
  await Promise.all(
    attempts.flatMap((attempt) => (attempt.kind === 'held' ? [attempt.lock.release()] : [])),
  );
};

const lockRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
  roots.push(root);
  await mkdir(root, { recursive: true });
  return root;
};

const startLockPath = (root: string): string => join(root, 'composed-daemon-start.lock');

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('composed daemon start lock', () => {
  it('lets only one starter reclaim a stale lock and reports the other as busy', async () => {
    const root = await lockRoot();
    const lockPath = startLockPath(root);
    await writeFile(lockPath, `${JSON.stringify({ pid: 1234 })}\n`);

    const firstReclaimReady = createDeferred();
    const releaseFirstReclaim = createDeferred();
    const isProcessAlive = (pid: number): boolean => pid === 2222 || pid === 3333;

    const firstAttempt = attemptComposedDaemonStartLock(root, {
      pid: 2222,
      isProcessAlive,
      onBeforeStaleLockUnlink: async () => {
        firstReclaimReady.resolve();
        await releaseFirstReclaim.promise;
      },
    });
    await firstReclaimReady.promise;

    const secondAttempt = attemptComposedDaemonStartLock(root, {
      pid: 3333,
      isProcessAlive,
    });

    releaseFirstReclaim.resolve();
    const attempts = await Promise.all([firstAttempt, secondAttempt]);
    const kinds = attempts.map(({ kind }) => kind);

    expect(kinds.filter((kind) => kind === 'held')).toHaveLength(1);
    expect(kinds.filter((kind) => kind === 'busy')).toHaveLength(1);
    expect([2222, 3333]).toContain(printedField(await readFile(lockPath, 'utf8'), 'pid'));

    await releaseHeld(attempts);
  });

  it('reports busy and leaves the lock alone when another live starter holds it', async () => {
    const root = await lockRoot();
    const lockPath = startLockPath(root);
    await writeFile(lockPath, `${JSON.stringify({ pid: 1234 })}\n`);

    const attempt = await attemptComposedDaemonStartLock(root, {
      pid: 5678,
      isProcessAlive: () => true,
    });

    expect(attempt).toStrictEqual({ kind: 'busy' });
    expect(printedField(await readFile(lockPath, 'utf8'), 'pid')).toBe(1234);
  });

  it('creates a missing state directory readable only by its owner under a permissive umask', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
    roots.push(root);
    const stateDirectory = join(root, 'state');
    const previousUmask = process.umask(0o022);
    const lock = await heldStartLock(stateDirectory).finally(() => {
      process.umask(previousUmask);
    });
    await lock.release();

    expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
  });

  it('reports a start lock that is not valid JSON as unreadable without unlinking it', async () => {
    const root = await lockRoot();
    const lockPath = startLockPath(root);
    await writeFile(lockPath, 'not-json');

    const attempt = await attemptComposedDaemonStartLock(root, {
      pid: 5678,
      isProcessAlive: () => false,
    });

    expect(attempt.kind).toBe('unreadable');
    expect(attempt.kind === 'unreadable' ? attempt.detail : '').toContain('is not valid JSON');
    expect(await readFile(lockPath, 'utf8')).toBe('not-json');
  });

  it('reports a start lock whose state directory cannot be created as unavailable', async () => {
    const root = await lockRoot();
    const blocked = join(root, 'blocked');
    await writeFile(blocked, 'not-a-directory');

    const attempt = await attemptComposedDaemonStartLock(join(blocked, 'state'));

    expect(attempt.kind).toBe('unavailable');
    expect(attempt.kind === 'unavailable' ? attempt.detail : '').toBe('ENOTDIR');
  });
});
