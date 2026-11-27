import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  readDaemonRunRecord,
  recordEncryptedFileCustody,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { matching } from '../matchers.js';
import {
  recordProcess,
  signalProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const passphrase = 'correct horse battery packed install';
const unlockPassphrase = 'packed install unlock passphrase';
const deployBoundMilliseconds = 600_000;

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const lastJsonLine = (text: string): Readonly<Record<string, unknown>> => {
  const lines = text
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0);
  const parsed: unknown = JSON.parse(lines.at(-1) ?? '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object from the command: ${text}`);
  }
  return parsed as Readonly<Record<string, unknown>>;
};

const processArguments = (pid: number): readonly string[] =>
  readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    .split('\0')
    .filter((part) => part.length > 0);

const verificationVenueRoot = path.join(repositoryRoot, 'tooling/verification-venue');

interface VerificationContent {
  readonly violations: readonly string[];
  readonly unresolvedLinks: readonly string[];
}

const verificationDaemonBin = 'stendar-verification-daemon';
const unresolvedLinkCodes: ReadonlySet<string> = new Set(['ENOENT', 'ELOOP']);

const isWithin = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const payloadEntryKind = (directory: string, name: string): string | undefined => {
  if (name === verificationDaemonBin || name.startsWith(`${verificationDaemonBin}.`)) {
    return 'verification daemon bin entry';
  }
  if (
    (name === 'verification-venue' && path.basename(directory) === '@stendar') ||
    name.startsWith('@stendar+verification-venue@')
  ) {
    return 'verification venue package entry';
  }
  return undefined;
};

const resolvedLinkTarget = (
  link: string,
):
  | { readonly kind: 'resolved'; readonly target: string }
  | { readonly kind: 'unresolved'; readonly code: string } => {
  try {
    return { kind: 'resolved', target: realpathSync(link) };
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause ? String(cause.code) : '';
    if (!unresolvedLinkCodes.has(code)) throw cause;
    return { kind: 'unresolved', code };
  }
};

const verificationContentIn = (input: {
  readonly root: string;
  readonly venueRoot: string;
}): VerificationContent => {
  const venueRoots = [path.resolve(input.venueRoot), realpathSync(input.venueRoot)];
  const insideVenue = (target: string): boolean =>
    venueRoots.some((root) => isWithin(root, target));
  const violations: string[] = [];
  const unresolvedLinks: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(input.root, absolute).split(path.sep).join('/');
      const payload = payloadEntryKind(directory, entry.name);
      if (payload !== undefined) violations.push(`${relative}: ${payload}`);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      const lexical = path.resolve(directory, readlinkSync(absolute));
      const resolved = resolvedLinkTarget(absolute);
      if (resolved.kind === 'unresolved') unresolvedLinks.push(`${relative}: ${resolved.code}`);
      if (insideVenue(lexical) || (resolved.kind === 'resolved' && insideVenue(resolved.target))) {
        violations.push(`${relative}: link target inside tooling/verification-venue`);
      }
    }
  };
  visit(input.root);
  return { violations: violations.toSorted(), unresolvedLinks: unresolvedLinks.toSorted() };
};

describe('verification content check for an installed tree', () => {
  let fixtureRoot = '';

  afterAll(async () => {
    if (fixtureRoot.length > 0) await rm(fixtureRoot, { recursive: true, force: true });
  });

  it('rejects a scoped venue package, a pnpm store venue entry, a dangling daemon bin link, and direct or aliased links into the venue, and never enters an unrelated directory link', async () => {
    fixtureRoot = realpathSync(await mkdtemp(path.join(tmpdir(), 'stendar-install-content-')));
    const install = path.join(fixtureRoot, 'install');
    const outside = path.join(fixtureRoot, 'outside');
    await mkdir(path.join(install, 'node_modules/@stendar/verification-venue'), {
      recursive: true,
    });
    await writeFile(
      path.join(install, 'node_modules/@stendar/verification-venue/package.json'),
      '{}',
    );
    await mkdir(
      path.join(
        install,
        'node_modules/.pnpm/@stendar+verification-venue@file+tooling+verification-venue',
      ),
      { recursive: true },
    );
    await mkdir(path.join(install, 'node_modules/.bin'), { recursive: true });
    await symlink(
      '../missing/dist/entrypoint.js',
      path.join(install, 'node_modules/.bin/stendar-verification-daemon'),
    );
    await symlink(verificationVenueRoot, path.join(install, 'node_modules/aliased-tooling'));
    await mkdir(path.join(outside, '@stendar/verification-venue'), { recursive: true });
    await symlink(
      path.join(verificationVenueRoot, 'package.json'),
      path.join(outside, 'venue-manifest-link'),
    );
    await symlink(outside, path.join(install, 'node_modules/unrelated-directory'));
    await symlink(
      path.join(outside, 'venue-manifest-link'),
      path.join(install, 'node_modules/indirect-manifest'),
    );

    expect(verificationContentIn({ root: install, venueRoot: verificationVenueRoot })).toEqual({
      violations: [
        'node_modules/.bin/stendar-verification-daemon: verification daemon bin entry',
        'node_modules/.pnpm/@stendar+verification-venue@file+tooling+verification-venue: verification venue package entry',
        'node_modules/@stendar/verification-venue: verification venue package entry',
        'node_modules/aliased-tooling: link target inside tooling/verification-venue',
        'node_modules/indirect-manifest: link target inside tooling/verification-venue',
      ],
      unresolvedLinks: ['node_modules/.bin/stendar-verification-daemon: ENOENT'],
    });
  });
});

describe('packed CLI install', { concurrent: false }, () => {
  let root = '';
  let installDirectory = '';
  let env: NodeJS.ProcessEnv = {};
  const daemonProcesses: RecordedProcess[] = [];

  const runCli = async (
    argv: readonly string[],
    secrets: readonly string[] = [],
    commandEnv: NodeJS.ProcessEnv = env,
  ): Promise<CommandResult> => {
    const child = spawn(
      process.execPath,
      [path.join(installDirectory, 'dist/bin/stendar.js'), ...argv],
      {
        cwd: root,
        env: commandEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', ...secrets.map(() => 'pipe' as const)],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    secrets.forEach((secret, index) => {
      const secretInput = child.stdio[3 + index];
      if (secretInput === null || secretInput === undefined || !('end' in secretInput)) {
        throw new Error(`the CLI child has no descriptor ${String(3 + index)}`);
      }
      secretInput.on('error', () => undefined);
      secretInput.end(`${secret}\n`);
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    return { code, stdout, stderr };
  };

  const startInstalledDaemon = async (commandEnv: NodeJS.ProcessEnv): Promise<void> => {
    const started = await runCli(
      ['daemon', 'start', '--unlock-secret-fd', '3', '--automation'],
      [unlockPassphrase],
      commandEnv,
    );
    expect(started.code, `${started.stdout}${started.stderr}`).toBe(0);
    const startResult = lastJsonLine(started.stdout);
    expect(startResult).toMatchObject({ kind: 'started' });
    const pid = startResult.pid;
    if (typeof pid !== 'number') throw new Error(`daemon start reported no PID: ${started.stdout}`);
    const owned = recordProcess(pid);
    if (owned !== undefined) daemonProcesses.push(owned);
    const [executable, entry, ...rest] = processArguments(pid);
    expect(executable).toBe(process.execPath);
    expect(entry?.startsWith(`${installDirectory}${path.sep}`)).toBe(true);
    expect(rest).toEqual([]);
  };

  const expectStatusReachesRestartedDaemon = async (): Promise<void> => {
    const status = await runCli(['status', '--secret-fd', '3', '--automation'], [passphrase]);
    expect(status.code, status.stderr).toBe(0);
    expect(lastJsonLine(status.stdout)).toMatchObject({
      result: { enrollment: 'initialized', occupancyHeld: true },
    });
  };

  beforeAll(async () => {
    root = realpathSync(await mkdtemp(path.join(tmpdir(), 'stendar-packed-install-')));
    installDirectory = path.join(root, 'install');
    execFileSync(
      'corepack',
      ['pnpm', '--filter', '@stendar/cli', 'deploy', '--legacy', installDirectory],
      {
        cwd: repositoryRoot,
        stdio: 'pipe',
        timeout: deployBoundMilliseconds,
      },
    );
    const stateDirectory = path.join(root, 'state');
    const configDirectory = path.join(root, 'config');
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    env = {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      XDG_STATE_HOME: path.join(root, 'xdg-state'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
    };
  }, deployBoundMilliseconds);

  afterAll(async () => {
    if (installDirectory.length > 0 && existsSync(installDirectory)) {
      await runCli(['daemon', 'stop']);
    }
    for (const owned of daemonProcesses) {
      signalProcess(owned, 'SIGKILL');
    }
    await rm(root, { recursive: true, force: true });
  });

  it('the deployed install holds no verification venue package or daemon bin entry, no link that targets the venue, and no unresolved link', () => {
    expect(
      verificationContentIn({ root: installDirectory, venueRoot: verificationVenueRoot }),
    ).toEqual({ violations: [], unresolvedLinks: [] });
  });

  it('sets up through the descriptors, restarts the built daemon from the install with plain node, and reaches it with stendar status without a clock wait', async () => {
    expect(existsSync(path.join(installDirectory, 'scripts'))).toBe(false);

    const setup = await runCli(
      [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'decline',
        '--secret-fd',
        '3',
        '--automation',
        '--unlock-secret-fd',
        '4',
      ],
      [passphrase, unlockPassphrase],
    );
    expect(setup.code, setup.stderr).toBe(0);
    expect(lastJsonLine(setup.stdout)).toMatchObject({ result: { kind: 'enrolled' } });
    expect(JSON.parse(readFileSync(path.join(root, 'config', 'custody.json'), 'utf8'))).toEqual({
      version: 'custody.v1',
      mode: 'encrypted-file',
    });
    const status = await runCli(['status', '--secret-fd', '3', '--automation'], [passphrase]);
    expect(status.code, status.stderr).toBe(0);
    expect(lastJsonLine(status.stdout)).toMatchObject({
      result: { enrollment: 'initialized', occupancyHeld: true },
    });

    const stopped = await runCli(['daemon', 'stop']);
    expect(stopped.code, stopped.stderr).toBe(0);
    const again = await runCli(
      [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'decline',
        '--unlock-secret-fd',
        '3',
        '--automation',
      ],
      [unlockPassphrase],
    );
    expect(again.code, again.stderr).toBe(0);
    expect(lastJsonLine(again.stdout)).toMatchObject({ result: { kind: 'initialized' } });

    const stoppedAgain = await runCli(['daemon', 'stop']);
    expect(stoppedAgain.code, stoppedAgain.stderr).toBe(0);
    await startInstalledDaemon(env);
    await expectStatusReachesRestartedDaemon();
  }, 420_000);

  it('launches the installed daemon entry when STENDAR_COMPOSED_DAEMON_ENTRY names another file', async () => {
    const overrideRoot = path.join(root, 'entry-override');
    const substituteRan = path.join(overrideRoot, 'substitute-ran');
    const substitute = path.join(overrideRoot, 'substitute-daemon.mjs');
    const overrideEnv = {
      ...env,
      HOME: overrideRoot,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(overrideRoot, 'state'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(overrideRoot, 'config'),
      STENDAR_COMPOSED_DAEMON_ENTRY: substitute,
    };
    await mkdir(path.join(overrideRoot, 'state'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(overrideRoot, 'config'), { recursive: true, mode: 0o700 });
    recordEncryptedFileCustody(path.join(overrideRoot, 'config'));
    writeEnrollmentClient(path.join(overrideRoot, 'config'), {
      version: 'enrollment-client.v1',
      attemptId: 'enr_entry_override',
      receipt: { kind: 'enrolled' },
    });
    await writeFile(
      substitute,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(substituteRan)}, 'ran');\n`,
    );

    try {
      await startInstalledDaemon(overrideEnv);
      expect(existsSync(substituteRan)).toBe(false);
    } finally {
      await runCli(['daemon', 'stop'], [], overrideEnv);
    }
  }, 300_000);

  it('reports release_files_missing and records it without a process identity when the local-runtime package is missing from the install', async () => {
    const missingRoot = path.join(root, 'missing-runtime');
    const missingEnv = {
      ...env,
      HOME: missingRoot,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(missingRoot, 'state'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(missingRoot, 'config'),
    };
    writeEnrollmentClient(path.join(missingRoot, 'config'), {
      version: 'enrollment-client.v1',
      attemptId: 'enr_missing_runtime',
      receipt: { kind: 'enrolled' },
    });
    await unlink(path.join(installDirectory, 'node_modules', 'local-runtime'));

    const started = await runCli(
      ['daemon', 'start', '--unlock-secret-fd', '3', '--automation'],
      [unlockPassphrase],
      missingEnv,
    );

    expect(started.code).toBe(3);
    expect(lastJsonLine(started.stdout)).toEqual({
      requestId: matching.any(String),
      result: {
        kind: 'command-failed',
        code: 'release_files_missing',
        message: 'The daemon release files are missing.',
      },
    });
    expect(readDaemonRunRecord(missingEnv.STENDAR_LOCAL_RUNTIME_STATE_DIR)).toEqual({
      kind: 'present',
      record: {
        version: 'daemon-process.v1',
        boot: matching.any(Object),
        startedAt: matching.any(String),
        end: { kind: 'failed_to_start', reason: 'release_files_missing' },
      },
    });
  }, 120_000);
});
