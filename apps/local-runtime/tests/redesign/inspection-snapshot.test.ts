import { spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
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

const startAndStop = async (layout: Layout): Promise<string> => {
  const daemon = await startDaemon(
    layout.env,
    path.join(layout.configDirectory, 'installation-trust.json'),
    { admission: 'deferred' },
  );
  await stopped(daemon.child, 'SIGTERM');
  return daemon.stderr();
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

const lookAlike = (digit: string): string => `inspected-${digit.repeat(16)}`;

const snapshotFiles = (layout: Layout): readonly string[] =>
  readdirSync(layout.stateDirectory).filter((name) => name.startsWith('inspected-'));

describe('the database copy a daemon start inspects', () => {
  it('stays owner-only in the state directory when the start is killed', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    await startAndStop(layout);

    const copies = await killWhileInspecting(layout);

    expect(copies.map((copy) => path.dirname(copy))).toEqual([layout.stateDirectory]);
    expect(copies.map((copy) => statSync(copy).mode & 0o777)).toEqual([0o600]);
    expect(statSync(layout.stateDirectory).mode & 0o777).toBe(0o700);
  }, 60_000);

  it('is gone after the next start, which leaves every file it cannot prove Stendar made', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    await startAndStop(layout);
    const abandoned = await killWhileInspecting(layout);
    const linkTarget = path.join(layout.root, 'elsewhere.sqlite');
    writeFileSync(linkTarget, 'kept');
    writeFileSync(path.join(layout.stateDirectory, `${lookAlike('0')}.sqlite`), 'kept');
    symlinkSync(linkTarget, path.join(layout.stateDirectory, `${lookAlike('1')}.sqlite`));

    const log = await startAndStop(layout);

    expect(abandoned.filter((copy) => existsSync(copy))).toEqual([]);
    expect(snapshotFiles(layout)).toEqual([`${lookAlike('0')}.sqlite`, `${lookAlike('1')}.sqlite`]);
    expect(readFileSync(path.join(layout.stateDirectory, `${lookAlike('0')}.sqlite`), 'utf8')).toBe(
      'kept',
    );
    expect(readFileSync(linkTarget, 'utf8')).toBe('kept');
    expect(log).toContain('Stendar cannot confirm that it made them, so it left them');
  }, 60_000);

  it('stays after a start when another file has taken its name', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    await startAndStop(layout);
    const [abandoned = ''] = await killWhileInspecting(layout);
    const replacement = path.join(layout.root, 'replacement');
    writeFileSync(replacement, 'kept');
    renameSync(replacement, abandoned);

    await startAndStop(layout);

    expect(snapshotFiles(layout)).toEqual([path.basename(abandoned)]);
    expect(readFileSync(abandoned, 'utf8')).toBe('kept');
  }, 60_000);

  it('never leads a start to remove anything from the system temporary directory', async () => {
    const layout = layoutWithSystemTemporaryDirectory();
    const directory = path.join(layout.systemTemporaryDirectory, 'stendar-lineage-inspect-a1B2c3');
    const copy = path.join(directory, 'product.sqlite');
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(copy, 'kept', { mode: 0o600 });

    await startAndStop(layout);
    await startAndStop(layout);

    expect(readFileSync(copy, 'utf8')).toBe('kept');
  }, 60_000);
});
