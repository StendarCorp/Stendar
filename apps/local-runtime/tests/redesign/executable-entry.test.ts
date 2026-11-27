import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnlockPassphraseRejected } from '../../src/adapters/configured-protected-secret-custody.js';
import { DaemonStartupFailed, resolveDaemonLayout } from '../../src/composition/daemon.js';
import {
  daemonExitStatus,
  isDirectExecutableEntry,
  runExecutableEntry,
} from '../../src/composition/executable-entry.js';
import {
  admissionDescriptorPair,
  cleanupCompositionHarness,
  enrollmentAdmission,
  pinnedClient,
  temporaryLayout,
  unlockedEnv,
} from './composition-harness.js';

const directories: string[] = [];

const entryFixture = () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-executable-entry-')),
  );
  directories.push(directory);
  const entryPath = path.join(directory, 'dist', 'executable-entry.js');
  fs.mkdirSync(path.dirname(entryPath));
  fs.writeFileSync(entryPath, '');
  return { directory, entryPath, moduleUrl: pathToFileURL(entryPath).href };
};

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  await cleanupCompositionHarness();
});

describe('application executable entry detection', () => {
  it('runs as the direct entry when invoked through an installed bin symlink', () => {
    const { directory, entryPath, moduleUrl } = entryFixture();
    const binPath = path.join(directory, 'bin', 'stendar-local-runtime');
    fs.mkdirSync(path.dirname(binPath));
    fs.symlinkSync(entryPath, binPath);

    expect(isDirectExecutableEntry({ moduleUrl, invokedPath: binPath })).toBe(true);
  });

  it('runs as the direct entry when invoked by its own path', () => {
    const { entryPath, moduleUrl } = entryFixture();

    expect(isDirectExecutableEntry({ moduleUrl, invokedPath: entryPath })).toBe(true);
    expect(
      isDirectExecutableEntry({ moduleUrl, invokedPath: path.relative(process.cwd(), entryPath) }),
    ).toBe(true);
  });

  it('does not start when another module imports the entry', () => {
    const { directory, moduleUrl } = entryFixture();
    const importer = path.join(directory, 'importer.js');
    fs.writeFileSync(importer, '');

    expect(isDirectExecutableEntry({ moduleUrl, invokedPath: importer })).toBe(false);
  });

  it('does not start for evaluated code or an invoked path that does not exist', () => {
    const { directory, moduleUrl } = entryFixture();

    expect(isDirectExecutableEntry({ moduleUrl, invokedPath: undefined })).toBe(false);
    expect(isDirectExecutableEntry({ moduleUrl, invokedPath: '' })).toBe(false);
    expect(
      isDirectExecutableEntry({ moduleUrl, invokedPath: path.join(directory, 'missing.js') }),
    ).toBe(false);
  });
});

describe('application executable entry admission', () => {
  it('ignores an in-process admission socket handed to the executable entry, so the daemon it starts stays uninitialized', async () => {
    const layout = temporaryLayout();
    const located = resolveDaemonLayout({ platform: process.platform, env: layout.env });
    if (located.kind !== 'located') throw new Error('the temporary layout did not resolve');
    const { client, daemonSide } = await admissionDescriptorPair();
    const admission = enrollmentAdmission(client);
    if (admission.kind !== 'requested') throw new Error('expected an eager admission request');
    let decided = false;
    const decision = admission.decision.finally(() => {
      decided = true;
    });
    const controller = new AbortController();
    const entryInput = {
      env: unlockedEnv(layout.env),
      signal: controller.signal,
      enrollmentAdmission: daemonSide,
    };
    const exited = runExecutableEntry(entryInput);
    try {
      const client = pinnedClient({
        runtimeSocket: located.socketPath,
        trustRecordPath: located.trustRecordPath,
        admission,
        stateDirectory: located.stateDirectory,
        configDirectory: located.configDirectory,
      });
      const begun = await vi.waitFor(
        () => client.ceremony({ method: 'identity.enrollment.begin', payload: {} }),
        { timeout: 60_000, interval: 200 },
      );
      expect(begun).toEqual({
        kind: 'ceremony-result',
        method: 'identity.enrollment.begin',
        payload: { kind: 'uninitialized' },
      });
      expect(decided).toBe(false);
    } finally {
      controller.abort();
    }
    await expect(exited).resolves.toBe(0);
    expect(decided).toBe(false);
    daemonSide.destroy();
    await expect(decision).resolves.toMatchObject({ kind: 'unavailable' });
  }, 120_000);
});

describe('daemon exit status', () => {
  it('exits 78 when the unlock passphrase does not open custody, so systemd does not retry it', () => {
    const refused = new DaemonStartupFailed({
      reason: 'protected-secret-custody',
      cause: new UnlockPassphraseRejected(),
    });

    expect(daemonExitStatus(refused)).toBe(78);
  });

  it('exits 1 for any other startup failure, so systemd retries it', () => {
    expect(
      daemonExitStatus(new DaemonStartupFailed({ reason: 'config-directory', cause: null })),
    ).toBe(1);
  });
});
