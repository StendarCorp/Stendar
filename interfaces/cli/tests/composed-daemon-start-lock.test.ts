import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireComposedDaemonStartLock } from '../src/integration/child-env.js';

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

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('composed daemon start lock', () => {
  it('lets only one starter reclaim a stale lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
    roots.push(root);
    await mkdir(root, { recursive: true });
    const lockPath = join(root, 'composed-daemon-start.lock');
    await writeFile(lockPath, `${JSON.stringify({ pid: 1234 })}\n`);

    const firstReclaimReady = createDeferred();
    const releaseFirstReclaim = createDeferred();
    const isProcessAlive = (pid: number): boolean => pid === 2222 || pid === 3333;

    const firstAcquire = acquireComposedDaemonStartLock(root, {
      pid: 2222,
      isProcessAlive,
      onBeforeStaleLockUnlink: async () => {
        firstReclaimReady.resolve();
        await releaseFirstReclaim.promise;
      },
    });
    await firstReclaimReady.promise;

    const secondAcquire = acquireComposedDaemonStartLock(root, {
      pid: 3333,
      isProcessAlive,
    });

    releaseFirstReclaim.resolve();
    const results = await Promise.allSettled([firstAcquire, secondAcquire]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<() => Promise<void>> =>
        result.status === 'fulfilled',
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toHaveProperty('message', 'Another daemon start is in progress.');
    expect([2222, 3333]).toContain(printedField(await readFile(lockPath, 'utf8'), 'pid'));

    await fulfilled[0]?.value();
  });

  it('fails closed when another live starter holds the start lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
    roots.push(root);
    await mkdir(root, { recursive: true });
    const lockPath = join(root, 'composed-daemon-start.lock');
    await writeFile(lockPath, `${JSON.stringify({ pid: 1234 })}\n`);

    await expect(
      acquireComposedDaemonStartLock(root, {
        pid: 5678,
        isProcessAlive: () => true,
      }),
    ).rejects.toThrow('Another daemon start is in progress.');
    expect(printedField(await readFile(lockPath, 'utf8'), 'pid')).toBe(1234);
  });

  it('creates a missing state directory readable only by its owner under a permissive umask', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
    roots.push(root);
    const stateDirectory = join(root, 'state');
    const previousUmask = process.umask(0o022);
    const release = await acquireComposedDaemonStartLock(stateDirectory).finally(() => {
      process.umask(previousUmask);
    });
    await release();

    expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
  });

  it('does not unlink a start lock that is not valid JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-composed-start-lock-'));
    roots.push(root);
    await mkdir(root, { recursive: true });
    const lockPath = join(root, 'composed-daemon-start.lock');
    await writeFile(lockPath, 'not-json');

    await expect(
      acquireComposedDaemonStartLock(root, {
        pid: 5678,
        isProcessAlive: () => false,
      }),
    ).rejects.toThrow('is not valid JSON');
    expect(await readFile(lockPath, 'utf8')).toBe('not-json');
  });
});
