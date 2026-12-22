import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupCompositionHarness,
  spawnUnlockedDaemon,
  startDaemon,
  temporaryLayout,
} from './composition-harness.js';

afterEach(cleanupCompositionHarness);

const layoutWithTemporaryDirectory = () => {
  const layout = temporaryLayout();
  const temporaryDirectory = path.join(layout.root, 'tmp');
  mkdirSync(temporaryDirectory);
  return {
    ...layout,
    temporaryDirectory,
    productDatabasePath: path.join(layout.stateDirectory, 'product.sqlite'),
    env: { ...layout.env, TMPDIR: temporaryDirectory },
  };
};

type Layout = ReturnType<typeof layoutWithTemporaryDirectory>;

const stopped = async (child: ChildProcess, signal: NodeJS.Signals): Promise<void> => {
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
  });
  child.kill(signal);
  await exited;
};

const startAndStop = async (layout: Layout): Promise<void> => {
  const { child } = await startDaemon(
    layout.env,
    path.join(layout.configDirectory, 'installation-trust.json'),
    { admission: 'deferred' },
  );
  await stopped(child, 'SIGTERM');
};

const databaseCopies = (layout: Layout): readonly string[] =>
  readdirSync(layout.root, { recursive: true, encoding: 'utf8' })
    .map((name) => path.join(layout.root, name))
    .filter(
      (file) =>
        path.basename(file) === path.basename(layout.productDatabasePath) &&
        file !== layout.productDatabasePath,
    );

const killWhileInspecting = async (layout: Layout): Promise<void> => {
  const blockingCompanion = `${layout.productDatabasePath}-journal`;
  expect(spawnSync('mkfifo', ['-m', '600', blockingCompanion]).status).toBe(0);
  const child = spawnUnlockedDaemon(layout.env);
  await vi.waitFor(() => expect(databaseCopies(layout)).not.toEqual([]), { timeout: 30_000 });
  await stopped(child, 'SIGKILL');
  rmSync(blockingCompanion);
};

describe('the database copy a daemon start inspects', () => {
  it('stays in an owner-only directory in the state directory when the start is killed', async () => {
    const layout = layoutWithTemporaryDirectory();
    await startAndStop(layout);

    await killWhileInspecting(layout);

    const copies = databaseCopies(layout);
    expect(copies.map((copy) => path.relative(layout.root, copy).split(path.sep)[0])).toEqual([
      'state',
    ]);
    expect(
      copies.map((copy) => [
        statSync(path.dirname(copy)).mode & 0o777,
        statSync(copy).mode & 0o777,
      ]),
    ).toEqual([[0o700, 0o600]]);
  }, 60_000);

  it('is gone after the next start when the previous start was killed', async () => {
    const layout = layoutWithTemporaryDirectory();
    await startAndStop(layout);
    await killWhileInspecting(layout);

    await startAndStop(layout);

    expect(databaseCopies(layout)).toEqual([]);
  }, 60_000);

  it('is removed from the system temporary directory when an earlier version left it there', async () => {
    const layout = layoutWithTemporaryDirectory();
    const leftover = path.join(layout.temporaryDirectory, 'stendar-lineage-inspect-a1B2c3');
    const unrelated = path.join(layout.temporaryDirectory, 'stendar-lineage-inspect-notes');
    const linked = path.join(layout.temporaryDirectory, 'stendar-lineage-inspect-d4E5f6');
    const linkTarget = path.join(layout.root, 'elsewhere');
    for (const directory of [leftover, unrelated, linkTarget]) {
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(path.join(directory, 'product.sqlite'), 'copy', { mode: 0o600 });
    }
    symlinkSync(linkTarget, linked);

    await startAndStop(layout);

    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(path.join(unrelated, 'product.sqlite'))).toBe(true);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(linkTarget, 'product.sqlite'))).toBe(true);
  }, 60_000);
});
