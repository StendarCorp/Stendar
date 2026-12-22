import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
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

const layoutWithSystemTemporaryDirectory = () => {
  const layout = temporaryLayout();
  const systemTemporaryDirectory = path.join(layout.root, 'system-temporary');
  mkdirSync(systemTemporaryDirectory);
  return {
    ...layout,
    systemTemporaryDirectory,
    productDatabasePath: path.join(layout.stateDirectory, 'product.sqlite'),
    stateTemporaryDirectory: path.join(layout.stateDirectory, 'temporary'),
    env: { ...layout.env, TMPDIR: systemTemporaryDirectory },
  };
};

type Layout = ReturnType<typeof layoutWithSystemTemporaryDirectory>;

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

const databaseCopies = (layout: Layout): readonly string[] => {
  const database = readFileSync(layout.productDatabasePath);
  return readdirSync(layout.root, { recursive: true, encoding: 'utf8' })
    .map((name) => path.join(layout.root, name))
    .filter(
      (file) =>
        file !== layout.productDatabasePath &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() === true &&
        readFileSync(file).equals(database),
    );
};

const killWhileInspecting = async (layout: Layout): Promise<readonly string[]> => {
  const blockingCompanion = `${layout.productDatabasePath}-journal`;
  expect(spawnSync('mkfifo', ['-m', '600', blockingCompanion]).status).toBe(0);
  const child = spawnUnlockedDaemon(layout.env);
  await vi.waitFor(() => expect(databaseCopies(layout)).not.toEqual([]), { timeout: 30_000 });
  await stopped(child, 'SIGKILL');
  rmSync(blockingCompanion);
  return databaseCopies(layout);
};

const entriesUnder = (directory: string): readonly (readonly [string, string])[] =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, withFileTypes: true })
        .map((entry) => {
          const entryPath = path.join(entry.parentPath, entry.name);
          return [
            path.relative(directory, entryPath),
            entry.isFile() ? readFileSync(entryPath, 'utf8') : 'not a file',
          ] as const;
        })
        .sort(([left], [right]) => left.localeCompare(right))
    : [];

describe('the database copy a daemon start inspects', () => {
  it('stays in an owner-only directory in the state directory when the start is killed', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    await startAndStop(layout);

    const copies = await killWhileInspecting(layout);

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

  it('is the only thing the next start removes after the start that made it was killed', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    await startAndStop(layout);
    const [abandoned] = await killWhileInspecting(layout);
    const directory = path.dirname(abandoned ?? '');
    const linkTarget = path.join(layout.root, 'elsewhere.sqlite');
    const directoryWithACopyName = `inspected-${'0'.repeat(16)}.sqlite`;
    const linkWithACopyName = `inspected-${'1'.repeat(16)}.sqlite`;
    writeFileSync(path.join(directory, 'notes.sqlite'), 'kept');
    mkdirSync(path.join(directory, directoryWithACopyName));
    writeFileSync(path.join(directory, directoryWithACopyName, 'notes'), 'kept');
    writeFileSync(linkTarget, 'kept');
    symlinkSync(linkTarget, path.join(directory, linkWithACopyName));

    await startAndStop(layout);

    expect(entriesUnder(directory)).toEqual([
      ['created-by-stendar', 'not a file'],
      [directoryWithACopyName, 'not a file'],
      [path.join(directoryWithACopyName, 'notes'), 'kept'],
      [linkWithACopyName, 'not a file'],
      ['notes.sqlite', 'kept'],
    ]);
    expect(readFileSync(linkTarget, 'utf8')).toBe('kept');
  }, 60_000);

  it('never leads a start to remove anything from the system temporary directory', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    const directories = ['stendar-lineage-inspect-a1B2c3', 'temporary'].map((name) =>
      path.join(layout.systemTemporaryDirectory, name),
    );
    for (const directory of directories) {
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(path.join(directory, 'product.sqlite'), 'kept', { mode: 0o600 });
      writeFileSync(path.join(directory, `inspected-${'0'.repeat(16)}.sqlite`), 'kept');
    }
    const before = directories.map(entriesUnder);

    await startAndStop(layout);
    await startAndStop(layout);

    expect(directories.map(entriesUnder)).toEqual(before);
  }, 60_000);

  it('stops the start, and removes nothing, when a link takes the place of its directory', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    const elsewhere = path.join(layout.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, `inspected-${'0'.repeat(16)}.sqlite`), 'kept');
    symlinkSync(elsewhere, layout.stateTemporaryDirectory);
    const before = entriesUnder(elsewhere);

    await expect(startAndStop(layout)).rejects.toThrow(
      /^daemon exited 1 before ready\n[^]*StateTemporaryDirectoryUnavailable/u,
    );

    expect(lstatSync(layout.stateTemporaryDirectory).isSymbolicLink()).toBe(true);
    expect(entriesUnder(elsewhere)).toEqual(before);
  }, 60_000);

  it('stops the start, and changes nothing, when files Stendar did not put there fill its directory', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    mkdirSync(layout.stateTemporaryDirectory);
    chmodSync(layout.stateTemporaryDirectory, 0o755);
    writeFileSync(
      path.join(layout.stateTemporaryDirectory, `inspected-${'0'.repeat(16)}.sqlite`),
      'kept',
    );
    const before = entriesUnder(layout.stateTemporaryDirectory);

    await expect(startAndStop(layout)).rejects.toThrow(
      /^daemon exited 1 before ready\n[^]*StateTemporaryDirectoryUnavailable/u,
    );

    expect(entriesUnder(layout.stateTemporaryDirectory)).toEqual(before);
    expect(statSync(layout.stateTemporaryDirectory).mode & 0o777).toBe(0o755);
  }, 60_000);
});
