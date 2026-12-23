import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connect } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  OperationIdSchema,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import { FRESH_ISOLATED_STATE_PROCEDURE } from '@stendar/control/lifecycle';
import { authenticationChallengeSigningBytes } from '@stendar/control/identity/sessions/assembly';
import {
  beginHumanAuthentication,
  completeHumanAuthentication,
  integrationExitCodes,
  openInstallationClient,
} from '../../interfaces/cli/src/integration/execute.ts';
import { humanSessionCredential } from '../../interfaces/cli/src/integration/human-session.ts';
import { locateInstallationEndpoint } from '../../interfaces/cli/src/integration/endpoints.ts';
import {
  generateProcessSessionKeyPkcs8,
  withProcessSessionKeyPkcs8,
} from '../../interfaces/cli/src/integration/session-key.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { waitForNonceBoundReadiness } from './daemon-readiness.ts';
import { admitThroughDescriptor, enrollThroughDescriptor } from './exchange-lifecycle-harness.ts';
import { writeEnrollmentClient } from '@stendar/client-protocol/installation';
import { recordCustody } from '../custody-record.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const applicationPackageRoot = path.join(repositoryRoot, 'apps/local-runtime');

const declaredExecutable = (manifest: unknown, name: string): string => {
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('bin' in manifest) ||
    typeof manifest.bin !== 'object' ||
    manifest.bin === null ||
    !(name in manifest.bin)
  ) {
    throw new Error(`application package does not declare the ${name} executable`);
  }
  const target: unknown = Reflect.get(manifest.bin, name);
  if (typeof target !== 'string') {
    throw new Error(`application package declares a non-path ${name} executable`);
  }
  return path.join(applicationPackageRoot, target);
};

const daemonEntry = declaredExecutable(
  JSON.parse(readFileSync(path.join(applicationPackageRoot, 'package.json'), 'utf8')),
  'stendar-local-runtime',
);
const cliEntry = path.join(repositoryRoot, 'interfaces/cli/dist/bin/stendar.js');
const shutdownBoundMilliseconds = 5_000;
const startupBoundMilliseconds = 90_000;
const admissionDescriptor = 4;
const restartStabilityBoundMilliseconds = 75_000;
const passphrase = 'correct horse battery lifecycle';

interface CapturedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly startupNonce: string;
  readonly stderr: () => string;
}

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly descriptor: string;
}

interface CliInput {
  readonly secret?: string;
  readonly outputDescriptor?: boolean;
}

interface RetainedSession {
  readonly privateKey: Uint8Array;
  readonly humanId: string;
  readonly sessionId: string;
  readonly runtimeInstanceId: string;
  readonly operation: OperationReference;
}

interface RetainedCredentialInvocation {
  readonly operation: RetainedSession['operation'];
}

const readExit = (child: ChildProcess): Promise<number | null> =>
  new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once('exit', (code) => resolve(code));
  });

const parseJsonLine = (text: string): Readonly<Record<string, unknown>> => {
  const lines = text
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const parsed: unknown = JSON.parse(lines.at(-1) ?? '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object from command: ${text}`);
  }
  return parsed as Readonly<Record<string, unknown>>;
};

const capturedText = (stream: NodeJS.ReadableStream | null): (() => string) => {
  let text = '';
  stream?.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
  });
  return () => text;
};

const unlockPassphrase = 'built lifecycle unlock passphrase';

const sendUnlockPassphrase = (child: ChildProcess): void => {
  const unlock = child.stdio[3];
  if (unlock === null || unlock === undefined || !('end' in unlock)) {
    throw new Error('the daemon child has no unlock descriptor');
  }
  unlock.on('error', () => undefined);
  unlock.end(unlockPassphrase);
};

const runCli = async (
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
  input: CliInput = {},
): Promise<CommandResult> => {
  const stdio: StdioOptions = [
    'ignore',
    'pipe',
    'pipe',
    input.secret === undefined ? 'ignore' : 'pipe',
    input.outputDescriptor === true ? 'pipe' : 'ignore',
  ];
  const child = spawn(process.execPath, [cliEntry, ...argv], {
    cwd: repositoryRoot,
    env,
    stdio,
  });
  let stdout = '';
  let stderr = '';
  let descriptor = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const secretInput = child.stdio[3];
  if (
    input.secret !== undefined &&
    secretInput !== null &&
    secretInput !== undefined &&
    'end' in secretInput
  ) {
    secretInput.on('error', () => undefined);
    secretInput.end(`${input.secret}\n`);
  }
  const descriptorOutput = child.stdio[4];
  if (
    input.outputDescriptor === true &&
    descriptorOutput !== null &&
    descriptorOutput !== undefined &&
    'on' in descriptorOutput
  ) {
    descriptorOutput.on('error', () => undefined);
    descriptorOutput.on('data', (chunk: Buffer) => {
      descriptor += chunk.toString('utf8');
    });
  }
  const code = await readExit(child);
  return { code, stdout, stderr, descriptor };
};

const socketAccepts = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const finish = (accepted: boolean): void => {
      if (settled) return;
      settled = true;
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(accepted);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });

const directoryDigest = async (root: string): Promise<string> => {
  const hash = createHash('sha256');
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory);
    entries.sort();
    for (const entry of entries) {
      const absolute = path.join(directory, entry);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      const metadata = await stat(absolute);
      hash.update(`${relative}\0${metadata.mode.toString(8)}\0`);
      if (metadata.isDirectory()) await visit(absolute);
      else hash.update(await readFile(absolute));
    }
  };
  await visit(root);
  return hash.digest('hex');
};

const initializeOccupancyDatabase = (stateDirectory: string): void => {
  const databasePath = path.join(stateDirectory, 'occupancy.sqlite');
  const script = [
    "import Database from 'better-sqlite3';",
    `const database = new Database(${JSON.stringify(databasePath)});`,
    "database.pragma('locking_mode = EXCLUSIVE');",
    'database.exec("CREATE TABLE IF NOT EXISTS stendar_occupancy (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), held INTEGER NOT NULL CHECK (held = 1))");',
    'database.prepare("INSERT INTO stendar_occupancy (singleton, held) VALUES (1, 1) ON CONFLICT(singleton) DO UPDATE SET held = excluded.held").run();',
    'database.close();',
  ].join('');
  const initialized = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: path.join(repositoryRoot, 'apps/local-runtime'),
    encoding: 'utf8',
  });
  if (initialized.status !== 0) {
    throw new Error(`Occupancy initialization failed: ${initialized.stderr}`);
  }
};

describe('built entries of the release program', () => {
  it('loads the daemon entry with require, the way the single executable of a release loads it', () => {
    const loaded = spawnSync(
      process.execPath,
      ['-e', 'require(process.env.STENDAR_LOADED_ENTRY)'],
      {
        env: { ...isolatedChildEnvironment(), STENDAR_LOADED_ENTRY: daemonEntry },
        encoding: 'utf8',
        timeout: shutdownBoundMilliseconds,
      },
    );

    expect(loaded.stderr).toBe('');
    expect(loaded.status).toBe(0);
  });
});

describe('built process lifecycle', { concurrent: false }, () => {
  let root = '';
  let installedBin = '';
  let stateDirectory = '';
  let configDirectory = '';
  let env: NodeJS.ProcessEnv;
  let active: CapturedProcess | undefined;
  let oldSession: RetainedSession;
  let credentialInvocation: RetainedCredentialInvocation;
  let credentialId = '';
  let credentialSecret = '';
  let auditCount = 0;
  const spawnedPids = new Set<number>();
  const spawnedChildren: ChildProcess[] = [];
  const signalTargets: { readonly pid: number; readonly signal: NodeJS.Signals }[] = [];

  const signal = (process: CapturedProcess, value: NodeJS.Signals): boolean => {
    signalTargets.push({ pid: process.pid, signal: value });
    return process.child.kill(value);
  };

  const launch = async (launchEnv: NodeJS.ProcessEnv = env): Promise<CapturedProcess> => {
    const startupNonce = randomUUID();
    const child = spawn(installedBin, [], {
      cwd: repositoryRoot,
      env: {
        ...launchEnv,
        STENDAR_LOCAL_RUNTIME_STARTUP_NONCE: startupNonce,
        STENDAR_UNLOCK_PASSPHRASE_FD: '3',
        STENDAR_ENROLLMENT_ADMISSION_FD: String(admissionDescriptor),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    sendUnlockPassphrase(child);
    if (child.pid === undefined) throw new Error('Built daemon did not expose a PID');
    spawnedPids.add(child.pid);
    spawnedChildren.push(child);
    return {
      child,
      pid: child.pid,
      startupNonce,
      stderr: capturedText(child.stderr),
    };
  };

  const waitForReady = async (process: CapturedProcess): Promise<void> => {
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    await waitForNonceBoundReadiness({
      startupNonce: process.startupNonce,
      boundMilliseconds: startupBoundMilliseconds,
      liveness: () => openInstallationClient(endpoint).liveness(),
      socketAccepts: () => socketAccepts(endpoint.socketPath),
      exited: () => process.child.exitCode !== null,
      stderr: process.stderr,
    });
  };

  const retainSession = async (): Promise<RetainedSession> => {
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    const setupRecord: unknown = JSON.parse(
      await readFile(path.join(configDirectory, 'enrollment-receipt.json'), 'utf8'),
    );
    const humanId =
      typeof setupRecord === 'object' &&
      setupRecord !== null &&
      'humanId' in setupRecord &&
      typeof setupRecord.humanId === 'string'
        ? setupRecord.humanId
        : undefined;
    if (humanId === undefined) throw new Error('Enrollment client omitted the human ID');
    const privateKey = generateProcessSessionKeyPkcs8();
    return Effect.runPromise(
      withProcessSessionKeyPkcs8(privateKey, (key) =>
        Effect.gen(function* () {
          const challenge = yield* beginHumanAuthentication({ endpoint, key, humanId });
          const session = yield* completeHumanAuthentication({
            endpoint,
            key,
            passphrase,
            challenge,
          });
          const requestId = `describe-${randomUUID()}`;
          const described = yield* Effect.tryPromise(() =>
            openInstallationClient(
              endpoint,
              humanSessionCredential({
                key,
                runtimeInstanceId: session.runtimeInstanceId,
                sessionId: session.sessionId,
                method: 'client.operation.describe',
                body: {},
                requestId,
              }),
            ).describe(OperationIdSchema.parse('lifecycle.status')),
          );
          if (described.kind !== 'operation-described') {
            return yield* Effect.fail(new Error('lifecycle.status was unavailable'));
          }
          return {
            privateKey,
            humanId,
            sessionId: session.sessionId,
            runtimeInstanceId: session.runtimeInstanceId,
            operation: described.contract,
          };
        }),
      ),
    );
  };

  const invokeWithOldSession = async (): Promise<unknown> => {
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    return Effect.runPromise(
      withProcessSessionKeyPkcs8(oldSession.privateKey, (key) =>
        Effect.tryPromise(() => {
          const requestId = `old-session-${randomUUID()}`;
          const invocation = { operation: oldSession.operation, input: {}, requestId };
          return openInstallationClient(
            endpoint,
            humanSessionCredential({
              key,
              runtimeInstanceId: oldSession.runtimeInstanceId,
              sessionId: oldSession.sessionId,
              method: 'lifecycle.status',
              body: invocation,
              requestId,
            }),
          ).invoke(invocation);
        }),
      ),
    );
  };

  const invokeWithCredential = async (): Promise<unknown> => {
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    return openInstallationClient(endpoint, {
      kind: 'non-human-credential',
      secret: credentialSecret,
    }).invoke({
      operation: credentialInvocation.operation,
      input: {},
      requestId: `credential-${randomUUID()}`,
    });
  };

  beforeAll(async () => {
    expect(existsSync(daemonEntry)).toBe(true);
    expect(existsSync(cliEntry)).toBe(true);
    root = await mkdtemp(path.join(tmpdir(), 'stendar-built-lifecycle-'));
    stateDirectory = path.join(root, 'state');
    configDirectory = path.join(root, 'config');
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    installedBin = path.join(root, 'bin', 'stendar-local-runtime');
    await mkdir(path.dirname(installedBin), { recursive: true });
    await chmod(daemonEntry, 0o755);
    await symlink(daemonEntry, installedBin);
    env = {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      XDG_STATE_HOME: path.join(root, 'xdg-state'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
    };
    recordCustody(configDirectory);
  });

  afterAll(async () => {
    const running = spawnedChildren.filter(
      (child) => child.exitCode === null && child.signalCode === null,
    );
    for (const child of running) {
      if (child.pid !== undefined) signalTargets.push({ pid: child.pid, signal: 'SIGKILL' });
      child.kill('SIGKILL');
    }
    await Promise.all(running.map(readExit));
    expect(signalTargets.every((target) => spawnedPids.has(target.pid))).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it('imports the application entry without starting a daemon or creating state', async () => {
    const importRoot = path.join(root, 'import-only');
    const importEnv = {
      ...env,
      HOME: importRoot,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(importRoot, 'state'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(importRoot, 'config'),
    };
    const imported = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `await import(${JSON.stringify(pathToFileURL(installedBin).href)});`,
      ],
      { cwd: repositoryRoot, env: importEnv, encoding: 'utf8', timeout: 30_000 },
    );

    expect(imported.status, imported.stderr).toBe(0);
    expect(existsSync(importRoot)).toBe(false);
  }, 60_000);

  it('boots the built daemon to readiness without spawning a child process', async () => {
    const bootRoot = path.join(root, 'boot-without-children');
    const bootEnv = {
      ...env,
      HOME: bootRoot,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(bootRoot, 'state'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(bootRoot, 'config'),
    };
    await mkdir(bootEnv.STENDAR_LOCAL_RUNTIME_STATE_DIR, { recursive: true, mode: 0o700 });
    await mkdir(bootEnv.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, { recursive: true, mode: 0o700 });
    recordCustody(bootEnv.STENDAR_LOCAL_RUNTIME_CONFIG_DIR);
    const recordPath = path.join(bootRoot, 'child-processes.log');
    const recorderPath = path.join(bootRoot, 'child-process-recorder.mjs');
    await writeFile(
      recorderPath,
      [
        "import childProcess from 'node:child_process';",
        "import { appendFileSync } from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        `const recordPath = ${JSON.stringify(recordPath)};`,
        "for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {",
        '  const original = childProcess[name];',
        '  childProcess[name] = function (...args) {',
        '    appendFileSync(recordPath, `${name} ${String(args[0])}\\n`);',
        '    return original.apply(this, args);',
        '  };',
        '}',
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const startupNonce = randomUUID();
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(recorderPath).href, installedBin],
      {
        cwd: repositoryRoot,
        env: {
          ...bootEnv,
          STENDAR_LOCAL_RUNTIME_STARTUP_NONCE: startupNonce,
          STENDAR_UNLOCK_PASSPHRASE_FD: '3',
        },
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      },
    );
    sendUnlockPassphrase(child);
    if (child.pid === undefined) throw new Error('Built daemon did not expose a PID');
    spawnedPids.add(child.pid);
    spawnedChildren.push(child);
    const stderr = capturedText(child.stderr);
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env: bootEnv });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    await waitForNonceBoundReadiness({
      startupNonce,
      boundMilliseconds: startupBoundMilliseconds,
      liveness: () => openInstallationClient(endpoint).liveness(),
      socketAccepts: () => socketAccepts(endpoint.socketPath),
      exited: () => child.exitCode !== null,
      stderr,
    });
    expect(child.kill('SIGTERM')).toBe(true);
    expect(await readExit(child)).toBe(0);

    expect(existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : '').toBe('');
  }, 180_000);

  it('1. completes registration comparison and recovery before the nonce-bound socket accepts', async () => {
    active = await launch();
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    expect(await socketAccepts(endpoint.socketPath)).toBe(false);
    await waitForReady(active);
    await expect(openInstallationClient(endpoint).liveness()).resolves.toEqual({
      kind: 'live',
      startupNonce: active.startupNonce,
    });
    await expect(
      openInstallationClient(endpoint).ceremony({
        method: 'identity.enrollment.begin',
        payload: {},
      }),
    ).resolves.toMatchObject({
      kind: 'ceremony-result',
      payload: { kind: 'uninitialized' },
    });
    const launched = active;
    await expect
      .poll(() => launched.stderr(), { timeout: startupBoundMilliseconds })
      .toContain('runtime ready');
  }, 180_000);

  it('2. enrolls through the admission descriptor, then issues and revokes through the built non-interactive CLI', async () => {
    if (active === undefined) throw new Error('No active daemon');
    const enrollmentEndpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (enrollmentEndpoint.kind !== 'located') {
      throw new Error('Installation endpoint was not located');
    }
    const enrolled = await enrollThroughDescriptor(
      {
        runtimeSocket: enrollmentEndpoint.socketPath,
        trustRecordPath: enrollmentEndpoint.trustRecordPath,
        admission: admitThroughDescriptor(active.child.stdio[admissionDescriptor]),
      },
      { passphrase, routeChoice: 'global' },
    );
    expect(enrolled.receipt).toMatchObject({ kind: 'enrolled', humanId: enrolled.humanId });
    writeEnrollmentClient(configDirectory, {
      version: 'enrollment-client.v1',
      attemptId: enrolled.attemptId,
      humanId: enrolled.humanId,
      receipt: enrolled.receipt,
    });
    oldSession = await retainSession();
    const status = await runCli(env, ['status', '--secret-fd', '3', '--automation'], {
      secret: passphrase,
    });
    expect(status.code).toBe(0);
    expect(parseJsonLine(status.stdout)).toMatchObject({
      result: { enrollment: 'initialized', occupancyHeld: true },
    });
    const issued = await runCli(
      env,
      [
        'credential',
        'issue',
        '--kind',
        'agent',
        '--name',
        'Lifecycle reader',
        '--scope',
        'audit:read',
        '--expires-in',
        '90d',
        '--secret-fd',
        '3',
        '--automation',
        '--output-fd',
        '4',
      ],
      { secret: passphrase, outputDescriptor: true },
    );
    if (issued.code !== 0) {
      throw new Error(
        `Credential issue failed with ${String(issued.code)}: ${issued.stdout}\n${issued.stderr}\n${active?.stderr() ?? ''}`,
      );
    }
    const issueResult = parseJsonLine(issued.stdout);
    expect(issueResult.kind).toBe('credential-issued');
    if (typeof issueResult.credentialId !== 'string') {
      throw new Error(`Credential ID missing: ${issued.stdout}`);
    }
    credentialId = issueResult.credentialId;
    credentialSecret = issued.descriptor.trim();
    expect(credentialSecret).toMatch(
      new RegExp(`^stendar_credential_${credentialId}_[A-Za-z0-9_-]{43}$`, 'u'),
    );
    const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
    if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
    const credentialClient = openInstallationClient(endpoint, {
      kind: 'non-human-credential',
      secret: credentialSecret,
    });
    const described = await credentialClient.describe(
      OperationIdSchema.parse('identity.self.read'),
    );
    if (described.kind !== 'operation-described') {
      throw new Error('identity.self.read was unavailable to the issued credential');
    }
    credentialInvocation = { operation: described.contract };
    await expect(invokeWithCredential()).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'self' },
    });
    const revoked = await runCli(
      env,
      ['credential', 'revoke', credentialId, '--secret-fd', '3', '--automation'],
      {
        secret: passphrase,
      },
    );
    expect(revoked.code).toBe(0);
    expect(parseJsonLine(revoked.stdout)).toMatchObject({ kind: 'revoked', credentialId });
    const verified = await runCli(env, ['audit', 'verify', '--secret-fd', '3', '--automation'], {
      secret: passphrase,
    });
    expect(verified.code).toBe(0);
    const verification = parseJsonLine(verified.stdout);
    expect(verification).toMatchObject({ kind: 'verified', ok: true });
    if (typeof verification.checkedRecords !== 'number') {
      throw new Error(`Audit count missing: ${verified.stdout}`);
    }
    auditCount = verification.checkedRecords;
  }, 180_000);

  it('2a. releases only owned sessions across 40 sequential built commands, including generic, curated, and failing-then-succeeding commands', async () => {
    const succeeds = (args: readonly string[]) => ({ args, exit: 0 });
    const commands = [
      ...Array.from({ length: 33 }, () => succeeds(['status', '--secret-fd', '3', '--automation'])),
      ...Array.from({ length: 3 }, () =>
        succeeds(['capabilities', '--login', '--secret-fd', '3', '--automation']),
      ),
      succeeds(['doctor', '--secret-fd', '3', '--automation']),
      succeeds(['audit', 'verify', '--secret-fd', '3', '--automation']),
      {
        args: [
          'invoke',
          'lifecycle.status',
          '--input',
          '{}',
          '--contract-version',
          '1',
          '--input-digest',
          '0'.repeat(64),
          '--output-digest',
          '0'.repeat(64),
          '--contract-digest',
          '0'.repeat(64),
          '--login',
          '--secret-fd',
          '3',
          '--automation',
        ],
        exit: integrationExitCodes.rejection,
      },
      succeeds(['capabilities', '--login', '--secret-fd', '3', '--automation']),
    ];
    expect(commands).toHaveLength(40);
    for (const [index, command] of commands.entries()) {
      const result = await runCli(env, command.args, { secret: passphrase });
      expect(result.stderr).not.toContain('session cleanup was not confirmed');
      expect(result.code, `one-shot command ${String(index + 1)}: ${result.stderr}`).toBe(
        command.exit,
      );
      await expect(invokeWithOldSession()).resolves.toMatchObject({ kind: 'normalized-result' });
    }
  }, 180_000);

  it('2b. still rejects the next authentication with session-limit while 32 real sessions are held', async () => {
    const held: RetainedSession[] = [];
    try {
      for (let index = 0; index < 31; index += 1) held.push(await retainSession());
      await expect(invokeWithOldSession()).resolves.toMatchObject({ kind: 'normalized-result' });
      const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
      if (endpoint.kind !== 'located') throw new Error('Installation endpoint was not located');
      const privateKey = generateProcessSessionKeyPkcs8();
      try {
        const result = await Effect.runPromise(
          withProcessSessionKeyPkcs8(privateKey, (key) =>
            Effect.gen(function* () {
              const challenge = yield* beginHumanAuthentication({
                endpoint,
                key,
                humanId: oldSession.humanId,
              });
              return yield* Effect.tryPromise(() =>
                openInstallationClient(endpoint).ceremony({
                  method: 'identity.authentication.complete',
                  payload: {
                    challengeId: challenge.challengeId,
                    passphrase,
                    signature: Buffer.from(
                      key.sign(
                        authenticationChallengeSigningBytes({
                          challengeId: challenge.challengeId,
                          challenge: challenge.challenge,
                          humanId: challenge.humanId,
                          admissionEpoch: challenge.admissionEpoch,
                          runtimeInstanceId: challenge.runtimeInstanceId,
                        }),
                      ),
                    ).toString('base64url'),
                  },
                }),
              );
            }),
          ),
        );
        expect(result).toMatchObject({ payload: { kind: 'rejected', reason: 'session-limit' } });
      } finally {
        privateKey.fill(0);
      }
    } finally {
      for (const session of held) session.privateKey.fill(0);
    }
  }, 180_000);

  it('3. exits zero on SIGTERM and on SIGHUP, releases occupancy normally, and records only captured signal targets', async () => {
    if (active === undefined) throw new Error('No active daemon');
    const first = active;
    const started = Date.now();
    expect(signal(first, 'SIGTERM')).toBe(true);
    expect(await readExit(first.child)).toBe(0);
    expect(Date.now() - started).toBeLessThan(shutdownBoundMilliseconds);
    const occupancyProbe = await launch();
    await waitForReady(occupancyProbe);
    expect(signal(occupancyProbe, 'SIGHUP')).toBe(true);
    expect(await readExit(occupancyProbe.child)).toBe(0);
    expect(signalTargets).toEqual([
      { pid: first.pid, signal: 'SIGTERM' },
      { pid: occupancyProbe.pid, signal: 'SIGHUP' },
    ]);
    active = undefined;
  }, 180_000);

  it('4. relaunches after normal release and preserves initialized, revocation, and audit evidence', async () => {
    active = await launch();
    await waitForReady(active);
    await expect(invokeWithOldSession()).rejects.toMatchObject({
      cause: { code: 'AUTHENTICATION_REJECTED' },
    });
    await expect(invokeWithCredential()).rejects.toMatchObject({
      code: 'AUTHENTICATION_REJECTED',
    });
    let status: CommandResult | undefined;
    await vi.waitFor(
      async () => {
        status = await runCli(env, ['status', '--secret-fd', '3', '--automation'], {
          secret: passphrase,
        });
        expect(status.code).toBe(0);
      },
      { timeout: restartStabilityBoundMilliseconds, interval: 1_000 },
    );
    expect(parseJsonLine(status?.stdout ?? '')).toMatchObject({
      result: { enrollment: 'initialized', occupancyHeld: true, clock: 'trusted' },
    });
    const verified = await runCli(env, ['audit', 'verify', '--secret-fd', '3', '--automation'], {
      secret: passphrase,
    });
    expect(verified.code).toBe(0);
    expect(parseJsonLine(verified.stdout)).toEqual({
      kind: 'verified',
      ok: true,
      checkedRecords: auditCount,
    });
  }, 240_000);

  it('5. rejects a third process with OccupancyHeld and does not take over the running process', async () => {
    if (active === undefined) throw new Error('No active daemon');
    const contender = await launch();
    const code = await readExit(contender.child);
    expect(code).toBe(1);
    expect(contender.stderr()).toContain('OccupancyHeld');
    expect(active.child.exitCode).toBeNull();
    expect(active.child.signalCode).toBeNull();
  }, 60_000);

  it('6. rejects a copied legacy layout with LegacyStateLayout, names the fresh isolated state procedure, and preserves its directory digest', async () => {
    const legacyRoot = path.join(root, 'legacy-copy');
    const legacyState = path.join(legacyRoot, 'state');
    const legacyConfig = path.join(legacyRoot, 'config');
    await mkdir(legacyState, { recursive: true, mode: 0o700 });
    await mkdir(legacyConfig, { recursive: true, mode: 0o700 });
    initializeOccupancyDatabase(legacyState);
    await writeFile(path.join(legacyState, 'audit.v1.jsonl'), '{"legacy":true}\n', {
      mode: 0o600,
    });
    const before = await directoryDigest(legacyRoot);
    const legacyEnv = {
      ...env,
      HOME: legacyRoot,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: legacyState,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: legacyConfig,
    };
    const legacy = await launch(legacyEnv);
    expect(await readExit(legacy.child)).toBe(1);
    expect(legacy.stderr()).toContain('LegacyStateLayout');
    expect(legacy.stderr()).toContain(FRESH_ISOLATED_STATE_PROCEDURE);
    await rm(path.join(legacyState, 'daemon-process.json'));
    expect(await directoryDigest(legacyRoot)).toBe(before);
  }, 60_000);

  it('reacquires occupancy after abrupt process release through the built composition', async () => {
    if (active === undefined) throw new Error('No active daemon');
    const abrupt = active;
    expect(signal(abrupt, 'SIGKILL')).toBe(true);
    expect(await readExit(abrupt.child)).toBeNull();
    active = await launch();
    await waitForReady(active);
    expect(active.child.exitCode).toBeNull();
  }, 180_000);
});
