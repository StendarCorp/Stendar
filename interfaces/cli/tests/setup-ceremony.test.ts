import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:tls';
import { fileURLToPath } from 'node:url';
import {
  CeremonyMethodSchema,
  ClientProtocolError,
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
} from '@stendar/client-protocol';
import { adviceWords } from './advised-commands.js';
import { lockHelper, recordCustody } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { treeSnapshot } from './file-tree.js';
import {
  connectionLostAnswer,
  lostAnswerError,
  lostAnswers,
  lostAnswerStatement,
  timedOutAnswer,
  transportLostAfterWrite,
} from './outcome-unknown.js';
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const watchedDigests = vi.hoisted(() => ({
  hex: new Set<string>(),
  seen: [] as { readonly hex: string; readonly digest: Buffer }[],
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const createHash = ((...args: Parameters<typeof actual.createHash>) => {
    const hash = actual.createHash(...args);
    const digest = hash.digest.bind(hash) as (encoding?: BufferEncoding) => Buffer | string;
    Object.assign(hash, {
      digest: (encoding?: BufferEncoding) => {
        const output = digest(encoding);
        const hex = Buffer.isBuffer(output) ? output.toString('hex') : undefined;
        if (Buffer.isBuffer(output) && hex !== undefined && watchedDigests.hex.has(hex)) {
          watchedDigests.seen.push({ hex, digest: output });
        }
        return output;
      },
    });
    return hash;
  }) as typeof actual.createHash;
  return { ...actual, createHash };
});
import {
  readSetupReleaseRecord,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { setupReleaseRecordPath, setupReleaseRecordText } from '@stendar/control/lifecycle';
import { encodeInstallationCertificate } from '../../../apps/local-runtime/src/adapters/installation-certificate.ts';
import { createCli } from '../src/cli.ts';
import { SystemComputer } from '../src/integration/installation-changes.js';
import { setupAgainFor } from '../src/integration/ceremony.ts';
import { openInstallationClient } from '../src/integration/execute.ts';
import { defaultHostFacts } from '../src/integration/host-platform.ts';
import {
  runIntegrationArgv,
  type IntegrationRuntime,
  type SecretInputStream,
} from '../src/integration/index.ts';
import {
  markerNotice,
  terminalPromptWaitMilliseconds,
} from '../src/integration/login-passphrase.ts';
import type { ProcessSessionKey } from '../src/integration/session-key.ts';
import { systemPaths } from '../src/integration/system-install.ts';
import { drainLimitMilliseconds } from './streaming-terminal.js';
import { cleanupLimitMilliseconds, waitingText } from '@stendar/control/resources/termination';
import {
  afterHangUpSettles,
  pythonTerminalWaitsForInput,
  stallProcessFor,
  stallsAfterItsPrompt,
} from './pty-driver.ts';
import {
  loginRefusalTexts,
  noTerminalText,
  onceTheCommandReads,
  StuckTerminal,
  trackSecretAllocations,
  unshownAnswerText,
} from './passphrase-terminal-harness.ts';
import { launchDaemonsWithWallClockAhead } from './wall-clock-ahead-daemons.ts';
import {
  processRunning,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

const choiceNotOnTerminal =
  'The prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.';
const choiceTooSmall =
  'The terminal is too small to show the prompt with its longest answer. Make the terminal larger and run the command again.';

const harness = fileURLToPath(new URL('./integration-spawn-harness.ts', import.meta.url));
const daemonDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const strongPassphrase = 'stendar-setup-passphrase';
const unlockPassphrase = 'setup-ceremony-unlock-passphrase';
let unlockDirectory: string | undefined;

const unlockFd = (contents: string | readonly number[] = unlockPassphrase): string => {
  unlockDirectory ??= mkdtempSync(join(tmpdir(), 'stendar-setup-unlock-'));
  const file = join(unlockDirectory, randomBytes(8).toString('hex'));
  writeFileSync(file, typeof contents === 'string' ? contents : Buffer.from(contents), {
    mode: 0o600,
  });
  return String(openSync(file, 'r'));
};

const sendUnlock = (child: ChildProcess, contents: string = unlockPassphrase): void => {
  const unlock = child.stdio[3];
  if (unlock === null || unlock === undefined || !('end' in unlock)) {
    throw new Error('the child has no unlock descriptor');
  }
  unlock.on('error', () => undefined);
  unlock.end(contents);
};

const trackedCopies = (
  output: string,
): { readonly tracked: number; readonly unwiped: number } | undefined => {
  const reported = /tracked secret copies: (\d+), unwiped: (\d+)/u.exec(output);
  return reported === null
    ? undefined
    : { tracked: Number(reported[1]), unwiped: Number(reported[2]) };
};
const recoveryCodePattern =
  /^(?:[0-9A-HJKMNP-TV-Z]{20}|[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){4})$/u;

const streams = (onStderr: (written: string) => void = () => undefined) => {
  let out = '';
  let err = '';
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      out += String(chunk);
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      err += String(chunk);
      onStderr(String(chunk));
      callback();
    },
  });
  return { stdout, stderr, text: () => ({ out, err }) };
};

const secretStdin = (value: string): SecretInputStream =>
  Readable.from([Buffer.from(value)]) as SecretInputStream;

class TtySecretInput extends Readable implements SecretInputStream {
  isRaw = false;

  private readonly secret: string;

  constructor(secret: string) {
    super();
    this.secret = secret;
  }

  override _read(): void {}

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode) {
      this.push(Buffer.from(`${this.secret}\n`));
      this.push(null);
    }
    return this;
  }
}

class UnreadInput extends Readable implements SecretInputStream {
  reads = 0;

  override _read(): void {
    this.reads += 1;
    this.push(null);
  }
}

class AnsweringTerminal extends Readable implements SecretInputStream {
  isRaw = false;
  private prompts = 0;
  private pending: Buffer | undefined;
  private readonly answers: readonly string[];
  private readonly typed: 'after-prompt' | 'ahead-of-prompt';

  constructor(
    answers: readonly string[],
    typed: 'after-prompt' | 'ahead-of-prompt' = 'after-prompt',
  ) {
    super();
    this.answers = answers;
    this.typed = typed;
  }

  override _read(): void {}

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode) {
      const answer = this.answers[this.prompts];
      this.prompts += 1;
      if (answer !== undefined) this.answer(answer);
    }
    return this;
  }

  shown(written: string): void {
    const typed = this.pending;
    if (typed === undefined || written.endsWith('\n')) return;
    this.pending = undefined;
    onceTheCommandReads(this, () => {
      this.push(typed);
    });
  }

  answersCount(): number {
    return this.answers.length;
  }

  private answer(answer: string): void {
    const typed = Buffer.from(`${answer}\r`);
    if (this.typed === 'ahead-of-prompt') this.push(typed);
    else this.pending = typed;
  }
}

const unreadBytes = (chunk: unknown): Buffer =>
  Buffer.isBuffer(chunk) ? chunk : Buffer.from(typeof chunk === 'string' ? chunk : '', 'utf8');

const leftUnread = (terminal: Readable): string => {
  const chunks: Buffer[] = [];
  for (let chunk: unknown = terminal.read(); chunk !== null; chunk = terminal.read()) {
    chunks.push(unreadBytes(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
};

const typedAfterAnAnswer = 'LEFTOVER-AFTER-THE-ANSWER';

class StallingAnsweringTerminal extends AnsweringTerminal {
  override setRawMode(mode: boolean): this {
    super.setRawMode(mode);
    if (mode) stallProcessFor(stalledMilliseconds);
    return this;
  }
}

const stalledMilliseconds = 150;

class TypingOnAfterTheAnswer extends AnsweringTerminal {
  private answered = 0;
  private readonly afterTheAnswer: () => void;

  constructor(answers: readonly string[], afterTheAnswer: () => void = () => undefined) {
    super(answers);
    this.afterTheAnswer = afterTheAnswer;
  }

  override setRawMode(mode: boolean): this {
    const leaving = this.isRaw && !mode;
    super.setRawMode(mode);
    if (!leaving) return this;
    this.answered += 1;
    if (this.answered === this.answersCount()) {
      this.afterTheAnswer();
      this.push(Buffer.from(typedAfterAnAnswer));
    }
    return this;
  }
}

const layout = async () => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-setup-'));
  const config = join(root, 'config');
  const state = join(root, 'state');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(config, { mode: 0o700 }),
    mkdir(state, { mode: 0o700 }),
    mkdir(home, { mode: 0o700 }),
  ]);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    TMPDIR: join(root, 'tmp'),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
    STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
    STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: join(state, 'protected-secrets.enc.json'),
    PATH: process.env.PATH,
  };
  await mkdir(env.TMPDIR ?? join(root, 'tmp'));
  return {
    root,
    config,
    state,
    env,
    socketPath: join(state, 'ipc', 'runtime.sock'),
  };
};

const envelope = (
  stdout: string,
): { readonly requestId: string; readonly result: Record<string, unknown> } => {
  const line = stdout
    .trim()
    .split('\n')
    .find((entry) => entry.startsWith('{'));
  if (line === undefined) throw new Error(`missing json envelope in ${stdout}`);
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== 'object' || parsed === null || !('result' in parsed)) {
    throw new Error(`unexpected envelope ${line}`);
  }
  const result = parsed.result;
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error(`unexpected result ${line}`);
  }
  return {
    requestId:
      'requestId' in parsed && typeof parsed.requestId === 'string' ? parsed.requestId : '',
    result: result as Record<string, unknown>,
  };
};

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdin: SecretInputStream;
    readonly sessionKey?: ProcessSessionKey;
    readonly ceremony?: IntegrationRuntime['ceremony'];
    readonly spawnSetupDaemon?: IntegrationRuntime['spawnSetupDaemon'];
    readonly systemHost?: IntegrationRuntime['systemHost'];
    readonly release?: IntegrationRuntime['release'];
    readonly stdinIsTTY?: boolean;
    readonly stderrIsTTY?: boolean;
    readonly stderrSize?: { readonly rows: number; readonly columns: number };
  },
) => {
  const captured = streams((written) => {
    if (input.stdin instanceof AnsweringTerminal) input.stdin.shown(written);
  });
  if (input.stderrIsTTY ?? input.stdinIsTTY === true) {
    Object.assign(captured.stderr, { isTTY: true, ...input.stderrSize });
  }
  let code = 0;
  const runtime: Partial<IntegrationRuntime> = {
    stdin: input.stdin,
    stdout: captured.stdout,
    stderr: captured.stderr,
    env: input.env,
    platform: 'linux',
    host: { ...defaultHostFacts, kernelRelease: () => '6.8.0-45-generic' },
    stdinIsTTY: input.stdinIsTTY === true,
    setExitCode: (next) => {
      code = next;
    },
    ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
    ...(input.ceremony === undefined ? {} : { ceremony: input.ceremony }),
    ...(input.spawnSetupDaemon === undefined ? {} : { spawnSetupDaemon: input.spawnSetupDaemon }),
    ...(input.systemHost === undefined ? {} : { systemHost: input.systemHost }),
    ...(input.release === undefined ? {} : { release: input.release }),
  };
  const result = await runIntegrationArgv(argv, runtime);
  return { code: result, recorded: code, ...captured.text() };
};

const stopDaemon = async (state: string): Promise<void> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(state, 'daemon-process.json'), 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'pid' in parsed &&
      typeof parsed.pid === 'number' &&
      'startTimeTicks' in parsed &&
      typeof parsed.startTimeTicks === 'string'
    ) {
      signalProcess({ pid: parsed.pid, startTime: parsed.startTimeTicks }, 'SIGKILL');
    }
  } catch {
    return;
  }
};

const release = async (paths: { readonly root: string; readonly state: string }): Promise<void> => {
  await stopDaemon(paths.state);
  await rm(paths.root, { recursive: true, force: true });
};

const readTcpTable = async (path: string): Promise<string> => {
  try {
    return await readFile(path, 'utf8');
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT') {
      return '';
    }
    throw cause;
  }
};

const heldKey = (): ProcessSessionKey => {
  const pair = generateKeyPairSync('ed25519');
  const publicDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
  return {
    publicKey: Uint8Array.from(publicDer.subarray(publicDer.byteLength - 32)),
    sign: (message) => Uint8Array.from(sign(null, Buffer.from(message), pair.privateKey)),
    privateMaterialCleared: () => false,
  };
};

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)!.join('\n')}\n-----END CERTIFICATE-----\n`;
};

const tlsIdentity = async (label: string) => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: label,
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  return {
    certificatePem,
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    fingerprint: createHash('sha256')
      .update(new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

const invokedOutput = async (
  paths: { readonly env: NodeJS.ProcessEnv },
  operationId: string,
  passphrase: string,
  input: Record<string, unknown> = {},
  extra: readonly string[] = [],
): Promise<Record<string, unknown>> => {
  const described = await run(['describe', operationId, '--login', '--automation'], {
    env: paths.env,
    stdin: secretStdin(`${passphrase}\n`),
  });
  expect(described.code, described.err).toBe(0);
  const contract = envelope(described.out).result.contract;
  if (typeof contract !== 'object' || contract === null) {
    throw new Error(`missing contract for ${operationId}`);
  }
  const fields = contract as Record<string, unknown>;
  const invoked = await run(
    [
      'invoke',
      operationId,
      '--login',
      '--automation',
      '--input',
      JSON.stringify(input),
      '--contract-version',
      String(fields.contractVersion),
      '--input-digest',
      String(fields.inputDigest),
      '--output-digest',
      String(fields.outputDigest),
      '--contract-digest',
      String(fields.contractDigest),
      ...extra,
    ],
    { env: paths.env, stdin: secretStdin(`${passphrase}\n`) },
  );
  expect(invoked.code, invoked.err).toBe(0);
  const output = envelope(invoked.out).result.output;
  if (typeof output !== 'object' || output === null)
    throw new Error(`missing ${operationId} output`);
  return output as Record<string, unknown>;
};

const assignedPendingIssuance = async (paths: {
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> => {
  const setup = await run(setupArgs(), {
    env: paths.env,
    stdin: secretStdin(`${strongPassphrase}\n`),
  });
  expect(setup.code, setup.err).toBe(0);
  const identity = `issuance-${randomBytes(16).toString('hex')}`;
  const created = await invokedOutput(
    paths,
    'authority.control-change.create',
    strongPassphrase,
    {
      idempotencyKey: identity,
      callerRequestId: identity,
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: 'reader',
        scopes: ['audit:read'],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    },
    ['--idempotency-key', identity, '--request-id', identity],
  );
  const request = created.request;
  if (
    typeof request !== 'object' ||
    request === null ||
    !('id' in request) ||
    typeof request.id !== 'string'
  ) {
    throw new Error(`missing created request in ${JSON.stringify(created)}`);
  }
  return request.id;
};

const refusingCompletionAsUnlock =
  (methods: string[] = []): NonNullable<IntegrationRuntime['ceremony']> =>
  async (endpoint, body) => {
    methods.push(body.method);
    if (body.method === 'identity.enrollment.complete') {
      return {
        method: body.method,
        payload: { kind: 'rejected', reason: 'matches-unlock-passphrase' },
      };
    }
    return openInstallationClient(endpoint).ceremony({
      method: CeremonyMethodSchema.parse(body.method),
      payload: body.payload,
    });
  };

const stoppedAfterRefusedSetup = async (paths: {
  readonly state: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> => {
  const refused = await run(setupArgs(), {
    env: paths.env,
    stdin: secretStdin(`${strongPassphrase}\n`),
    ceremony: refusingCompletionAsUnlock(),
  });
  if (refused.code !== 2) throw new Error(`setup was not refused: ${refused.out}${refused.err}`);
  const stopped = await run(['daemon', 'status'], { env: paths.env, stdin: new UnreadInput() });
  if (!stopped.out.includes('"runState":"stopped"')) {
    throw new Error(`setup left its daemon running: ${stopped.out}`);
  }
};

const wallClockAheadStates = new Set<string>();
launchDaemonsWithWallClockAhead(wallClockAheadStates);

const startDaemon = (env: NodeJS.ProcessEnv, stdin: SecretInputStream = new UnreadInput()) =>
  run(['daemon', 'start', '--unlock-secret-fd', unlockFd(), '--automation'], { env, stdin });

const startDaemonOverRemovedState = async (paths: {
  readonly config: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> => {
  recordCustody(paths.config);
  writeEnrollmentClient(paths.config, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_earlier_installation',
    receipt: { kind: 'enrolled' },
  });
  const started = await startDaemon(paths.env);
  expect(started.code, `${started.out}${started.err}`).toBe(0);
};

const systemHostIn = (
  root: string,
  options: {
    readonly service?: string;
    readonly onSealed?: (args: readonly string[], key: string) => void;
    readonly onCommand?: (line: string) => void;
  } = {},
): NonNullable<IntegrationRuntime['systemHost']> => {
  const superuser = (process.getuid?.() ?? 0) + 1;
  const run = join(root, 'run', 'stendar');
  mkdirSync(join(root, 'opt', 'stendar'), { recursive: true });
  return {
    systemdRuns: () => true,
    installed: () => true,
    uid: () => superuser,
    superuser,
    arch: 'x64',
    glibc: true,
    paths: {
      programDirectory: join(root, 'opt', 'stendar'),
      launcherDirectory: join(root, 'usr', 'local', 'bin'),
      configDirectory: join(root, 'config'),
      stateDirectory: join(root, 'state'),
      runtimeDirectory: run,
      socketPath: join(run, 'runtime.sock'),
      trustRecordPath: join(run, 'installation-trust.json'),
      unitPath: join(root, 'stendar.service'),
      lockMarkerPath: join(run, 'runtime-locked'),
      credentialDirectory: join(root, 'run', 'credstore'),
      encryptedCredentialDirectory: join(root, 'credstore.encrypted'),
    },
    computer: new SystemComputer({
      run: async (command, args, input) => {
        const line = [command, ...args].join(' ');
        options.onCommand?.(line);
        if (line === 'systemctl --version') return { code: 0, stdout: 'systemd 255 (255.4)\n' };
        if (line === 'systemctl is-active stendar.service') {
          return { code: 0, stdout: `${options.service ?? 'inactive'}\n` };
        }
        if (line === 'getent passwd stendar') {
          return { code: 0, stdout: 'stendar:x:991:991::/var/lib/stendar:/usr/sbin/nologin\n' };
        }
        if (line === 'getent group stendar-clients') {
          return { code: 0, stdout: 'stendar-clients:x:992:\n' };
        }
        if (command === 'systemd-creds' && args[0] === 'encrypt') {
          options.onSealed?.(args, input?.toString('utf8') ?? '');
          writeFileSync(args.at(-1) ?? '', 'sealed');
        }
        return { code: 0, stdout: '' };
      },
      chown: () => undefined,
    }),
    lockHelper,
    settleMilliseconds: 50,
  };
};

const holdAdmittedSetup = async (
  env: NodeJS.ProcessEnv,
  hold:
    | { readonly kind: 'login-prompt' }
    | { readonly kind: 'ceremony'; readonly method: string; readonly loginPassphrase: string }
    | {
        readonly kind: 'answer';
        readonly method: string;
        readonly loginPassphrase: string;
        readonly milliseconds: number;
      } = {
    kind: 'login-prompt',
  },
  unlock: string = unlockPassphrase,
) => {
  const setup = spawn(process.execPath, ['--import', 'tsx', harness], {
    cwd: daemonDirectory,
    env: {
      ...env,
      STENDAR_INTEGRATION_ARGV: JSON.stringify(spawnedSetupArgs()),
      ...(hold.kind === 'ceremony' ? { STENDAR_INTEGRATION_HOLD_CEREMONY: hold.method } : {}),
      ...(hold.kind === 'answer'
        ? {
            STENDAR_INTEGRATION_HOLD_ANSWER: hold.method,
            STENDAR_INTEGRATION_HOLD_MILLISECONDS: String(hold.milliseconds),
          }
        : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  sendUnlock(setup, unlock);
  if (hold.kind !== 'login-prompt') setup.stdin?.end(`${hold.loginPassphrase}\n`);
  const heldAt =
    hold.kind === 'ceremony'
      ? `${hold.method} held`
      : hold.kind === 'answer'
        ? `${hold.method} answer held`
        : 'Initial authority is';
  let err = '';
  let out = '';
  let noticeWaiting: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => {
    noticeWaiting = resolve;
  });
  setup.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  const exited = new Promise<{ readonly code: number | null; readonly signal: string | null }>(
    (resolve, reject) => {
      setup.once('error', reject);
      setup.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );
  await new Promise<void>((resolve, reject) => {
    setup.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
      if (err.includes(heldAt)) resolve();
      if (err.includes('Send the signal again to stop now.')) noticeWaiting();
    });
    void exited.then(() => reject(new Error(`setup exited before ${heldAt}: ${err}`)));
  });
  return {
    signal: async (signal: NodeJS.Signals, again?: NodeJS.Signals) => {
      const sent = Date.now();
      setup.kill(signal);
      if (again !== undefined) {
        await waiting;
        setup.kill(again);
      }
      const result = await exited;
      return { ...result, err, out, milliseconds: Date.now() - sent };
    },
  };
};

const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));

const ptyDriver = `
import json, os, pty, select, signal, sys, time
${pythonTerminalWaitsForInput}
spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec['cwd'])
    os.execv(spec['argv'][0], spec['argv'])
output = b''
step = 0
steps = spec['steps']
deadline = time.time() + spec['seconds']
while time.time() < deadline:
    prompted = step < len(steps) and steps[step]['after'].encode() in output
    ready, _, _ = select.select([fd], [], [], 0.005 if prompted else 0.1)
    if ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            break
        output += data
    if step < len(steps) and steps[step]['after'].encode() in output and waits_for_input(pid):
        if 'signal' in steps[step]:
            os.kill(pid, getattr(signal, steps[step]['signal']))
        else:
            os.write(fd, steps[step]['send'].encode() + b'\\r')
        output = output.replace(steps[step]['after'].encode(), b'<answered>', 1)
        step += 1
if time.time() >= deadline:
    os.kill(pid, signal.SIGKILL)
_, status = os.waitpid(pid, 0)
sys.stdout.write(json.dumps({'code': os.waitstatus_to_exitcode(status), 'answered': step, 'output': output.decode('utf-8', 'replace')}))
`;

type PtyStep =
  | { readonly after: string; readonly send: string }
  | { readonly after: string; readonly signal: 'SIGINT' | 'SIGHUP' };

const onTerminal = async (
  launch: {
    readonly cwd: string;
    readonly argv: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  },
  steps: readonly PtyStep[],
  passedDescriptor?: number,
): Promise<{ readonly code: number; readonly answered: number; readonly output: string }> => {
  const child = spawn(
    'python3',
    [
      '-I',
      '-c',
      ptyDriver,
      JSON.stringify({ cwd: launch.cwd, argv: launch.argv, steps, seconds: 150 }),
    ],
    {
      env: launch.env,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
        ...(passedDescriptor === undefined ? [] : [passedDescriptor]),
      ],
    },
  );
  let out = '';
  let err = '';
  assert(child.stdout !== null && child.stderr !== null);
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  if (out.length === 0) throw new Error(`pty driver failed: ${err}`);
  const parsed: unknown = JSON.parse(out);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('code' in parsed) ||
    typeof parsed.code !== 'number' ||
    !('answered' in parsed) ||
    typeof parsed.answered !== 'number' ||
    !('output' in parsed) ||
    typeof parsed.output !== 'string'
  ) {
    throw new Error(`unexpected pty driver result ${out}`);
  }
  return { code: parsed.code, answered: parsed.answered, output: parsed.output };
};

const cliOnTerminal = (
  paths: { readonly root: string; readonly env: NodeJS.ProcessEnv },
  args: readonly string[],
  steps: readonly PtyStep[],
  passedDescriptor?: number,
) =>
  onTerminal(
    {
      cwd: paths.root,
      argv: [process.execPath, builtCli, ...args],
      env: paths.env,
    },
    steps,
    passedDescriptor,
  );

const setupOnTerminal = (
  paths: { readonly root: string; readonly env: NodeJS.ProcessEnv },
  steps: readonly PtyStep[],
) => cliOnTerminal(paths, ['setup'], steps);

const trackedSetupOnTerminal = (
  paths: { readonly env: NodeJS.ProcessEnv },
  tracked: string,
  steps: readonly PtyStep[],
) =>
  onTerminal(
    {
      cwd: daemonDirectory,
      argv: [process.execPath, '--import', 'tsx', harness],
      env: {
        ...paths.env,
        STENDAR_INTEGRATION_ARGV: JSON.stringify(['setup']),
        STENDAR_INTEGRATION_TRACK_SECRET: tracked,
      },
    },
    steps,
  );

const interactiveSetup = (passphrase: string): readonly PtyStep[] => [
  { after: 'Route otherwise unmatched approvals to this human? [global/decline] ', send: 'global' },
  { after: 'Create recovery codes? [create/decline] ', send: 'decline' },
  { after: 'Unlock passphrase: ', send: unlockPassphrase },
  { after: 'Confirm unlock passphrase: ', send: unlockPassphrase },
  { after: 'Login passphrase: ', send: passphrase },
  { after: 'Confirm login passphrase: ', send: passphrase },
];

const descriptorFor = async (
  root: string,
  name: string,
  contents: string | readonly number[],
): Promise<string> => {
  const file = join(root, name);
  await writeFile(file, typeof contents === 'string' ? contents : Buffer.from(contents), {
    mode: 0o600,
  });
  return String(openSync(file, 'r'));
};

const recoveryCodesIn = (stderr: string): string[] =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => recoveryCodePattern.test(line));

const recordingCeremony =
  (methods: string[]): IntegrationRuntime['ceremony'] =>
  async (endpoint, body) => {
    methods.push(body.method);
    return openInstallationClient(endpoint).ceremony({
      method: CeremonyMethodSchema.parse(body.method),
      payload: body.payload,
    });
  };

const jsonField = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? new Map(Object.entries(value)).get(key) : undefined;

const setupAgain =
  'stendar setup --route global --recovery-codes decline --unlock-secret-fd <unlock fd> --automation';

const setupArgs = (extra: readonly string[] = []): string[] => [
  'setup',
  '--route',
  'global',
  '--recovery-codes',
  'decline',
  '--unlock-secret-fd',
  unlockFd(),
  '--automation',
  ...extra,
];

const spawnedSetupArgs = (): string[] => [
  'setup',
  '--route',
  'global',
  '--recovery-codes',
  'decline',
  '--unlock-secret-fd',
  '3',
  '--automation',
];

describe('setup and login ceremonies', () => {
  it('refuses interactive setup at the first choice prompt with the terminal rule, not advice to pipe a secret, when raw mode does not take effect', async () => {
    const paths = await layout();
    try {
      const stdin = new StuckTerminal();
      const refused = await run(['setup'], { env: paths.env, stdin, stdinIsTTY: true });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err.trim()).toBe(loginRefusalTexts.terminalRequired);
      expect(refused.err).not.toContain('--secret-fd');
      expect(stdin.reads).toBe(0);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('leaves no copy of a passphrase typed ahead in memory when setup refuses an answer the first choice prompt does not offer', async () => {
    const paths = await layout();
    const typedAhead = randomBytes(12).toString('hex');
    const stdin = new AnsweringTerminal([`glbal\r${typedAhead}\r${typedAhead}`]);
    const tracking = trackSecretAllocations(typedAhead);
    try {
      const refused = await run(['setup'], { env: paths.env, stdin, stdinIsTTY: true });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('Choose one of global or decline.');
      expect(tracking.counts().tracked).toBeGreaterThan(0);
      expect(tracking.counts().unwiped).toBe(0);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      tracking.stop();
      await release(paths);
    }
  });

  it('refuses non-interactive setup before admission when the choices are missing', async () => {
    const paths = await layout();
    try {
      const result = await run(['setup', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(result.code).toBe(2);
      expect(result.err).toContain('--route');
      await expect(readFile(join(paths.state, 'daemon-process.json'))).rejects.toThrow();
    } finally {
      await release(paths);
    }
  });

  it('enrolls one human, reports initialized, and does not enroll again', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      const daemonLog = await readFile(join(paths.state, 'daemon-stderr.log'), 'utf8').catch(
        () => '',
      );
      expect(setup.code, `${setup.err}\n${setup.out}\n${daemonLog}`).toBe(0);
      const receipt = envelope(setup.out).result;
      expect(receipt.kind).toBe('enrolled');
      expect(setup.err).toContain('approval_routing:manage');
      expect(setup.err).toContain('setup-authority-disclosure.v1');
      expect(setup.out).not.toContain(strongPassphrase);
      expect(setup.err).not.toContain(strongPassphrase);
      const status = await run(['status', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(status.code, status.err).toBe(0);
      expect(envelope(status.out).result).toMatchObject({
        enrollment: 'initialized',
        occupancyHeld: true,
      });
      const again = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(again.code, again.err).toBe(0);
      expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it.each([
    ['a release build records its version', 'release', '0.1.0-beta.7'],
    ['a development build records development', 'development', 'development'],
  ] as const)(
    'setup over fresh state replaces any earlier setup release record: %s',
    async (_build, kind, recorded) => {
      const paths = await layout();
      try {
        writeFileSync(
          setupReleaseRecordPath(paths.config),
          setupReleaseRecordText({ release: '0.1.0-beta.5', stateDirectory: paths.state }),
        );
        const setup = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
          release: {
            layout: { kind: 'source', root: paths.root },
            stamp:
              kind === 'release'
                ? { kind, version: recorded, commit: '0123456789abcdef0123456789abcdef01234567' }
                : { kind },
          },
        });

        expect(setup.code, setup.err).toBe(0);
        expect(readSetupReleaseRecord(paths.config)).toEqual({
          kind: 'recorded',
          release: recorded,
          stateDirectory: paths.state,
        });
      } finally {
        await release(paths);
      }
    },
    180_000,
  );

  it('setup over state that already holds a database keeps the setup release record of the build that set it up', async () => {
    const paths = await layout();
    const stamp = (version: string) => ({
      layout: { kind: 'source' as const, root: paths.root },
      stamp: {
        kind: 'release' as const,
        version,
        commit: '0123456789abcdef0123456789abcdef01234567',
      },
    });
    try {
      const first = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        release: stamp('0.1.0-beta.5'),
      });
      expect(first.code, first.err).toBe(0);
      const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
      expect(stopped.code, stopped.err).toBe(0);

      const second = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        release: stamp('0.1.0-beta.7'),
      });

      expect(second.code, second.err).toBe(0);
      expect(envelope(second.out).result).toEqual({ kind: 'initialized' });

      expect(readSetupReleaseRecord(paths.config)).toEqual({
        kind: 'recorded',
        release: '0.1.0-beta.5',
        stateDirectory: paths.state,
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('stops before it starts the daemon when it cannot check the state directory for a database, and names that directory', async () => {
    const paths = await layout();
    try {
      await rm(paths.state, { recursive: true });
      await symlink(paths.state, paths.state);

      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });

      expect(setup.code).toBe(3);
      expect(setup.err).toContain(
        `Setup could not check whether ${paths.state} holds Stendar's database (ELOOP).`,
      );
      expect(readSetupReleaseRecord(paths.config)).toEqual({ kind: 'absent' });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('stops before it starts the daemon when the setup release record cannot be written, and names the record', async () => {
    const paths = await layout();
    try {
      mkdirSync(join(setupReleaseRecordPath(paths.config), 'blocker'), { recursive: true });

      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });

      expect(setup.code).toBe(3);
      expect(setup.err).toContain(
        `The setup release record ${setupReleaseRecordPath(paths.config)} could not be written`,
      );
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      expect(existsSync(join(paths.state, 'product.sqlite'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('reports a live daemon as running when its run record says it failed to start under an earlier boot', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const recordPath = join(paths.state, 'daemon-process.json');
      const recorded: unknown = JSON.parse(await readFile(recordPath, 'utf8'));
      if (typeof recorded !== 'object' || recorded === null) throw new Error('no run record');
      await writeFile(
        recordPath,
        `${JSON.stringify({
          ...recorded,
          boot: { kind: 'known', id: '00000000-0000-4000-8000-000000000000' },
          end: { kind: 'failed_to_start', reason: 'untyped' },
        })}\n`,
      );

      const status = await run(['daemon', 'status'], {
        env: paths.env,
        stdin: secretStdin(''),
      });

      expect(status.code, status.err).toBe(0);
      expect(JSON.parse(status.out)).toEqual({
        kind: 'daemon-status',
        runState: 'running',
        bootIdentity: 'known',
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('shows recovery codes once and leaves them out of the receipt cache', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result.recoveryCodes).toEqual({ kind: 'created', count: 8 });
      const codes = recoveryCodesIn(setup.err);
      expect(codes).toHaveLength(8);
      const stored = await readFile(join(paths.config, 'enrollment-receipt.json'), 'utf8');
      expect(stored).not.toContain(strongPassphrase);
      for (const code of codes) {
        expect(setup.out).not.toContain(code);
        expect(stored).not.toContain(code);
      }
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('admits a launched daemon on an inherited socket without parent secrets', async () => {
    const paths = await layout();
    const env = {
      ...paths.env,
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      NODE_AUTH_TOKEN: 'npm-token',
      STENDAR_LOCAL_RUNTIME_TOKEN: 'daemon-token',
    };
    try {
      const setup = await run(setupArgs(), {
        env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      const daemonLog = await readFile(join(paths.state, 'daemon-stderr.log'), 'utf8').catch(
        () => '',
      );
      expect(setup.code, `${setup.err}\n${daemonLog}`).toBe(0);
      expect(daemonLog).toContain('inherited enrollment admission admitted');
      const parsed: unknown = JSON.parse(
        await readFile(join(paths.state, 'daemon-process.json'), 'utf8'),
      );
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('pid' in parsed) ||
        typeof parsed.pid !== 'number'
      ) {
        throw new Error('daemon process record is missing a pid');
      }
      const pid: number = parsed.pid;
      const environ = await readFile(`/proc/${pid}/environ`);
      expect(environ.includes(Buffer.from('AWS_SECRET_ACCESS_KEY='))).toBe(false);
      expect(environ.includes(Buffer.from('NODE_AUTH_TOKEN='))).toBe(false);
      expect(environ.includes(Buffer.from('STENDAR_PASSPHRASE='))).toBe(false);
      expect(environ.includes(Buffer.from('STENDAR_LOCAL_RUNTIME_TOKEN='))).toBe(false);
      expect(environ.includes(Buffer.from(strongPassphrase))).toBe(false);
      expect(environ.includes(Buffer.from('STENDAR_LOCAL_RUNTIME_STATE_DIR='))).toBe(true);
      const command = await readFile(`/proc/${pid}/cmdline`);
      expect(command.includes(Buffer.from(strongPassphrase))).toBe(false);
      await expect(readlink(`/proc/${pid}/fd/0`)).resolves.toBe('/dev/null');
      const socketInodes = (
        await Promise.all(
          (
            await readdir(`/proc/${pid}/fd`)
          ).map((descriptor) => readlink(`/proc/${pid}/fd/${descriptor}`).catch(() => '')),
        )
      )
        .filter((link) => link.startsWith('socket:['))
        .map((link) => link.slice('socket:['.length, -1));
      const tcp = `${await readTcpTable('/proc/net/tcp')}\n${await readTcpTable('/proc/net/tcp6')}`;
      for (const inode of socketInodes) {
        const listedOnTcp = tcp
          .split('\n')
          .some((line) => line.trim().split(/\s+/u).at(-1) === inode);
        expect(listedOnTcp).toBe(false);
      }
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('keeps the setup daemon running after SIGHUP to the setup process group', async () => {
    const paths = await layout();
    try {
      const setup = spawn(process.execPath, ['--import', 'tsx', harness], {
        cwd: daemonDirectory,
        env: {
          ...paths.env,
          STENDAR_INTEGRATION_ARGV: JSON.stringify(spawnedSetupArgs()),
        },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      });
      const leader = setup.pid === undefined ? undefined : recordProcess(setup.pid);
      sendUnlock(setup);
      let setupOut = '';
      let setupErr = '';
      setup.stdout?.on('data', (chunk: Buffer) => {
        setupOut += chunk.toString('utf8');
      });
      setup.stderr?.on('data', (chunk: Buffer) => {
        setupErr += chunk.toString('utf8');
      });
      setup.stdin?.write(`${strongPassphrase}\n`);
      setup.stdin?.end();
      const setupCode = await new Promise<number>((resolve, reject) => {
        setup.once('error', reject);
        setup.once('exit', (code) => resolve(code ?? 1));
      });
      expect(setupCode, `${setupErr}\n${setupOut}`).toBe(0);
      expect(envelope(setupOut).result.kind).toBe('enrolled');
      if (leader === undefined) throw new Error('setup process started without a pid');
      signalProcessGroup(leader, 'SIGHUP');
      await afterHangUpSettles();
      const parsed: unknown = JSON.parse(
        await readFile(join(paths.state, 'daemon-process.json'), 'utf8'),
      );
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('pid' in parsed) ||
        typeof parsed.pid !== 'number'
      ) {
        throw new Error('daemon process record is missing a pid');
      }
      const daemonPid = parsed.pid;
      expect(processRunning(daemonPid)).toBe(true);
      const status = await run(['status', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(status.code, status.err).toBe(0);
      expect(envelope(status.out).result).toMatchObject({ enrollment: 'initialized' });
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
      expect(envelope(loggedIn.out).result.kind).toBe('capabilities');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('records one global route when setup accepts otherwise unmatched approvals', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result.route).toMatchObject({
        kind: 'created',
        selectorKey: 'global',
      });
      const routes = await invokedOutput(paths, 'authority.routes.list', strongPassphrase);
      expect(routes.kind).toBe('listed');
      expect(routes.routes).toHaveLength(1);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses daemon start before setup, names stendar setup, and reads no unlock passphrase', async () => {
    const paths = await layout();
    try {
      const stdin = new UnreadInput();
      const started = await run(['daemon', 'start', '--automation'], { env: paths.env, stdin });
      expect(started.code, started.err).toBe(2);
      expect(envelope(started.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'not_set_up',
      });
      expect(started.err).toContain('Run `stendar setup`.');
      expect(stdin.reads).toBe(0);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      expect(existsSync(join(paths.config, 'installation-trust.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  interface PlantedRecord {
    readonly path: string;
    readonly attemptId: string;
  }
  const recordWithReceipt =
    (receipt: unknown) =>
    ({ path, attemptId }: PlantedRecord): Promise<void> =>
      writeFile(path, JSON.stringify({ version: 'enrollment-client.v1', attemptId, receipt }));
  const unreadableRecordStep = (path: string): string =>
    `The enrollment record ${path} cannot be read. Repair or remove it, then run \`stendar setup\`.`;
  const notSetUpStep = (): string => 'This installation is not set up. Run `stendar setup`.';
  const overlongHumanId = `human_${'x'.repeat(123)}`;
  const humanIdNotRestoredStep = `Setup could not restore the enrolled human ID, so commands that log in refuse. Run \`stendar daemon stop\`, then \`${setupAgain}\` again.`;
  const humanIdUnverifiedStep = `The enrollment record's human ID is unverified. Setup kept it, but the daemon did not confirm it. If commands that log in are refused, run \`stendar daemon stop\`, then \`${setupAgain}\` again.`;
  const malformedEnrollmentRecords: ReadonlyArray<
    readonly [string, (record: PlantedRecord) => Promise<void>, (path: string) => string]
  > = [
    ['text that is not JSON', ({ path }) => writeFile(path, '{'), unreadableRecordStep],
    [
      'a record with an unknown version',
      ({ path, attemptId }) =>
        writeFile(
          path,
          JSON.stringify({
            version: 'enrollment-client.v0',
            attemptId,
            receipt: { kind: 'enrolled' },
          }),
        ),
      unreadableRecordStep,
    ],
    ['a directory', ({ path }) => mkdir(path), unreadableRecordStep],
    [
      'a record with an empty attempt ID',
      ({ path }) =>
        writeFile(
          path,
          JSON.stringify({
            version: 'enrollment-client.v1',
            attemptId: '',
            receipt: { kind: 'enrolled' },
          }),
        ),
      unreadableRecordStep,
    ],
    [
      'a record whose attempt ID is a number',
      ({ path }) =>
        writeFile(
          path,
          JSON.stringify({
            version: 'enrollment-client.v1',
            attemptId: 7,
            receipt: { kind: 'enrolled' },
          }),
        ),
      unreadableRecordStep,
    ],
    ['a null receipt', recordWithReceipt(null), notSetUpStep],
    ['an empty receipt', recordWithReceipt({}), notSetUpStep],
    ['a receipt of another kind', recordWithReceipt({ kind: 'pending' }), notSetUpStep],
    ['a receipt that is a string', recordWithReceipt('enrolled'), notSetUpStep],
  ];

  it.each(malformedEnrollmentRecords)(
    'refuses daemon start when the enrollment record is %s, and reads no unlock passphrase',
    async (_shape, plant, nextStep) => {
      const paths = await layout();
      try {
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await plant({ path: recordPath, attemptId: randomBytes(16).toString('hex') });
        const stdin = new UnreadInput();
        const started = await startDaemon(paths.env, stdin);
        expect(started.code, started.err).toBe(2);
        expect(envelope(started.out).result).toMatchObject({
          kind: 'command-failed',
          code: 'not_set_up',
        });
        expect(started.err).toContain(nextStep(recordPath));
        expect(stdin.reads).toBe(0);
        expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
        expect(existsSync(join(paths.state, 'protected-secrets.enc.json'))).toBe(false);
      } finally {
        await release(paths);
      }
    },
  );

  const enrolledAndStopped = async (paths: { readonly env: NodeJS.ProcessEnv }): Promise<void> => {
    const enrolled = await run(setupArgs(), {
      env: paths.env,
      stdin: secretStdin(`${strongPassphrase}\n`),
    });
    expect(enrolled.code, enrolled.err).toBe(0);
    const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
    expect(stopped.code, stopped.err).toBe(0);
  };
  const loginCommands: readonly (readonly string[])[] = [
    ['status'],
    ['credential', 'list'],
    ['requests', 'list'],
    ['routes', 'list'],
    ['audit', 'verify'],
    ['capabilities', '--login'],
    ['describe', 'lifecycle.status', '--login'],
  ];
  const expectLoginCommandsSucceed = async (paths: {
    readonly env: NodeJS.ProcessEnv;
  }): Promise<void> => {
    for (const command of loginCommands) {
      const result = await run([...command, '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(result.code, `${command.join(' ')}: ${result.out}${result.err}`).toBe(0);
    }
  };
  const expectLoginCommandsRefuse = async (paths: {
    readonly env: NodeJS.ProcessEnv;
  }): Promise<void> => {
    for (const command of loginCommands) {
      const unread = new UnreadInput();
      const unavailable = await run([...command, '--automation'], {
        env: paths.env,
        stdin: unread,
      });
      expect(unavailable.code, `${command.join(' ')}: ${unavailable.out}${unavailable.err}`).toBe(
        2,
      );
      expect(unavailable.err).toContain('enrolled human unavailable');
      expect(unread.reads, command.join(' ')).toBe(0);
    }
  };

  it('accepts every login command right after a daemon restart on the same boot', async () => {
    const paths = await layout();
    try {
      await enrolledAndStopped(paths);
      const restarted = await startDaemon(paths.env);
      expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
      await expectLoginCommandsSucceed(paths);
    } finally {
      await release(paths);
    }
  }, 120_000);

  it('refuses a login command with CLOCK_UNCERTAIN after a daemon restart on the same boot when the wall clock moved while the daemon was down', async () => {
    const paths = await layout();
    try {
      await enrolledAndStopped(paths);
      wallClockAheadStates.add(paths.state);
      const restarted = await startDaemon(paths.env);
      expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
      const status = await run(['status', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(status.code, `${status.out}${status.err}`).toBe(2);
      expect(envelope(status.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'CLOCK_UNCERTAIN',
      });
      expect(status.err).toMatch(/Retry in \d+ seconds?\./u);
    } finally {
      await release(paths);
    }
  }, 120_000);
  const storedRecord = async (path: string): Promise<Record<string, unknown>> => {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`unexpected enrollment record ${JSON.stringify(parsed)}`);
    }
    return parsed as Record<string, unknown>;
  };
  const damagedEnrollmentRecords: ReadonlyArray<
    readonly [string, (record: PlantedRecord) => Promise<void>]
  > = [
    ['removed', ({ path }) => rm(path)],
    ['text that is not JSON', ({ path }) => writeFile(path, '{')],
    ['a record whose receipt is null', recordWithReceipt(null)],
    ['a record with an attempt ID and no receipt', recordWithReceipt(undefined)],
  ];

  const withoutAttemptId = ({
    attemptId: _dropped,
    ...kept
  }: Record<string, unknown>): Record<string, unknown> => kept;
  const repairableEnrollmentRecords: ReadonlyArray<{
    readonly fault: string;
    readonly unreadable: boolean;
    readonly plant: (enrolled: Record<string, unknown>) => Record<string, unknown>;
    readonly repaired: (enrolled: Record<string, unknown>) => Record<string, unknown>;
  }> = [
    {
      fault: 'an attempt ID that is a number',
      unreadable: true,
      plant: (enrolled) => ({ ...enrolled, attemptId: 7 }),
      repaired: withoutAttemptId,
    },
    {
      fault: 'an empty attempt ID',
      unreadable: true,
      plant: (enrolled) => ({ ...enrolled, attemptId: '' }),
      repaired: withoutAttemptId,
    },
    {
      fault: 'an unknown version',
      unreadable: true,
      plant: (enrolled) => ({ ...enrolled, version: 'enrollment-client.v2' }),
      repaired: (enrolled) => enrolled,
    },
    {
      fault: 'an attempt ID that is a number and a human ID that names another human',
      unreadable: true,
      plant: (enrolled) => ({ ...enrolled, humanId: 'human_planted', attemptId: 7 }),
      repaired: withoutAttemptId,
    },
    {
      fault: 'an attempt ID that is a number and a receipt that names another human',
      unreadable: true,
      plant: (enrolled) => ({
        ...enrolled,
        attemptId: 7,
        receipt: { ...(enrolled.receipt as Record<string, unknown>), humanId: 'human_planted' },
      }),
      repaired: (enrolled) => ({ ...withoutAttemptId(enrolled), receipt: { kind: 'enrolled' } }),
    },
    {
      fault: 'a completed receipt and no human ID',
      unreadable: false,
      plant: ({ humanId: _dropped, ...kept }) => kept,
      repaired: (enrolled) => enrolled,
    },
  ];

  describe('when the running daemon of an enrolled installation reports a state other than initialized', () => {
    let installation: Awaited<ReturnType<typeof layout>> | undefined;
    let intact = '';
    const enrolledInstallation = (): Awaited<ReturnType<typeof layout>> => {
      if (installation === undefined) throw new Error('the enrolled installation is not ready');
      return installation;
    };
    beforeAll(async () => {
      installation = await layout();
      await enrolledAndStopped(installation);
      intact = await readFile(join(installation.config, 'enrollment-receipt.json'), 'utf8');
    }, 300_000);
    afterAll(async () => {
      if (installation !== undefined) await release(installation);
    }, 120_000);

    const answeringBegin =
      (payload: unknown): NonNullable<IntegrationRuntime['ceremony']> =>
      async (endpoint, body) =>
        body.method === 'identity.enrollment.begin'
          ? { method: 'identity.enrollment.begin', payload }
          : openInstallationClient(endpoint).ceremony({
              method: CeremonyMethodSchema.parse(body.method),
              payload: body.payload,
            });
    const unfinishedReplies: ReadonlyArray<readonly [string, unknown]> = [
      ['enrollment_pending', { kind: 'enrollment_pending' }],
      ['recovery_required', { kind: 'recovery_required' }],
      ['uninitialized', { kind: 'uninitialized' }],
      ['an empty object', {}],
      ['null', null],
      ['initialized in another letter case', { kind: 'Initialized' }],
    ];
    const plantedRecords: ReadonlyArray<readonly [string, string | undefined]> = [
      ['absent', undefined],
      [
        'an attempt ID and no receipt',
        JSON.stringify({ version: 'enrollment-client.v1', attemptId: `enr_${'a'.repeat(32)}` }),
      ],
    ];
    const rows = plantedRecords.flatMap(([record, planted]) =>
      unfinishedReplies.map(([reply, payload]) => [record, reply, planted, payload] as const),
    );

    it.each(rows)(
      'leaves a record that is %s unchanged when enrollment begin answers %s, and daemon start still refuses',
      async (_record, _reply, planted, payload) => {
        const paths = enrolledInstallation();
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await writeFile(recordPath, intact);
        const started = await startDaemon(paths.env);
        expect(started.code, `${started.out}${started.err}`).toBe(0);
        await rm(recordPath);
        if (planted !== undefined) await writeFile(recordPath, planted);

        const stdin = new UnreadInput();
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin,
          ceremony: answeringBegin(payload),
        });
        expect(again.code, again.err).toBe(2);
        expect(stdin.reads).toBe(0);
        expect(await readFile(recordPath, 'utf8').catch(() => undefined)).toBe(planted);
        const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
        expect(stopped.code, stopped.err).toBe(0);
        const refused = await startDaemon(paths.env);
        expect(refused.code, refused.err).toBe(2);
        expect(envelope(refused.out).result).toMatchObject({ code: 'not_set_up' });
      },
      120_000,
    );
  });

  describe('when setup runs against the running daemon of an enrolled installation, which cannot supply the human ID', () => {
    let installation: Awaited<ReturnType<typeof layout>> | undefined;
    let intact: Record<string, unknown> = {};
    const enrolledInstallation = (): Awaited<ReturnType<typeof layout>> => {
      if (installation === undefined) throw new Error('the enrolled installation is not ready');
      return installation;
    };
    beforeAll(async () => {
      installation = await layout();
      await enrolledAndStopped(installation);
      intact = await storedRecord(join(installation.config, 'enrollment-receipt.json'));
    }, 300_000);
    afterAll(async () => {
      if (installation !== undefined) await release(installation);
    }, 120_000);

    const runningRows: ReadonlyArray<{
      readonly record: string;
      readonly plant: (enrolled: Record<string, unknown>) => Record<string, unknown>;
      readonly repaired: (enrolled: Record<string, unknown>) => Record<string, unknown>;
      readonly step: string | undefined;
    }> = [
      {
        record:
          'a readable record with a completed receipt and a top-level human ID of another human',
        plant: (enrolled) => ({ ...enrolled, humanId: 'human_planted' }),
        repaired: (enrolled) => ({ ...enrolled, humanId: 'human_planted' }),
        step: undefined,
      },
      {
        record:
          'an unreadable record with a completed receipt and a top-level human ID of another human',
        plant: (enrolled) => ({ ...enrolled, humanId: 'human_planted', attemptId: 7 }),
        repaired: ({ attemptId: _dropped, ...kept }) => ({ ...kept, humanId: 'human_planted' }),
        step: humanIdUnverifiedStep,
      },
      {
        record: 'a readable record with a human ID and no receipt',
        plant: ({ version, humanId }) => ({ version, humanId }),
        repaired: ({ version, humanId }) => ({ version, humanId, receipt: { kind: 'enrolled' } }),
        step: humanIdUnverifiedStep,
      },
      {
        record: 'an unreadable record with a control-character human ID and a completed receipt',
        plant: (enrolled) => ({ ...enrolled, humanId: 'human\u0007x', attemptId: 7 }),
        repaired: ({ attemptId: _dropped, humanId: _rejected, ...kept }) => kept,
        step: humanIdNotRestoredStep,
      },
      {
        record: 'a readable record with a 129-character human ID and a completed receipt',
        plant: (enrolled) => ({ ...enrolled, humanId: overlongHumanId }),
        repaired: ({ humanId: _rejected, ...kept }) => kept,
        step: humanIdNotRestoredStep,
      },
      {
        record: 'an attempt ID and no receipt',
        plant: ({ version, attemptId }) => ({ version, attemptId }),
        repaired: ({ version, attemptId }) => ({
          version,
          attemptId,
          receipt: { kind: 'enrolled' },
        }),
        step: humanIdNotRestoredStep,
      },
    ];

    it.each([
      ['a control character', 'human\u0007x'],
      ['129 characters', overlongHumanId],
    ] as const)(
      'refuses every command that logs in with exit 2 and enrolled human unavailable, before any passphrase read, both before and after setup drops a human ID with %s from the readable record',
      async (_shape, humanId) => {
        const paths = enrolledInstallation();
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await writeFile(recordPath, JSON.stringify(intact));
        const started = await startDaemon(paths.env);
        expect(started.code, `${started.out}${started.err}`).toBe(0);
        try {
          await writeFile(recordPath, JSON.stringify({ ...intact, humanId }));
          await expectLoginCommandsRefuse(paths);
          const again = await run(setupArgs(), { env: paths.env, stdin: new UnreadInput() });
          expect(again.code, again.err).toBe(0);
          expect(again.err).toContain(humanIdNotRestoredStep);
          expect(again.err).not.toContain(humanIdUnverifiedStep);
          expect((await storedRecord(recordPath)).humanId).toBeUndefined();
          await expectLoginCommandsRefuse(paths);
        } finally {
          const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
          expect(stopped.code, stopped.err).toBe(0);
        }
      },
      120_000,
    );

    it.each(runningRows)(
      'keeps a completed receipt and every field that parses and that the daemon accepts, and names the next step only when the human ID is missing or unverified, when the record is $record',
      async ({ plant, repaired, step }) => {
        const paths = enrolledInstallation();
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await writeFile(recordPath, JSON.stringify(intact));
        const started = await startDaemon(paths.env);
        expect(started.code, `${started.out}${started.err}`).toBe(0);
        try {
          await writeFile(recordPath, JSON.stringify(plant(intact)));
          const again = await run(setupArgs(), { env: paths.env, stdin: new UnreadInput() });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
          expect(await storedRecord(recordPath)).toEqual(repaired(intact));
          for (const next of [humanIdNotRestoredStep, humanIdUnverifiedStep]) {
            if (next === step) expect(again.err).toContain(next);
            else expect(again.err).not.toContain(next);
          }
        } finally {
          const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
          expect(stopped.code, stopped.err).toBe(0);
        }
      },
      120_000,
    );
  });

  it('refuses daemon start after a refused setup until a setup enrolls, and reads no unlock passphrase', async () => {
    const paths = await layout();
    try {
      await stoppedAfterRefusedSetup(paths);
      expect(existsSync(join(paths.config, 'enrollment-receipt.json'))).toBe(true);
      const stdin = new UnreadInput();
      const started = await run(['daemon', 'start', '--automation'], { env: paths.env, stdin });
      expect(started.code, started.err).toBe(2);
      expect(envelope(started.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'not_set_up',
      });
      expect(started.err).toContain('Run `stendar setup`.');
      expect(stdin.reads).toBe(0);
      const status = await run(['daemon', 'status'], { env: paths.env, stdin: new UnreadInput() });
      expect(status.out).toContain('"runState":"stopped"');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('prompts for the passphrase after enrollment and reports the clock state', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const status = await run(['status'], {
        env: paths.env,
        stdin: new TtySecretInput(strongPassphrase),
        stdinIsTTY: true,
      });
      expect(status.code, status.err).toBe(0);
      expect(status.err).toContain('Login passphrase: ');
      expect(envelope(status.out).result).toMatchObject({
        enrollment: 'initialized',
        clock: matching.stringMatching(/^(trusted|clock_uncertain)$/u),
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('reports an unreachable daemon without launching one', async () => {
    const paths = await layout();
    try {
      const status = await run(['status', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(status.code, status.err).not.toBe(0);
      expect(status.err).toContain('runtime socket is unavailable');
      expect(status.out).not.toContain(strongPassphrase);
      expect(status.err).not.toContain(strongPassphrase);
      await expect(readFile(join(paths.state, 'daemon-process.json'))).rejects.toThrow();
    } finally {
      await release(paths);
    }
  });

  it('refuses status when the enrollment record is unreadable', async () => {
    const paths = await layout();
    try {
      await writeFile(join(paths.config, 'enrollment-receipt.json'), '{');
      const status = await run(['status', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(status.code, status.err).toBe(2);
      expect(status.err).toContain('enrollment record cannot be read');
      expect(status.out).not.toContain(strongPassphrase);
      expect(status.err).not.toContain(strongPassphrase);
      await expect(readFile(join(paths.state, 'daemon-process.json'))).rejects.toThrow();
    } finally {
      await release(paths);
    }
  });

  it('stops the daemon it started when SIGINT arrives before admission answers', async () => {
    const paths = await layout();
    try {
      await stoppedAfterRefusedSetup(paths);
      const recordPath = join(paths.state, 'daemon-process.json');
      const pidOf = async (): Promise<unknown> => {
        const parsed: unknown = JSON.parse(await readFile(recordPath, 'utf8'));
        return typeof parsed === 'object' && parsed !== null && 'pid' in parsed
          ? parsed.pid
          : undefined;
      };
      const refusedPid = await pidOf();
      const setup = spawn(process.execPath, ['--import', 'tsx', harness], {
        cwd: daemonDirectory,
        env: { ...paths.env, STENDAR_INTEGRATION_ARGV: JSON.stringify(spawnedSetupArgs()) },
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      });
      sendUnlock(setup);
      let err = '';
      setup.stderr?.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        setup.once('error', reject);
        setup.once('exit', (code) => resolve(code));
      });
      let spawnedPid: unknown = refusedPid;
      await vi.waitFor(
        async () => {
          spawnedPid = await pidOf();
          expect(spawnedPid).not.toBe(refusedPid);
        },
        { timeout: 60_000, interval: 50 },
      );
      expect(err).not.toContain('Initial authority is');
      setup.kill('SIGINT');
      expect(await exited).toBe(130);
      expect(err).not.toContain('Initial authority is');
      expect(typeof spawnedPid).toBe('number');
      expect(processRunning(Number(spawnedPid))).toBe(false);
      const status = await run(['daemon', 'status'], { env: paths.env, stdin: new UnreadInput() });
      expect(status.out).not.toContain('"runState":"running"');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'leaves no copy of the unlock passphrase in memory when %s arrives while a first setup waits for the login passphrase',
    async (signal, status) => {
      const paths = await layout();
      try {
        const unlock = randomBytes(24).toString('hex');
        const holder = await holdAdmittedSetup(
          { ...paths.env, STENDAR_INTEGRATION_TRACK_SECRET: unlock },
          { kind: 'login-prompt' },
          unlock,
        );
        const ended = await holder.signal(signal);
        expect({ code: ended.code, signal: ended.signal }, ended.err).toEqual({
          code: status,
          signal: null,
        });
        const copies = trackedCopies(ended.err);
        expect(copies?.tracked, ended.err).toBeGreaterThan(0);
        expect(copies?.unwiped, ended.err).toBe(0);
        expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      } finally {
        await release(paths);
      }
    },
    120_000,
  );

  it('refuses a setup passphrase file holding the bytes 61 FF 62 with invalid-unicode before completion, and the next setup enrolls at once', async () => {
    const paths = await layout();
    try {
      const methods: string[] = [];
      const refused = await run(
        [
          ...setupArgs(),
          '--secret-fd',
          await descriptorFor(paths.root, 'invalid.passphrase', [0x61, 0xff, 0x62]),
        ],
        { env: paths.env, stdin: new UnreadInput(), ceremony: recordingCeremony(methods) },
      );
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('invalid-secret: invalid-unicode');
      expect(methods).not.toContain('identity.enrollment.complete');
      const again = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(again.code, again.err).toBe(0);
      expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
    } finally {
      await release(paths);
    }
  }, 180_000);

  const rerunSetup = `Run \`${setupAgain}\` again with a different login passphrase.`;

  it.each([
    { input: 'an ended input', stdin: '', reason: 'empty', typed: [] },
    {
      input: 'a passphrase holding a NUL byte',
      stdin: 'stendar-setup-left\u0000stendar-setup-right\n',
      reason: 'nul',
      typed: ['stendar-setup-left', 'stendar-setup-right'],
    },
  ])(
    'refuses $input as the first login passphrase with a typed invalid-secret: $reason before completion, prints none of it, and the next setup enrolls at once',
    async ({ stdin, reason, typed }) => {
      const paths = await layout();
      try {
        const methods: string[] = [];
        const refused = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(stdin),
          ceremony: recordingCeremony(methods),
        });
        expect(refused.code, refused.err).toBe(2);
        expect(envelope(refused.out).result).toEqual({
          kind: 'command-failed',
          code: 'REJECTED',
          message: `invalid-secret: ${reason}. ${rerunSetup}`,
        });
        expect(refused.err).not.toMatch(/^\s+at /mu);
        expect(methods).not.toContain('identity.enrollment.complete');
        for (const part of typed) {
          expect(refused.out).not.toContain(part);
          expect(refused.err).not.toContain(part);
        }
        const status = await run(['daemon', 'status'], {
          env: paths.env,
          stdin: new UnreadInput(),
        });
        expect(status.out).not.toContain('"runState":"running"');
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(again.code, again.err).toBe(0);
        expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
      } finally {
        await release(paths);
      }
    },
    180_000,
  );

  it('logs in from a file holding the bytes 61 FF as the human enrolled with the passphrase a\\uFFFD', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          ...setupArgs(),
          '--secret-fd',
          await descriptorFor(paths.root, 'enrolled.passphrase', [0x61, 0xef, 0xbf, 0xbd]),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result).toMatchObject({ kind: 'enrolled' });
      const loggedIn = await run(
        [
          'capabilities',
          '--login',
          '--automation',
          '--secret-fd',
          await descriptorFor(paths.root, 'login.passphrase', [0x61, 0xff]),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(loggedIn.code, loggedIn.err).toBe(0);
      expect(envelope(loggedIn.out).result.kind).toBe('capabilities');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses a recovery replacement file holding the bytes 61 FF 62 with invalid-unicode and leaves the recovery code usable', async () => {
    const paths = await layout();
    const replacement = 'stendar-recovered-passphrase';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const refused = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'refused.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'refused.passphrase', [0x61, 0xff, 0x62]),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('invalid-secret: invalid-unicode');
      const recovered = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'recovered.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'recovered.passphrase', `${replacement}\n`),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${replacement}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('reads the recovery replacement passphrase and its confirmation at the terminal when no replacement descriptor is given', async () => {
    const paths = await layout();
    const replacement = 'stendar-terminal-recovered-passphrase';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const recovered = await run(
        ['recover', '--code-fd', await descriptorFor(paths.root, 'terminal.code', `${code}\n`)],
        {
          env: paths.env,
          stdin: new AnsweringTerminal([replacement, replacement]),
          stdinIsTTY: true,
        },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      expect(recovered.err).toContain('Login passphrase: \nConfirm login passphrase: \n');
      expect(recovered.err).not.toContain(replacement);
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${replacement}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('asks for a recovery code and then for the replacement passphrase twice when stendar recover runs at a terminal with no options', async () => {
    const paths = await layout();
    const replacement = 'stendar-prompted-recovered-passphrase';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const recovered = await run(['recover'], {
        env: paths.env,
        stdin: new AnsweringTerminal([code, replacement, replacement]),
        stdinIsTTY: true,
      });
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      expect(recovered.err).toContain(
        'Recovery code: \nLogin passphrase: \nConfirm login passphrase: \n',
      );
      for (const typed of [code, replacement]) {
        expect(`${recovered.err}${recovered.out}`).not.toContain(typed);
      }
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${replacement}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
      const reused = await run(['recover'], {
        env: { ...paths.env, CLAUDECODE: '1' },
        stdin: new AnsweringTerminal([code, strongPassphrase, strongPassphrase]),
        stdinIsTTY: true,
      });
      expect(reused.code, reused.err).toBe(2);
      expect(reused.err).toContain(
        `${markerNotice}\nRecovery code: \nLogin passphrase: \nConfirm login passphrase: \n`,
      );
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('reads a piped recovery replacement once with the automation flag when no replacement descriptor is given', async () => {
    const paths = await layout();
    const replacement = 'stendar-piped-recovered-passphrase';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const recovered = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'piped.code', `${code}\n`),
        ],
        { env: paths.env, stdin: secretStdin(`${replacement}\n`) },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${replacement}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses a recovery replacement typed twice at the terminal when the entries differ and leaves the recovery code usable', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const refused = await run(
        ['recover', '--code-fd', await descriptorFor(paths.root, 'mismatch.code', `${code}\n`)],
        {
          env: paths.env,
          stdin: new AnsweringTerminal(['stendar-first-replacement', 'stendar-other-replacement']),
          stdinIsTTY: true,
        },
      );
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The login passphrase entries did not match.');
      const recovered = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'after.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'after.passphrase', 'stendar-after-mismatch-pass\n'),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses a recovery replacement over the read limit or on an unreadable descriptor and leaves the recovery code usable', async () => {
    const paths = await layout();
    const replacement = 'stendar-recovered-passphrase';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const tooLong = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'long.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'long.passphrase', 'a'.repeat(8193)),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(tooLong.code, tooLong.err).toBe(2);
      expect(tooLong.err).toContain('too-long');
      const unreadable = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'unreadable.code', `${code}\n`),
          '--replacement-fd',
          '97',
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(unreadable.code, unreadable.err).toBe(2);
      expect(unreadable.err).toContain('The replacement descriptor could not be read.');
      expect(unreadable.err).not.toContain('--secret-fd');
      const recovered = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'recovered.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'recovered.passphrase', `${replacement}\n`),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${replacement}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('derives the same secret from a file holding a passphrase and CRLF on the stdin, descriptor, and recovery paths', async () => {
    const paths = await layout();
    const crlfFile = 'stendar-recovered-passphrase\r\n';
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(0);
      const [code] = recoveryCodesIn(setup.err);
      if (code === undefined) throw new Error('setup showed no recovery code');
      const recovered = await run(
        [
          'recover',
          '--automation',
          '--code-fd',
          await descriptorFor(paths.root, 'recovery.code', `${code}\n`),
          '--replacement-fd',
          await descriptorFor(paths.root, 'replacement.passphrase', crlfFile),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(recovered.code, `${recovered.err}\n${recovered.out}`).toBe(0);
      const fromStdin = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(crlfFile),
      });
      expect(fromStdin.code, fromStdin.err).toBe(0);
      const fromDescriptor = await run(
        [
          'capabilities',
          '--login',
          '--automation',
          '--secret-fd',
          await descriptorFor(paths.root, 'login.passphrase', crlfFile),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(fromDescriptor.code, fromDescriptor.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('reports the refusal and leaves the attempt to expire when the cancel cannot be delivered', async () => {
    const paths = await layout();
    try {
      const methods: string[] = [];
      const refusing = refusingCompletionAsUnlock(methods);
      const refused = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        ceremony: async (endpoint, body) => {
          if (body.method === 'identity.enrollment.cancel') {
            methods.push(body.method);
            throw new Error('cancel transport failed');
          }
          return refusing(endpoint, body);
        },
      });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(refused.err).not.toContain('cancel transport failed');
      expect(methods).toContain('identity.enrollment.cancel');
      const again = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(again.code, again.err).toBe(2);
      expect(again.err).toContain('already pending');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('asks the route and recovery choices on a terminal before requesting admission', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['all']),
        stdinIsTTY: true,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Route otherwise unmatched approvals');
      expect(setup.err).toContain('Choose one of global or decline.');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('writes no setup release record when the route choice is not one of the answers the prompt shows', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['all']),
        stdinIsTTY: true,
      });

      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Choose one of global or decline.');
      expect(existsSync(join(paths.config, 'setup-release.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('refuses a route choice longer than every answer the prompt shows, ends the prompt line, and requests no admission', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['everyone']),
        stdinIsTTY: true,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toBe(
        `Route otherwise unmatched approvals to this human? [global/decline] everyon\n${unshownAnswerText}\n`,
      );
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('refuses a route choice that starts with a tab the prompt cannot show, ends the prompt line, and requests no admission', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['\tglobal']),
        stdinIsTTY: true,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toBe(
        `Route otherwise unmatched approvals to this human? [global/decline] \n${unshownAnswerText}\n`,
      );
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('forgets a two-byte character that backspace erased before the route choice, and never shows it', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['\u00e9\u007fall']),
        stdinIsTTY: true,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toBe(
        'Route otherwise unmatched approvals to this human? [global/decline] all\nChoose one of global or decline.\n',
      );
    } finally {
      await release(paths);
    }
  });

  it('takes a route choice typed after its prompt appeared when the process stalled on entering raw mode', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new StallingAnsweringTerminal(['all']),
        stdinIsTTY: true,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Choose one of global or decline.');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('does not take a route choice typed before its prompt appeared, and gives up after the fixed wait before requesting admission', async () => {
    const paths = await layout();
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['global', 'decline'], 'ahead-of-prompt'),
        stdinIsTTY: true,
      });
      await vi.advanceTimersByTimeAsync(terminalPromptWaitMilliseconds + drainLimitMilliseconds);
      vi.useRealTimers();
      const setup = await pending;
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Route otherwise unmatched approvals');
      expect(setup.err).not.toContain('Create recovery codes?');
      expect(setup.err).toContain(loginRefusalTexts.terminalTimeout);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      vi.useRealTimers();
      await release(paths);
    }
  });

  it('refuses the route choice without showing it, before requesting admission, when stdin is a terminal but stderr is piped', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['global', 'decline']),
        stdinIsTTY: true,
        stderrIsTTY: false,
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).not.toContain('Route otherwise unmatched approvals');
      expect(setup.err).toContain(choiceNotOnTerminal);
      expect(setup.err).not.toContain('terms');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('refuses the route choice without showing it, before requesting admission, when the terminal is too small for the prompt and its answer', async () => {
    const paths = await layout();
    try {
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['global', 'decline']),
        stdinIsTTY: true,
        stderrSize: { rows: 1, columns: 20 },
      });
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).not.toContain('Route otherwise unmatched approvals');
      expect(setup.err).toContain(choiceTooSmall);
      expect(setup.err).not.toContain('terms');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('gives up on the route choice prompt that receives no input after the fixed wait, before requesting admission', async () => {
    const paths = await layout();
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const pending = run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal([]),
        stdinIsTTY: true,
      });
      await vi.advanceTimersByTimeAsync(terminalPromptWaitMilliseconds + drainLimitMilliseconds);
      vi.useRealTimers();
      const setup = await pending;
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Route otherwise unmatched approvals');
      expect(setup.err).toContain(loginRefusalTexts.terminalTimeout);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      vi.useRealTimers();
      await release(paths);
    }
  });

  it('asks for the unlock source on a system install, and takes Enter as unattended start with a sealed key', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-setup-unlock-source-'));
    const sealed: { readonly args: readonly string[]; readonly key: string }[] = [];
    const systemHost = systemHostIn(root, {
      onSealed: (args, key) => {
        sealed.push({ args, key });
      },
    });
    try {
      const setup = await run(['setup', '--system'], {
        env: { HOME: join(root, 'home') },
        stdin: new AnsweringTerminal(['', 'neither']),
        stdinIsTTY: true,
        systemHost,
      });

      expect(setup.err).toContain(
        'After a restart, start Stendar unattended with a systemd-creds unlock key, or wait for the unlock passphrase at the terminal? [unattended/passphrase] (Enter for unattended) ',
      );
      expect(setup.err).toContain('Choose one of global or decline.');
      expect(sealed).toHaveLength(1);
      expect(sealed[0]?.key).toMatch(/^[0-9a-f]{64}$/u);
      expect(sealed[0]?.args.join(' ')).not.toContain(sealed[0]?.key ?? 'unset');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to start a daemon on a state directory that holds a database when no record in the fresh config ties it to this install, and names the directory', async () => {
    const paths = await layout();
    try {
      await writeFile(join(paths.state, 'product.sqlite'), '');

      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });

      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain(`Move ${paths.state} aside, or restore the config directory`);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      expect(existsSync(join(paths.config, 'setup-release.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('refuses before it asks where to route approvals when the state directory holds a database that no record in the fresh config ties to this install', async () => {
    const paths = await layout();
    try {
      await writeFile(join(paths.state, 'product.sqlite'), '');

      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['global', 'decline']),
        stdinIsTTY: true,
      });

      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain(`Move ${paths.state} aside, or restore the config directory`);
      expect(setup.err).not.toContain('Route otherwise unmatched approvals');
      expect(existsSync(join(paths.config, 'setup-release.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('rejects an unknown route choice before admission', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        ['setup', '--route', 'everywhere', '--recovery-codes', 'decline', '--automation'],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(2);
      expect(setup.err).toContain('Setup choices are invalid.');
      await expect(readFile(join(paths.state, 'daemon-process.json'))).rejects.toThrow();
    } finally {
      await release(paths);
    }
  });

  it('records no global route when setup declines otherwise unmatched approvals', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'decline',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result.route).toEqual({ kind: 'declined' });
      expect(setup.err).not.toContain('Recovery codes, shown once:');
      const routes = await invokedOutput(paths, 'authority.routes.list', strongPassphrase);
      expect(routes.routes).toEqual([]);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('routes set global --primary self creates the global route for the enrolled human after setup declined one', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'decline',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(setup.code, setup.err).toBe(0);
      const self = await invokedOutput(paths, 'identity.self.read', strongPassphrase);
      const principal = self.principal;
      if (typeof principal !== 'object' || principal === null || !('principalId' in principal)) {
        throw new Error(`missing enrolled principal in ${JSON.stringify(self)}`);
      }
      const humanId = principal.principalId;
      const set = await run(['routes', 'set', 'global', '--primary', 'self', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(set.code, `${set.out}${set.err}`).toBe(0);
      expect(JSON.parse(set.out)).toEqual({ kind: 'replaced', selectorKey: 'global', revision: 1 });
      const listed = await run(['routes', 'list', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(listed.code, listed.err).toBe(0);
      expect(JSON.parse(listed.out)).toMatchObject({
        kind: 'listed',
        routes: [
          {
            selector: { kind: 'global' },
            revision: 1,
            primaryHumanId: humanId,
            fallback: { kind: 'none' },
            broken: false,
          },
        ],
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('routes set global --primary self replaces the global route that setup created with its next revision', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const set = await run(['routes', 'set', 'global', '--primary', 'self', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(set.code, `${set.out}${set.err}`).toBe(0);
      expect(JSON.parse(set.out)).toEqual({ kind: 'replaced', selectorKey: 'global', revision: 2 });
      const listed = await run(['routes', 'list', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(listed.code, listed.err).toBe(0);
      expect(JSON.parse(listed.out)).toMatchObject({
        kind: 'listed',
        routes: [{ selector: { kind: 'global' }, revision: 2 }],
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('requests decide --accept of an issuance refuses before deciding when stderr is not a terminal and no output descriptor is given', async () => {
    const paths = await layout();
    try {
      const requestId = await assignedPendingIssuance(paths);
      const decided = await run(['requests', 'decide', requestId, '--accept', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(decided.code, decided.err).toBe(2);
      expect(decided.err).toContain('--output-fd');
      expect(`${decided.out}${decided.err}`).not.toContain('stendar_credential_');
      const shown = await run(['requests', 'show', requestId, '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(shown.code, shown.err).toBe(0);
      expect(JSON.parse(shown.out)).toMatchObject({ request: { id: requestId, state: 'pending' } });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('requests decide --accept --output-fd shows the terms at a terminal and writes the issued secret only to that descriptor', async () => {
    const paths = await layout();
    const secretPath = join(paths.root, 'issued-secret');
    try {
      const requestId = await assignedPendingIssuance(paths);
      const descriptor = openSync(secretPath, 'w', 0o600);
      let decided: Awaited<ReturnType<typeof cliOnTerminal>>;
      try {
        decided = await cliOnTerminal(
          paths,
          ['requests', 'decide', requestId, '--accept', '--output-fd', '3'],
          [
            { after: 'Login passphrase: ', send: strongPassphrase },
            { after: 'Accept this request? Type yes to continue: ', send: 'yes' },
          ],
          descriptor,
        );
      } finally {
        closeSync(descriptor);
      }
      expect(decided.code, decided.output).toBe(0);
      expect(decided.answered).toBe(2);
      expect(decided.output).toContain(
        'Proposed credential\r\nPrincipal: agent\r\nName: "reader"\r\n',
      );
      expect(await readFile(secretPath, 'utf8')).toMatch(
        /^stendar_credential_ncr_[0-9a-f]{32}_\S+\n$/u,
      );
      expect(decided.output).not.toContain('stendar_credential_');
      expect(decided.output).toMatch(
        /^kind: +decided\r\n(?:(?!kind:).+\r\n)*?outcome: +accepted\r$/mu,
      );
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('credential issue without --expires-in stores creation time plus 90 days on the request and issues the credential with exactly that date', async () => {
    const paths = await layout();
    const secretPath = join(paths.root, 'issued-secret');
    const ninetyDays = 90 * 86_400_000;
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const descriptor = openSync(secretPath, 'w', 0o600);
      const before = Date.now();
      let issued: Awaited<ReturnType<typeof run>>;
      try {
        issued = await run(
          [
            'credential',
            'issue',
            '--kind',
            'agent',
            '--name',
            'Default lifetime reader',
            '--scope',
            'audit:read',
            '--output-fd',
            String(descriptor),
            '--automation',
          ],
          { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
        );
      } finally {
        closeSync(descriptor);
      }
      const after = Date.now();
      expect(issued.code, `${issued.out}${issued.err}`).toBe(0);
      const result: unknown = JSON.parse(issued.out);
      expect(result).toMatchObject({ kind: 'credential-issued' });
      const credentialId = jsonField(result, 'credentialId');
      const requestId = jsonField(result, 'requestId');
      if (typeof credentialId !== 'string' || typeof requestId !== 'string') {
        throw new Error(`missing issued identifiers in ${issued.out}`);
      }
      const shown = await run(['requests', 'show', requestId, '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(shown.code, shown.err).toBe(0);
      const stored: unknown = JSON.parse(shown.out);
      expect(stored).toMatchObject({
        request: { id: requestId, state: 'accepted', proposal: { kind: 'issue_credential' } },
      });
      const storedExpiry = jsonField(
        jsonField(jsonField(stored, 'request'), 'proposal'),
        'expiresAt',
      );
      if (typeof storedExpiry !== 'string') {
        throw new Error(`missing stored expiry in ${shown.out}`);
      }
      expect(Date.parse(storedExpiry)).toBeGreaterThanOrEqual(before + ninetyDays);
      expect(Date.parse(storedExpiry)).toBeLessThanOrEqual(after + ninetyDays);
      const listed = await run(['credential', 'list', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(listed.code, listed.err).toBe(0);
      expect(JSON.parse(listed.out)).toMatchObject({
        kind: 'credentials',
        credentials: [{ id: credentialId, expiresAt: storedExpiry }],
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('credential revoke prints an invocation rejection inside an envelope whose request ID is the one the runtime traced', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const revoked = await run(['credential', 'revoke', 'not-a-credential-id', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(revoked.code, revoked.err).toBe(2);
      const printed = envelope(revoked.out);
      expect(printed.result).toMatchObject({
        kind: 'invocation-rejected',
        trace: { requestId: printed.requestId },
      });
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('enrolls from descriptors with a short login passphrase and a short unlock passphrase, then logs in with the short login passphrase', async () => {
    const paths = await layout();
    try {
      const setup = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          unlockFd('unlock-short'),
          '--automation',
          '--secret-fd',
          await descriptorFor(paths.root, 'short.passphrase', 'too-short'),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result).toMatchObject({ kind: 'enrolled' });
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin('too-short\n'),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('stops before the passphrase when the trust record does not match the daemon certificate', async () => {
    const paths = await layout();
    const trusted = await tlsIdentity('trusted-installation');
    const presented = await tlsIdentity('presented-installation');
    const received: Buffer[] = [];
    let tls: TlsServer | undefined;
    try {
      await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(paths.config, 'installation-trust.json'),
        JSON.stringify({
          certificatePem: trusted.certificatePem,
          generation: 1,
          publicKeyFingerprint: trusted.fingerprint,
        }),
      );
      tls = createTlsServer(
        {
          key: presented.privateKeyPem,
          cert: presented.certificatePem,
          ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        },
        (socket) => {
          socket.on('data', (chunk: Buffer) => {
            received.push(chunk);
          });
        },
      );
      await new Promise<void>((resolve) => {
        tls?.listen(paths.socketPath, () => resolve());
      });
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      const recorded = Buffer.concat(received).toString('utf8');
      expect(setup.code, setup.err).toBe(4);
      expect(setup.err).toContain('INSTALLATION_IDENTITY_MISMATCH');
      expect(recorded).not.toContain('identity.enrollment.complete');
      expect(recorded).not.toContain(strongPassphrase);
      expect(setup.out).not.toContain(strongPassphrase);
    } finally {
      tls?.close();
      await release(paths);
    }
  });

  it('checks the daemon certificate before the interactive setup passphrase prompt', async () => {
    const paths = await layout();
    const trusted = await tlsIdentity('trusted-installation');
    const presented = await tlsIdentity('presented-installation');
    const received: Buffer[] = [];
    let tls: TlsServer | undefined;
    try {
      await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(paths.config, 'installation-trust.json'),
        JSON.stringify({
          certificatePem: trusted.certificatePem,
          generation: 1,
          publicKeyFingerprint: trusted.fingerprint,
        }),
      );
      tls = createTlsServer(
        {
          key: presented.privateKeyPem,
          cert: presented.certificatePem,
          ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        },
        (socket) => {
          socket.on('error', () => undefined);
          socket.on('data', (chunk: Buffer) => {
            received.push(chunk);
          });
        },
      );
      tls.on('error', () => undefined);
      await new Promise<void>((resolve) => {
        tls?.listen(paths.socketPath, () => resolve());
      });
      const setup = await run(['setup'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['global', 'decline', strongPassphrase, strongPassphrase]),
        stdinIsTTY: true,
      });
      const recorded = Buffer.concat(received).toString('utf8');
      expect(setup.code, setup.err).toBe(4);
      expect(setup.err).toContain('INSTALLATION_IDENTITY_MISMATCH');
      expect(setup.err).not.toContain('Login passphrase:');
      expect(recorded).not.toContain(strongPassphrase);
      expect(recorded).not.toContain('identity.enrollment.cancel');
      expect(setup.out).not.toContain(strongPassphrase);
    } finally {
      tls?.close();
      await release(paths);
    }
  });

  it('checks the daemon certificate before interactive status prompts', async () => {
    const paths = await layout();
    const trusted = await tlsIdentity('trusted-installation');
    const presented = await tlsIdentity('presented-installation');
    const received: Buffer[] = [];
    let tls: TlsServer | undefined;
    try {
      await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(paths.config, 'installation-trust.json'),
        JSON.stringify({
          certificatePem: trusted.certificatePem,
          generation: 1,
          publicKeyFingerprint: trusted.fingerprint,
        }),
      );
      tls = createTlsServer(
        {
          key: presented.privateKeyPem,
          cert: presented.certificatePem,
          ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        },
        (socket) => {
          socket.on('error', () => undefined);
          socket.on('data', (chunk: Buffer) => {
            received.push(chunk);
          });
        },
      );
      tls.on('error', () => undefined);
      await new Promise<void>((resolve) => {
        tls?.listen(paths.socketPath, () => resolve());
      });
      const status = await run(['status'], {
        env: paths.env,
        stdin: new TtySecretInput(strongPassphrase),
        stdinIsTTY: true,
      });
      const recorded = Buffer.concat(received).toString('utf8');
      expect(status.code, status.err).toBe(4);
      expect(status.err).toContain('INSTALLATION_IDENTITY_MISMATCH');
      expect(status.err).not.toContain('Login passphrase:');
      expect(recorded).not.toContain('identity.authentication.complete');
      expect(recorded).not.toContain(strongPassphrase);
      expect(status.out).not.toContain(strongPassphrase);
    } finally {
      tls?.close();
      await release(paths);
    }
  });

  it('checks the daemon certificate before interactive login prompts', async () => {
    const paths = await layout();
    const trusted = await tlsIdentity('trusted-installation');
    const presented = await tlsIdentity('presented-installation');
    const received: Buffer[] = [];
    let tls: TlsServer | undefined;
    try {
      await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(paths.config, 'installation-trust.json'),
        JSON.stringify({
          certificatePem: trusted.certificatePem,
          generation: 1,
          publicKeyFingerprint: trusted.fingerprint,
        }),
      );
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'enr_certificate_check',
        humanId: 'human_certificate_check',
      });
      tls = createTlsServer(
        {
          key: presented.privateKeyPem,
          cert: presented.certificatePem,
          ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        },
        (socket) => {
          socket.on('error', () => undefined);
          socket.on('data', (chunk: Buffer) => {
            received.push(chunk);
          });
        },
      );
      tls.on('error', () => undefined);
      await new Promise<void>((resolve) => {
        tls?.listen(paths.socketPath, () => resolve());
      });
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: new TtySecretInput(strongPassphrase),
        stdinIsTTY: true,
      });
      const recorded = Buffer.concat(received).toString('utf8');
      expect(loggedIn.code, loggedIn.err).toBe(4);
      expect(loggedIn.err).toContain('INSTALLATION_IDENTITY_MISMATCH');
      expect(loggedIn.err).not.toContain('Login passphrase:');
      expect(recorded).not.toContain('identity.authentication.complete');
      expect(recorded).not.toContain(strongPassphrase);
      expect(loggedIn.out).not.toContain(strongPassphrase);
    } finally {
      tls?.close();
      await release(paths);
    }
  });

  it('prints the committed receipt after a lost completion and mints no session', async () => {
    const paths = await layout();
    const key = heldKey();
    const methods: string[] = [];
    const callCeremony = async (
      endpoint: Parameters<NonNullable<IntegrationRuntime['ceremony']>>[0],
      body: Parameters<NonNullable<IntegrationRuntime['ceremony']>>[1],
    ) => {
      if (
        body.method !== 'identity.enrollment.begin' &&
        body.method !== 'identity.enrollment.complete' &&
        body.method !== 'identity.enrollment.receipt'
      ) {
        throw new Error(`unexpected ceremony method ${body.method}`);
      }
      return openInstallationClient(endpoint).ceremony({
        method: body.method,
        payload: body.payload,
      });
    };
    const ceremony: NonNullable<IntegrationRuntime['ceremony']> = async (endpoint, body) => {
      const result = await callCeremony(endpoint, body);
      methods.push(result.method);
      if (result.method === 'identity.enrollment.complete') throw new Error('lost response');
      return result;
    };
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        sessionKey: key,
        ceremony,
      });
      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result.kind).toBe('enrolled');
      expect(methods).toContain('identity.enrollment.receipt');
      expect(methods).not.toContain('identity.authentication.begin');
      expect(setup.out).not.toMatch(/hse_[0-9a-f]{32}/u);
      const laterMethods: string[] = [];
      const laterKey = heldKey();
      const receipt = await run(['setup', '--receipt', '--automation'], {
        env: paths.env,
        stdin: secretStdin(''),
        sessionKey: laterKey,
        ceremony: async (endpoint, body) => {
          const result = await callCeremony(endpoint, body);
          laterMethods.push(result.method);
          return result;
        },
      });
      expect(receipt.code, receipt.err).toBe(0);
      expect(envelope(receipt.out).result).toEqual({ kind: 'none' });
      expect(laterMethods).toEqual(['identity.enrollment.receipt']);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('reports a completion that committed while both its answer and the receipt read were lost as outcome-unknown, and a second setup answers Already initialized', async () => {
    const paths = await layout();
    try {
      const lost = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        sessionKey: heldKey(),
        ceremony: async (endpoint, body) => {
          const result = await openInstallationClient(endpoint).ceremony(body);
          if (
            body.method === 'identity.enrollment.complete' ||
            body.method === 'identity.enrollment.receipt'
          ) {
            throw new ClientProtocolError({
              status: 500,
              code: 'MALFORMED_RESPONSE',
              message: 'protocol listener failed to produce a response',
              origin: 'daemon',
            });
          }
          return result;
        },
      });

      expect(lost.code, lost.err).toBe(6);
      expect(envelope(lost.out).result).toMatchObject({
        kind: 'outcome-unknown',
        code: 'MALFORMED_RESPONSE',
        operationId: 'identity.enrollment.complete',
      });

      const again = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(again.code, again.err).toBe(0);
      expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
      expect(again.err).toContain('Already initialized.');
    } finally {
      await release(paths);
    }
  }, 300_000);

  it.each(lostAnswers)(
    'refuses to report success when the answer to a completion that created recovery codes is lost after it committed with $code, names stendar recovery-codes replace, and that replace then logs in and shows a new set',
    async (lostAnswer) => {
      const paths = await layout();
      const methods: string[] = [];
      const unseen =
        'Enrollment completed, but the recovery codes it created were in the lost answer, so replace them with: stendar recovery-codes replace. Those codes were never shown, and the set stays active until you replace it.';
      try {
        const lost = await run(
          [
            'setup',
            '--route',
            'global',
            '--recovery-codes',
            'create',
            '--unlock-secret-fd',
            unlockFd(),
            '--automation',
          ],
          {
            env: paths.env,
            stdin: secretStdin(`${strongPassphrase}\n`),
            sessionKey: heldKey(),
            ceremony: async (endpoint, body) => {
              const result = await openInstallationClient(endpoint).ceremony(body);
              methods.push(result.method);
              if (body.method === 'identity.enrollment.complete') throw lostAnswerError(lostAnswer);
              return result;
            },
          },
        );

        expect(lost.code, lost.err).toBe(2);
        expect(envelope(lost.out).result).toEqual({
          kind: 'command-failed',
          code: 'recovery_codes_not_shown',
          message: unseen,
        });
        expect(methods).toContain('identity.enrollment.receipt');
        expect(lost.err).toContain(unseen);
        expect(lost.err).not.toContain('Enrolled.');
        expect(recoveryCodesIn(lost.err)).toEqual([]);

        const replaced = await run(['recovery-codes', 'replace', '--automation'], {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(replaced.code, replaced.err).toBe(0);
        expect(JSON.parse(replaced.out)).toEqual({
          kind: 'recovery-codes-replaced',
          count: 8,
          version: 2,
        });
        expect(recoveryCodesIn(replaced.err)).toHaveLength(8);
      } finally {
        await release(paths);
      }
    },
    300_000,
  );

  it('still says once that the recovery codes were never shown, names the enrollment record that could not be written, and keeps the enrolled daemon, when the answer to a completion that created recovery codes is lost and the record cannot be written', async () => {
    const paths = await layout();
    const recordPath = join(paths.config, 'enrollment-receipt.json');
    const unseen =
      'Enrollment completed, but the recovery codes it created were in the lost answer, so replace them with: stendar recovery-codes replace. Those codes were never shown, and the set stays active until you replace it.';
    const unwritable = `The enrollment record ${recordPath} could not be written (EISDIR). Repair or remove it, then run \`stendar setup --route global --recovery-codes create --unlock-secret-fd <unlock fd> --automation\` again.`;
    try {
      const lost = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'create',
          '--unlock-secret-fd',
          unlockFd(),
          '--automation',
        ],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
          sessionKey: heldKey(),
          ceremony: async (endpoint, body) => {
            const result = await openInstallationClient(endpoint).ceremony(body);
            if (body.method === 'identity.enrollment.complete') {
              await rm(recordPath, { force: true });
              await mkdir(recordPath);
              throw lostAnswerError(connectionLostAnswer);
            }
            return result;
          },
        },
      );

      expect(lost.code, lost.err).toBe(2);
      expect(envelope(lost.out).result).toEqual({
        kind: 'command-failed',
        code: 'enrollment_record_unwritable',
        message: `${unwritable} ${unseen}`,
      });
      expect(lost.err.split(unseen)).toHaveLength(2);
      expect(lost.err).toContain(unwritable);
      expect(lost.err).not.toContain('Enrolled.');
      expect(recoveryCodesIn(lost.err)).toEqual([]);
      const running = await run(['daemon', 'status'], {
        env: paths.env,
        stdin: new UnreadInput(),
      });
      expect(running.out).toContain('"runState":"running"');
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('keeps a human session inside the login process and gives a second process nothing to reuse', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const loggedIn = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(loggedIn.code, loggedIn.err).toBe(0);
      expect(envelope(loggedIn.out).result.kind).toBe('capabilities');
      const stored = await readFile(join(paths.config, 'enrollment-receipt.json'), 'utf8');
      expect(stored).not.toContain('PRIVATE KEY');
      expect(stored).not.toContain(strongPassphrase);
      const child = spawn(process.execPath, ['--import', 'tsx', harness], {
        cwd: daemonDirectory,
        env: {
          ...paths.env,
          STENDAR_INTEGRATION_ARGV: JSON.stringify(['capabilities']),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let childOut = '';
      let childErr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        childOut += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        childErr += chunk.toString('utf8');
      });
      child.stdin?.end();
      const childCode = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code) => resolve(code ?? 1));
      });
      expect(childCode, `${childErr}\n${childOut}`).not.toBe(0);
      expect(childOut).not.toContain('"kind":"capabilities"');
    } finally {
      await release(paths);
    }
  }, 180_000);

  describe.concurrent('when a later daemon starts over the same installation', () => {
    it.each(damagedEnrollmentRecords)(
      'rewrites the enrollment record of an enrolled installation that is %s with the human ID the spawned daemon reports, so daemon start and every login command run again',
      async (_damage, damage) => {
        const paths = await layout();
        try {
          const recordPath = join(paths.config, 'enrollment-receipt.json');
          await enrolledAndStopped(paths);
          const enrolled = await storedRecord(recordPath);
          await damage({ path: recordPath, attemptId: randomBytes(16).toString('hex') });
          const refused = await startDaemon(paths.env);
          expect(refused.code, refused.err).toBe(2);

          const stdin = new UnreadInput();
          const again = await run(setupArgs(), { env: paths.env, stdin });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
          expect(stdin.reads).toBe(0);
          expect(again.err).not.toContain(humanIdNotRestoredStep);
          expect(again.err).not.toContain(humanIdUnverifiedStep);
          expect((await storedRecord(recordPath)).humanId).toBe(enrolled.humanId);
          await expectLoginCommandsSucceed(paths);
          const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
          expect(stopped.code, stopped.err).toBe(0);

          const restarted = await startDaemon(paths.env);
          expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
        } finally {
          await release(paths);
        }
      },
      300_000,
    );

    it.each(repairableEnrollmentRecords)(
      'keeps every field that still parses, and takes the human ID from the spawned daemon, when setup repairs a record with $fault',
      async ({ unreadable, plant, repaired }) => {
        const paths = await layout();
        try {
          const recordPath = join(paths.config, 'enrollment-receipt.json');
          await enrolledAndStopped(paths);
          const enrolled = await storedRecord(recordPath);
          expect(enrolled).toMatchObject({
            humanId: matching.any(String),
            receipt: { kind: 'enrolled', humanId: enrolled.humanId },
          });
          await writeFile(recordPath, JSON.stringify(plant(enrolled)));
          if (unreadable) {
            const refused = await startDaemon(paths.env);
            expect(refused.code, refused.err).toBe(2);
          }

          const again = await run(setupArgs(), { env: paths.env, stdin: new UnreadInput() });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
          expect(again.err).not.toContain(humanIdUnverifiedStep);
          expect(await storedRecord(recordPath)).toEqual(repaired(enrolled));
          await expectLoginCommandsSucceed(paths);
          const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
          expect(stopped.code, stopped.err).toBe(0);

          const restarted = await startDaemon(paths.env);
          expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
        } finally {
          await release(paths);
        }
      },
      300_000,
    );

    it('rewrites a removed enrollment record without a human ID when setup runs against the running daemon of an enrolled installation, and a setup after daemon stop restores it', async () => {
      const paths = await layout();
      try {
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await enrolledAndStopped(paths);
        const started = await startDaemon(paths.env);
        expect(started.code, `${started.out}${started.err}`).toBe(0);
        const enrolled = await storedRecord(recordPath);
        await rm(recordPath);

        const stdin = new UnreadInput();
        const again = await run(setupArgs(), { env: paths.env, stdin });
        expect(again.code, again.err).toBe(0);
        expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
        expect(stdin.reads).toBe(0);
        expect(again.err).toContain(humanIdNotRestoredStep);
        expect(await storedRecord(recordPath)).toEqual({
          version: 'enrollment-client.v1',
          receipt: { kind: 'enrolled' },
        });
        await expectLoginCommandsRefuse(paths);
        const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
        expect(stopped.code, stopped.err).toBe(0);

        const restarted = await startDaemon(paths.env);
        expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
        const restopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
        expect(restopped.code, restopped.err).toBe(0);
        const repaired = await run(setupArgs(), { env: paths.env, stdin: new UnreadInput() });
        expect(repaired.code, repaired.err).toBe(0);
        expect(repaired.err).not.toContain(humanIdNotRestoredStep);
        expect((await storedRecord(recordPath)).humanId).toBe(enrolled.humanId);
        await expectLoginCommandsSucceed(paths);
      } finally {
        await release(paths);
      }
    }, 300_000);

    it('refuses with enrollment_record_unwritable, names the record and its error, and keeps the enrolled daemon when setup cannot rewrite a record that is a directory', async () => {
      const paths = await layout();
      try {
        const recordPath = join(paths.config, 'enrollment-receipt.json');
        await enrolledAndStopped(paths);
        await rm(recordPath);
        await mkdir(recordPath);

        const again = await run(setupArgs(), { env: paths.env, stdin: new UnreadInput() });
        expect(again.code, again.err).toBe(2);
        expect(envelope(again.out).result).toMatchObject({
          kind: 'command-failed',
          code: 'enrollment_record_unwritable',
        });
        expect(again.err).toContain(
          `The enrollment record ${recordPath} could not be written (EISDIR). Repair or remove it, then run \`${setupAgain}\` again.`,
        );
        const running = await run(['daemon', 'status'], {
          env: paths.env,
          stdin: new UnreadInput(),
        });
        expect(running.out).toContain('"runState":"running"');
        const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
        expect(stopped.code, stopped.err).toBe(0);

        const refused = await startDaemon(paths.env);
        expect(refused.code, refused.err).toBe(2);
        expect(refused.err).toContain(unreadableRecordStep(recordPath));
      } finally {
        await release(paths);
      }
    }, 300_000);

    it('does not send a passphrase for an enrollment attempt that a killed process still holds', async () => {
      const paths = await layout();
      try {
        await stoppedAfterRefusedSetup(paths);
        const holder = await holdAdmittedSetup(paths.env);
        expect((await holder.signal('SIGKILL')).signal).toBe('SIGKILL');
        const methods: string[] = [];
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
          ceremony: async (endpoint, body) => {
            methods.push(body.method);
            return openInstallationClient(endpoint).ceremony({
              method: CeremonyMethodSchema.parse(body.method),
              payload: body.payload,
            });
          },
        });
        expect(again.code, again.err).toBe(2);
        expect(again.err).toContain('already pending');
        expect(methods).not.toContain('identity.enrollment.complete');
        expect(again.out).not.toContain(strongPassphrase);
        expect(again.err).not.toContain(strongPassphrase);
      } finally {
        await release(paths);
      }
    }, 300_000);

    it('finishes the enrollment it sent and prints it when SIGINT arrives before the daemon answers, then exits with 130', async () => {
      const paths = await layout();
      try {
        const holder = await holdAdmittedSetup(paths.env, {
          kind: 'answer',
          method: 'identity.enrollment.complete',
          loginPassphrase: strongPassphrase,
          milliseconds: 1_500,
        });
        const ended = await holder.signal('SIGINT');
        expect({ code: ended.code, signal: ended.signal }, ended.err).toEqual({
          code: 130,
          signal: null,
        });
        expect(envelope(ended.out).result).toMatchObject({ kind: 'enrolled' });
        expect(ended.err).toContain(waitingText('SIGINT'));
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
      } finally {
        await release(paths);
      }
    }, 240_000);

    it('reports the enrollment it sent as outcome unknown and exits with 143 once the cleanup limit passes without an answer', async () => {
      const paths = await layout();
      try {
        const holder = await holdAdmittedSetup(paths.env, {
          kind: 'answer',
          method: 'identity.enrollment.complete',
          loginPassphrase: strongPassphrase,
          milliseconds: 120_000,
        });
        const ended = await holder.signal('SIGTERM');
        expect({ code: ended.code, signal: ended.signal }, ended.err).toEqual({
          code: 143,
          signal: null,
        });
        expect(ended.milliseconds).toBeGreaterThanOrEqual(cleanupLimitMilliseconds);
        expect(envelope(ended.out).result).toMatchObject({
          kind: 'outcome-unknown',
          operationId: 'identity.enrollment.complete',
        });
        expect(ended.err).toContain(
          'Stendar did not get an answer to identity.enrollment.complete, so the change may still complete. Run stendar setup --route global --recovery-codes decline --unlock-secret-fd <unlock fd> --automation again to see whether it completed',
        );
        expect({
          results: ended.out.split('\n').filter((line) => line.includes('"outcome-unknown"'))
            .length,
          statements: ended.err.split('may still complete').length - 1,
        }).toEqual({ results: 1, statements: 1 });
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
      } finally {
        await release(paths);
      }
    }, 240_000);

    it('reports the enrollment it sent as outcome unknown at once when a second signal arrives before the answer', async () => {
      const paths = await layout();
      try {
        const holder = await holdAdmittedSetup(paths.env, {
          kind: 'answer',
          method: 'identity.enrollment.complete',
          loginPassphrase: strongPassphrase,
          milliseconds: 120_000,
        });
        const ended = await holder.signal('SIGINT', 'SIGINT');
        expect({ code: ended.code, signal: ended.signal }, ended.err).toEqual({
          code: 130,
          signal: null,
        });
        expect(ended.milliseconds).toBeLessThan(cleanupLimitMilliseconds);
        expect(ended.err).toContain(
          'Stendar did not get an answer to identity.enrollment.complete, so the change may still complete.',
        );
        expect({
          results: ended.out.split('\n').filter((line) => line.includes('"outcome-unknown"'))
            .length,
          statements: ended.err.split('may still complete').length - 1,
        }).toEqual({ results: 1, statements: 1 });
      } finally {
        await release(paths);
      }
    }, 240_000);

    it.each([
      ['SIGINT', 130],
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const)(
      'cancels the attempt and stops the daemon it started when %s arrives after admission, before the enrollment state is read',
      async (signal, status) => {
        const paths = await layout();
        try {
          const holder = await holdAdmittedSetup(paths.env, {
            kind: 'ceremony',
            method: 'identity.enrollment.begin',
            loginPassphrase: strongPassphrase,
          });
          const record: unknown = JSON.parse(
            await readFile(join(paths.state, 'daemon-process.json'), 'utf8'),
          );
          const daemonPid = Number(jsonField(record, 'pid'));
          expect(processRunning(daemonPid)).toBe(true);
          const ended = await holder.signal(signal);
          expect({ code: ended.code, signal: ended.signal }, ended.err).toEqual({
            code: status,
            signal: null,
          });
          expect(processRunning(daemonPid)).toBe(false);
          const again = await run(setupArgs(), {
            env: paths.env,
            stdin: secretStdin(`${strongPassphrase}\n`),
          });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
        } finally {
          await release(paths);
        }
      },
      240_000,
    );

    it('cancels the attempt after the daemon refuses the passphrase as the unlock passphrase so the next setup enrolls at once', async () => {
      const paths = await layout();
      try {
        const refused = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
          ceremony: refusingCompletionAsUnlock(),
        });
        expect(refused.code, refused.err).toBe(2);
        expect(refused.err).toContain(
          'The unlock passphrase must differ from the login passphrase.',
        );
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(again.code, again.err).toBe(0);
        expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
      } finally {
        await release(paths);
      }
    }, 300_000);

    it('refuses an ended login passphrase input with a typed invalid-secret: empty while setup completes a pending attempt, cancels the attempt, and stops the daemon it started', async () => {
      const paths = await layout();
      try {
        await stoppedAfterRefusedSetup(paths);
        const holder = await holdAdmittedSetup(paths.env);
        expect((await holder.signal('SIGKILL')).signal).toBe('SIGKILL');
        const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: new UnreadInput() });
        expect(stopped.code, stopped.err).toBe(0);
        const methods: string[] = [];
        const refused = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(''),
          ceremony: recordingCeremony(methods),
        });
        expect(refused.code, refused.err).toBe(2);
        expect(envelope(refused.out).result).toEqual({
          kind: 'command-failed',
          code: 'REJECTED',
          message: `invalid-secret: empty. ${rerunSetup}`,
        });
        expect(refused.err).toContain(`invalid-secret: empty. ${rerunSetup}`);
        expect(refused.err).not.toMatch(/^\s+at /mu);
        expect(methods).toContain('identity.enrollment.begin');
        expect(methods).not.toContain('identity.enrollment.complete');
        expect(methods).toContain('identity.enrollment.cancel');
        const status = await run(['daemon', 'status'], {
          env: paths.env,
          stdin: new UnreadInput(),
        });
        expect(status.out).toContain('"runState":"stopped"');
      } finally {
        await release(paths);
      }
    }, 300_000);

    it.each([
      ['SIGTERM', 143],
      ['SIGHUP', 129],
    ] as const)(
      'cancels the attempt and exits with the signal status when setup is terminated with %s after admission',
      async (signal, status) => {
        const paths = await layout();
        try {
          await stoppedAfterRefusedSetup(paths);
          const holder = await holdAdmittedSetup(paths.env);
          const ended = await holder.signal(signal);
          expect(ended.code, ended.err).toBe(status);
          const afterSignal = await run(['daemon', 'status'], {
            env: paths.env,
            stdin: new UnreadInput(),
          });
          expect(afterSignal.out).toContain('"runState":"stopped"');
          const again = await run(setupArgs(), {
            env: paths.env,
            stdin: secretStdin(`${strongPassphrase}\n`),
          });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
        } finally {
          await release(paths);
        }
      },
      360_000,
    );

    it.each([
      { recovery: 'decline', codes: undefined, lost: timedOutAnswer, also: '' },
      {
        recovery: 'decline',
        codes: undefined,
        lost: connectionLostAnswer,
        also: ', after a connection lost once the request was sent',
      },
      {
        recovery: 'create',
        lost: timedOutAnswer,
        also: ', and names stendar recovery-codes replace for the codes it created',
        codes:
          'If this enrollment completed, the recovery codes it created were in the lost answer, so replace them with: stendar recovery-codes replace.',
      },
    ] as const)(
      'reports a lost enrollment completion that left no receipt as outcome-unknown that may still complete, names stendar setup as the check$also, and exits 6',
      async ({ recovery, codes, lost: lostAnswer }) => {
        const paths = await layout();
        const methods: string[] = [];
        try {
          const lost = await run(
            [
              'setup',
              '--route',
              'global',
              '--recovery-codes',
              recovery,
              '--unlock-secret-fd',
              unlockFd(),
              '--automation',
            ],
            {
              env: paths.env,
              stdin: secretStdin(`${strongPassphrase}\n`),
              sessionKey: heldKey(),
              ceremony: async (endpoint, body) => {
                methods.push(body.method);
                if (body.method === 'identity.enrollment.complete') {
                  throw lostAnswer.code === 'CONNECTION_LOST'
                    ? transportLostAfterWrite()
                    : new ClientProtocolError({
                        status: 503,
                        code: 'REQUEST_TIMEOUT',
                        message: 'request handling exceeded its deadline',
                        origin: 'daemon',
                      });
                }
                return openInstallationClient(endpoint).ceremony(body);
              },
            },
          );
          const reported = envelope(lost.out);

          expect(lost.code, lost.err).toBe(6);
          expect(reported.result).toEqual({
            kind: 'outcome-unknown',
            code: lostAnswer.code,
            operationId: 'identity.enrollment.complete',
            idempotencyKey: null,
            attemptId: matching.any(String),
          });
          expect(methods).toContain('identity.enrollment.receipt');
          expect(lost.err).toContain(
            `${lostAnswerStatement(lostAnswer, 'identity.enrollment.complete')} Run stendar setup --route global --recovery-codes ${recovery} --unlock-secret-fd <unlock fd> --automation again to see whether it completed: when it did, setup answers Already initialized and enrolls no second human.`,
          );
          if (codes === undefined) {
            expect(lost.err).not.toContain('stendar recovery-codes replace');
          } else {
            expect(lost.err).toContain(codes);
          }
          const advised = /Run stendar (setup .+?) again to see whether it completed/u.exec(
            lost.err,
          );

          const again = await run(adviceWords(advised?.[1]?.replace('<unlock fd>', unlockFd())), {
            env: paths.env,
            stdin: secretStdin(`${strongPassphrase}\n`),
          });
          expect(again.code, again.err).toBe(0);
          expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
        } finally {
          await release(paths);
        }
      },
      300_000,
    );
  });
});

describe("the agent's own computer profile", () => {
  const bigTerminal = { rows: 60, columns: 120 };

  const agentHome = async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-agent-computer-'));
    const home = join(root, 'home');
    const config = join(root, 'config');
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(config, { mode: 0o700 })]);
    return {
      root,
      home,
      config,
      record: join(config, 'install-profile.json'),
      env: { HOME: home, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config, PATH: process.env.PATH },
    };
  };

  const recorded = async (path: string): Promise<unknown> =>
    JSON.parse(await readFile(path, 'utf8')) as unknown;

  const stateOverrideVariable = 'STENDAR_LOCAL_RUNTIME_STATE_DIR';
  const stateOverrideRefusal = `${stateOverrideVariable} is set, so setup cannot record where this profile keeps its state. Unset it, then run stendar setup again.`;

  it('takes the typing that follows the marker answer before it refuses the profile over a state directory override, so a later read finds none of it', async () => {
    const paths = await agentHome();
    try {
      const stdin = new AnsweringTerminal([`yes\r${typedAfterAnAnswer}`]);
      const refused = await run(['setup'], {
        env: {
          ...paths.env,
          CURSOR_AGENT: '1',
          [stateOverrideVariable]: join(paths.root, 'elsewhere'),
        },
        stdin,
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(refused.code).toBe(2);
      expect(refused.err).toContain(stateOverrideRefusal);
      expect(leftUnread(stdin)).toBe('');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("takes the typing that follows a confirmed agent's own computer profile before it refuses a profile record it cannot write, so a later read finds none of it", async () => {
    const paths = await agentHome();
    try {
      const stdin = new TypingOnAfterTheAnswer(['yes'], () => {
        mkdirSync(join(paths.record, 'blocks-the-record'), { recursive: true });
      });
      const refused = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin,
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain(
        `The install profile record ${paths.record} could not be written`,
      );
      expect(leftUnread(stdin)).toBe('');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('leaves the typing waiting at the terminal when no prompt read the profile and a state directory override refuses it, so a later read still finds it', async () => {
    const paths = await agentHome();
    try {
      const stdin = new AnsweringTerminal([]);
      stdin.push(Buffer.from(`${typedAfterAnAnswer}\r`));
      const refused = await run(['setup', '--profile', 'agent-computer'], {
        env: { ...paths.env, [stateOverrideVariable]: join(paths.root, 'elsewhere') },
        stdin,
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(refused.code).toBe(2);
      expect(refused.err).toContain(stateOverrideRefusal);
      expect(leftUnread(stdin)).toBe(`${typedAfterAnAnswer}\r`);
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('takes the typing that follows a declined profile confirmation, so a later read finds none of it', async () => {
    const paths = await agentHome();
    try {
      const stdin = new AnsweringTerminal([`no\r${typedAfterAnAnswer}`]);
      const declined = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin,
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(declined.code).toBe(2);
      expect(declined.err).toContain('The install profile did not change.');
      expect(leftUnread(stdin)).toBe('');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('takes the typing that follows a confirmed profile change before it refuses an unreadable state directory, so a later read finds none of it', async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.home, 'stendar-dev', 'state');
      await mkdir(join(paths.home, 'stendar-dev'));
      await symlink(state, state);
      const stdin = new AnsweringTerminal([`yes\r${typedAfterAnAnswer}`]);

      const refused = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin,
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain('The install profile did not change.');
      expect(leftUnread(stdin)).toBe('');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('asks whether an AI agent controls this computer when a marker is set, and keeps the same-user profile on Enter', async () => {
    const paths = await agentHome();
    try {
      const setup = await run(['setup'], {
        env: { ...paths.env, CURSOR_AGENT: '1' },
        stdin: new AnsweringTerminal(['', 'neither']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.err).toContain('Does an AI agent control this computer');
      expect(setup.err).not.toContain('A hostile agent');
      expect(setup.err).toContain('Choose one of global or decline.');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('picks the profile from a yes to the marker question, then asks for the typed yes', async () => {
    const paths = await agentHome();
    try {
      const setup = await run(['setup'], {
        env: { ...paths.env, GROK_BOT_CLAIM_PRINCIPAL: 'bot' },
        stdin: new AnsweringTerminal(['yes', 'yes', 'neither']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.err).toContain('Does an AI agent control this computer');
      expect(setup.err).toContain('A hostile agent');
      expect(await recorded(paths.record)).toMatchObject({ profile: 'agent-computer' });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it.each([
    ['no marker', { stdinIsTTY: true }],
    ['a marker but no terminal', { stdinIsTTY: false, marker: true }],
  ])(
    'keeps the same-user profile with %s, asks nothing about it and writes no profile record',
    async (_case, input) => {
      const paths = await agentHome();
      try {
        const setup = await run(['setup'], {
          env: { ...paths.env, ...('marker' in input ? { CLAUDECODE: '1' } : {}) },
          stdin: new AnsweringTerminal(['neither']),
          stdinIsTTY: input.stdinIsTTY,
          stderrSize: bigTerminal,
        });

        expect(setup.err).not.toContain('Does an AI agent control this computer');
        expect(setup.err).not.toContain('A hostile agent');
        expect(existsSync(paths.record)).toBe(false);
      } finally {
        await rm(paths.root, { recursive: true, force: true });
      }
    },
  );

  it('records the agent computer profile once the person types yes to its four statements, with its state in ~/stendar-dev/state', async () => {
    const paths = await agentHome();
    try {
      await mkdir(join(paths.home, '.local', 'state', 'stendar'), { recursive: true, mode: 0o700 });
      const setup = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes', 'neither']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      for (const statement of [
        'An over-eager agent is subject to your policy and live limits when it uses Stendar.',
        'An eligible proposal can run if policy allows it or a standing authorization covers it.',
        'A hostile agent',
        'The provider that runs this computer can read everything on it.',
        'The only hard limit is at the venue.',
      ]) {
        expect(setup.err).toContain(statement);
      }
      expect(setup.err).toContain("Type yes to use the agent's own computer profile: ");
      const stateDirectory = join(paths.home, 'stendar-dev', 'state');
      expect(await recorded(paths.record)).toEqual({
        version: 'install-profile.v1',
        profile: 'agent-computer',
        stateDirectory,
      });
      expect(setup.err).toContain(`Stendar keeps its state in ${stateDirectory}.`);
      expect(setup.err).toContain('Choose one of global or decline.');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses the profile and records nothing unless the person types yes', async () => {
    const paths = await agentHome();
    try {
      const declined = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['no']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });
      const piped = await run(['setup', '--profile', 'agent-computer', '--automation'], {
        env: paths.env,
        stdin: secretStdin('yes\n'),
      });

      expect(declined.code).toBe(2);
      expect(declined.err).toContain(
        "The install profile did not change. To use the agent's own computer profile, run stendar setup --profile agent-computer again and type yes.",
      );
      expect(piped.code).toBe(2);
      expect(piped.err).toContain(noTerminalText);
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('switches an enrolled install between profiles in one step and keeps its state directory', async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.home, '.local', 'state', 'stendar-dev');
      await mkdir(state, { recursive: true, mode: 0o700 });
      await writeFile(join(state, 'product.sqlite'), '');
      await writeFile(join(paths.config, 'installation-trust.json'), '{}\n');
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'attempt-1',
        humanId: 'human-1',
        receipt: { kind: 'enrolled', humanId: 'human-1' },
      });

      const toAgent = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });
      expect(toAgent.code, toAgent.err).toBe(0);
      expect(envelope(toAgent.out).result).toEqual({ kind: 'profile', profile: 'agent-computer' });
      expect(toAgent.err).toContain("Install profile: agent's own computer.");
      expect(toAgent.err).toContain('drop ~/.local/state when they update');
      expect(toAgent.err).toContain('Credentials issued before this change keep their scopes');
      expect(await recorded(paths.record)).toMatchObject({
        profile: 'agent-computer',
        stateDirectory: state,
      });

      const back = await run(['setup', '--profile', 'same-user'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });
      expect(back.code, back.err).toBe(0);
      expect(back.err).not.toContain('A hostile agent');
      expect(back.err).toContain('Type yes to use the same-user profile: ');
      expect(back.err).not.toContain('Credentials issued before this change');
      expect(await recorded(paths.record)).toMatchObject({
        profile: 'same-user',
        stateDirectory: state,
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('finds ~/stendar-dev/state again when an enrolled install records the agent computer profile after its record was removed, even when the default directory exists', async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.home, 'stendar-dev', 'state');
      await mkdir(state, { recursive: true, mode: 0o700 });
      await writeFile(join(state, 'product.sqlite'), '');
      await mkdir(join(paths.home, '.local', 'state', 'stendar'), { recursive: true, mode: 0o700 });
      await writeFile(join(paths.config, 'installation-trust.json'), '{}\n');
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'attempt-1',
        humanId: 'human-1',
        receipt: { kind: 'enrolled', humanId: 'human-1' },
      });

      const setup = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.code, setup.err).toBe(0);
      expect(setup.err).toContain(`Stendar keeps its state in ${state}, where it already is.`);
      expect(await recorded(paths.record)).toMatchObject({
        profile: 'agent-computer',
        stateDirectory: state,
      });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses to leave the agent computer profile without a typed yes at the terminal, and keeps the record', async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.root, 'state');
      const record = `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: state })}\n`;
      await writeFile(paths.record, record);
      await writeFile(join(paths.config, 'installation-trust.json'), '{}\n');
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'attempt-1',
        humanId: 'human-1',
        receipt: { kind: 'enrolled', humanId: 'human-1' },
      });

      const piped = await run(['setup', '--profile', 'same-user', '--automation'], {
        env: paths.env,
        stdin: secretStdin('yes\n'),
      });
      const declined = await run(['setup', '--profile', 'same-user'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['no']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(piped.code).toBe(2);
      expect(piped.err).toContain(noTerminalText);
      expect(declined.code).toBe(2);
      expect(declined.err).toContain('The install profile did not change.');
      expect(await readFile(paths.record, 'utf8')).toBe(record);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it.each([
    [['daemon', 'status']],
    [['daemon', 'stop']],
    [['daemon', 'start']],
    [['capabilities']],
    [['setup', '--receipt', '--automation']],
  ])('names an unreadable profile record when %j cannot locate the installation', async (argv) => {
    const paths = await agentHome();
    try {
      await writeFile(paths.record, '{');
      const result = await run(argv, {
        env: paths.env,
        stdin: secretStdin(''),
      });

      expect(result.code).not.toBe(0);
      expect(`${result.out}${result.err}`).toContain(
        `The install profile record ${paths.record} could not be read.`,
      );
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses an unknown profile name', async () => {
    const paths = await agentHome();
    try {
      const unknown = await run(['setup', '--profile', 'shared', '--automation'], {
        env: paths.env,
        stdin: secretStdin(''),
      });

      expect(unknown.err).toContain('Setup choices are invalid.');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("refuses the agent's own computer profile and records nothing when it cannot check ~/stendar-dev/state for a database", async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.home, 'stendar-dev', 'state');
      await mkdir(join(paths.home, 'stendar-dev'));
      await symlink(state, state);

      const setup = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.code).not.toBe(0);
      expect(setup.err).toContain(
        `Setup could not check whether ${state} holds Stendar's database (ELOOP). Make that directory readable, or move it away. The install profile did not change.`,
      );
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it("refuses the agent's own computer profile and records nothing when ~/stendar-dev/state holds a database that no record in the fresh config ties to this install", async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.home, 'stendar-dev', 'state');
      await mkdir(state, { recursive: true, mode: 0o700 });
      await writeFile(join(state, 'product.sqlite'), '');

      const setup = await run(['setup', '--profile', 'agent-computer'], {
        env: paths.env,
        stdin: new AnsweringTerminal(['yes', 'neither']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.code).toBe(2);
      expect(setup.err).toContain(`Move ${state} aside, or restore the config directory`);
      expect(setup.err).toContain('The install profile did not change.');
      expect(existsSync(paths.record)).toBe(false);
      expect(existsSync(join(state, 'daemon-process.json'))).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses --profile on a system install', async () => {
    const paths = await agentHome();
    try {
      const system = await run(['setup', '--profile', 'agent-computer', '--automation'], {
        env: paths.env,
        stdin: secretStdin(''),
        systemHost: {
          systemdRuns: () => true,
          installed: () => true,
          uid: () => 0,
          superuser: 0,
          arch: 'x64',
          glibc: true,
          paths: systemPaths,
          computer: new SystemComputer({
            run: async () => ({ code: 0, stdout: '' }),
            chown: () => undefined,
          }),
          lockHelper,
          settleMilliseconds: 50,
        },
      });

      expect(system.err).toContain('--profile applies only to an install in your own account.');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('offers no stored unlock on this profile', async () => {
    const paths = await agentHome();
    try {
      const storedUnlock = await run(
        ['setup', '--profile', 'agent-computer', '--unlock-source', 'unattended', '--automation'],
        { env: paths.env, stdin: secretStdin('') },
      );

      expect(storedUnlock.err).toContain(
        '--unlock-source applies only to sudo stendar setup --system.',
      );
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses to change the profile while the state directory variable is set, and records nothing', async () => {
    const paths = await agentHome();
    try {
      const setup = await run(['setup', '--profile', 'agent-computer'], {
        env: { ...paths.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: join(paths.root, 'state') },
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.code).toBe(2);
      expect(setup.err).toContain('STENDAR_LOCAL_RUNTIME_STATE_DIR is set');
      expect(setup.err).not.toContain('A hostile agent');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('asks nothing about the profile once a profile record exists, even with a marker set', async () => {
    const paths = await agentHome();
    try {
      const state = join(paths.root, 'state');
      await writeFile(
        paths.record,
        `${JSON.stringify({ version: 'install-profile.v1', profile: 'same-user', stateDirectory: state })}\n`,
      );
      const setup = await run(['setup'], {
        env: { ...paths.env, CURSOR_AGENT: '1' },
        stdin: new AnsweringTerminal(['neither']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.err).not.toContain('Does an AI agent control this computer');
      expect(await recorded(paths.record)).toMatchObject({ profile: 'same-user' });
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('asks nothing about the profile on an enrolled install, even with a marker set', async () => {
    const paths = await agentHome();
    try {
      await writeFile(join(paths.config, 'installation-trust.json'), '{}\n');
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'attempt-1',
        humanId: 'human-1',
        receipt: { kind: 'enrolled', humanId: 'human-1' },
      });
      const setup = await run(['setup', '--receipt'], {
        env: { ...paths.env, CURSOR_AGENT: '1' },
        stdin: new AnsweringTerminal(['yes']),
        stdinIsTTY: true,
        stderrSize: bigTerminal,
      });

      expect(setup.err).not.toContain('Does an AI agent control this computer');
      expect(existsSync(paths.record)).toBe(false);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('explains the default policy and offers Telegram once after a fresh agent-computer enrollment', async () => {
    const paths = await layout();
    try {
      await writeFile(
        join(paths.config, 'install-profile.json'),
        `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: paths.state })}\n`,
      );
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });

      expect(setup.code, setup.err).toBe(0);
      expect(envelope(setup.out).result.kind).toBe('enrolled');
      expect(setup.err).not.toContain('A hostile agent');
      expect(
        setup.err.split(
          'With the default policy, an eligible proposal waits for your approval unless a standing authorization covers it.',
        ),
      ).toHaveLength(2);
      expect(setup.err).toContain('If you do not decide in time, it expires.');
      expect(setup.err).toContain('run stendar messaging telegram connect next');

      const again = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(again.err).not.toContain('waits for your approval');
    } finally {
      await release(paths);
    }
  }, 180_000);

  it.each(lostAnswers)(
    'still explains the default policy after a fresh agent-computer enrollment whose answer was lost after it committed with $code, then exits 2 and names stendar recovery-codes replace for the codes it never showed',
    async (lostAnswer) => {
      const paths = await layout();
      try {
        await writeFile(
          join(paths.config, 'install-profile.json'),
          `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: paths.state })}\n`,
        );
        const setup = await run(
          [
            'setup',
            '--route',
            'global',
            '--recovery-codes',
            'create',
            '--unlock-secret-fd',
            unlockFd(),
            '--automation',
          ],
          {
            env: paths.env,
            stdin: secretStdin(`${strongPassphrase}\n`),
            sessionKey: heldKey(),
            ceremony: async (endpoint, body) => {
              const result = await openInstallationClient(endpoint).ceremony(body);
              if (body.method === 'identity.enrollment.complete') throw lostAnswerError(lostAnswer);
              return result;
            },
          },
        );

        expect(setup.code, setup.err).toBe(2);
        expect(envelope(setup.out).result).toMatchObject({
          kind: 'command-failed',
          code: 'recovery_codes_not_shown',
        });
        const notice = setup.err.indexOf(
          'With the default policy, an eligible proposal waits for your approval unless a standing authorization covers it.',
        );
        expect(notice).toBeGreaterThanOrEqual(0);
        expect(setup.err.indexOf('stendar recovery-codes replace')).toBeGreaterThan(notice);

        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        });
        expect(again.code, again.err).toBe(0);
        expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
      } finally {
        await release(paths);
      }
    },
    300_000,
  );

  it('prints no approval notice after a same-user enrollment', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });

      expect(setup.code, setup.err).toBe(0);
      expect(setup.err).not.toContain('waits for your approval');
      expect(existsSync(join(paths.config, 'install-profile.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  }, 180_000);
});

describe('setup advice to run setup again', () => {
  const parsedSetup = async (argv: readonly string[]): Promise<Record<string, unknown>> => {
    const cli = createCli();
    const parsed = new Error('parsed');
    let options: Record<string, unknown> = {};
    cli.hook('preAction', (_program, action) => {
      options = action.opts();
      throw parsed;
    });
    await expect(cli.parseAsync([...argv], { from: 'user' })).rejects.toBe(parsed);
    return options;
  };

  const descriptor = (value: unknown): number | undefined =>
    typeof value === 'string' ? Number(value) : undefined;

  it.each([
    [
      'user',
      [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'create',
        '--secret-fd',
        '4',
        '--unlock-secret-fd',
        '3',
        '--automation',
      ],
      [],
    ],
    [
      'system',
      ['setup', '--system', '--unlock-source', 'passphrase', '--route', 'decline'],
      ['sudo'],
    ],
  ] as const)(
    'advises a %s setup that parses back to every option it was given',
    async (profile, argv, prefix) => {
      const given = await parsedSetup(argv);
      const again = setupAgainFor(profile, {
        route: given.route as 'global' | 'decline' | undefined,
        recoveryCodes: given.recoveryCodes as 'create' | 'decline' | undefined,
        unlockSource: given.unlockSource as 'unattended' | 'passphrase' | undefined,
        secretFd: descriptor(given.secretFd),
        unlockSecretFd: descriptor(given.unlockSecretFd),
        automation: given.automation === true,
      });
      const words = adviceWords(
        again.setup
          .replace('<passphrase fd>', String(given.secretFd))
          .replace('<unlock fd>', String(given.unlockSecretFd)),
      );

      expect(words.slice(0, prefix.length + 1)).toEqual([...prefix, 'stendar']);
      expect(await parsedSetup(words.slice(prefix.length + 1))).toEqual(given);
    },
  );
});

const recordsBeforeSetup = {
  'neither record is there': () => undefined,
  'an earlier setup left both': (config: string) => {
    recordCustody(config);
    writeFileSync(
      setupReleaseRecordPath(config),
      setupReleaseRecordText({
        release: '0.1.0-beta.1',
        stateDirectory: join(config, '..', 'state'),
      }),
    );
  },
} as const;

describe('the release record and the custody mode when setup is refused', () => {
  const recordRows = Object.entries(recordsBeforeSetup);

  it.each(recordRows)(
    'stay as they were when another process takes the daemon lock while setup reads the passphrases and %s',
    async (_records, prepare) => {
      const paths = await layout();
      try {
        prepare(paths.config);
        const before = treeSnapshot(paths.config);
        let read = false;
        const typed = async function* () {
          await holdDaemonLock(paths.state);
          read = true;
          yield Buffer.from(`${strongPassphrase}\n`);
        };

        const refused = await run(setupArgs(), {
          env: paths.env,
          stdin: Readable.from(typed()) as SecretInputStream,
        });

        expect(read).toBe(true);
        expect(refused.code, refused.err).toBe(4);
        expect(refused.err).toContain(
          `A process holds the daemon lock ${join(paths.state, 'occupancy.sqlite')}`,
        );
        expect(treeSnapshot(paths.config)).toEqual(before);
        expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      } finally {
        await release(paths);
      }
    },
    20_000,
  );

  it.each(recordRows)(
    'stay as they were when the two passphrases are equal and %s',
    async (_records, prepare) => {
      const paths = await layout();
      try {
        prepare(paths.config);
        const before = treeSnapshot(paths.config);

        const refused = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${unlockPassphrase}\n`),
        });

        expect(refused.code, refused.err).toBe(2);
        expect(refused.err).toContain(
          'The unlock passphrase must differ from the login passphrase.',
        );
        expect(treeSnapshot(paths.config)).toEqual(before);
      } finally {
        await release(paths);
      }
    },
    20_000,
  );

  it.each([
    { service: 'active', found: 'systemd reports the Stendar service as active' },
    { service: 'activating', found: 'systemd reports the Stendar service as activating' },
    { service: 'reloading', found: 'systemd gave no state that Stendar knows for its service' },
  ])(
    'stay as they were, and setup --system reads no passphrase, changes no service and starts no daemon, beside a service that systemd reports as $service',
    async ({ service, found }) => {
      const paths = await layout();
      try {
        const commands: string[] = [];
        const systemHost = systemHostIn(paths.root, {
          service,
          onCommand: (line) => {
            commands.push(line);
          },
        });
        const before = treeSnapshot(paths.config);
        const stdin = new UnreadInput();
        let spawned = false;

        const refused = await run(
          [
            'setup',
            '--system',
            '--unlock-source',
            'passphrase',
            '--route',
            'global',
            '--recovery-codes',
            'decline',
          ],
          {
            env: paths.env,
            stdin,
            stdinIsTTY: true,
            systemHost,
            spawnSetupDaemon: () => {
              spawned = true;
              throw new Error('setup must not start a daemon');
            },
          },
        );

        expect(refused.code).toBe(4);
        expect(refused.err.toLowerCase()).toContain(found.toLowerCase());
        expect(refused.err).toContain('sudo stendar daemon stop');
        expect(refused.err).toContain(', then run setup again');
        expect(stdin.reads).toBe(0);
        expect(spawned).toBe(false);
        expect(treeSnapshot(paths.config)).toEqual(before);
        expect(
          commands.filter((line) => /^systemctl (?:enable|start|stop|reset-failed)/u.test(line)),
        ).toEqual([]);
      } finally {
        await release(paths);
      }
    },
    20_000,
  );
});

describe('setup custody and the unlock passphrase', () => {
  it('refuses non-interactive setup without --unlock-secret-fd before it records custody or starts a daemon', async () => {
    const paths = await layout();
    try {
      const result = await run(
        ['setup', '--route', 'global', '--recovery-codes', 'decline', '--automation'],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(result.code, result.err).toBe(2);
      expect(result.err).toContain('--unlock-secret-fd');
      expect(existsSync(join(paths.config, 'custody.json'))).toBe(false);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it.each([
    ['an empty', ''],
    ['a newline-only', '\n'],
    ['an invalid UTF-8', [0xff, 0xfe]],
  ] as const)(
    'refuses %s unlock passphrase on the descriptor before it records custody or starts a daemon',
    async (_label, contents) => {
      const paths = await layout();
      try {
        const result = await run(
          [
            'setup',
            '--route',
            'global',
            '--recovery-codes',
            'decline',
            '--unlock-secret-fd',
            unlockFd(contents),
            '--automation',
          ],
          { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
        );
        expect(result.code, result.err).toBe(2);
        expect(existsSync(join(paths.config, 'custody.json'))).toBe(false);
        expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      } finally {
        await release(paths);
      }
    },
  );

  const treeHolds = async (directory: string, needle: string): Promise<boolean> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (await treeHolds(full, needle)) return true;
      } else if (entry.isFile() && (await readFile(full)).includes(Buffer.from(needle))) {
        return true;
      }
    }
    return false;
  };

  it.each([
    { label: 'the same text', unlock: strongPassphrase },
    {
      label: 'text equal to it after NFKC normalization',
      unlock: '\uFF53tendar-setup-passphrase',
    },
  ])(
    'refuses a passphrase that is $label as the unlock passphrase on a first setup before it starts a daemon, and writes neither to disk',
    async ({ unlock }) => {
      const paths = await layout();
      try {
        const result = await run(
          [
            'setup',
            '--route',
            'global',
            '--recovery-codes',
            'decline',
            '--unlock-secret-fd',
            unlockFd(unlock),
            '--automation',
          ],
          { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
        );
        expect(result.code, result.err).toBe(2);
        expect(result.err).toContain(
          'The unlock passphrase must differ from the login passphrase.',
        );
        expect(await treeHolds(paths.root, strongPassphrase)).toBe(false);
        expect(`${result.out}${result.err}`).not.toContain(strongPassphrase);
        const differing = `${strongPassphrase}-differs`;
        const again = await run(setupArgs(), {
          env: paths.env,
          stdin: secretStdin(`${differing}\n`),
        });
        expect(again.code, again.err).toBe(0);
        expect(envelope(again.out).result).toMatchObject({ kind: 'enrolled' });
      } finally {
        await release(paths);
      }
    },
    300_000,
  );

  const custodyFile = (paths: { readonly state: string }): string =>
    join(paths.state, 'protected-secrets.enc.json');

  const runRecordEnd = async (paths: { readonly state: string }): Promise<unknown> => {
    const parsed: unknown = JSON.parse(
      await readFile(join(paths.state, 'daemon-process.json'), 'utf8'),
    );
    return typeof parsed === 'object' && parsed !== null && 'end' in parsed
      ? parsed.end
      : undefined;
  };

  const equalSetupArgs = (unlock: string): string[] => [
    'setup',
    '--route',
    'global',
    '--recovery-codes',
    'decline',
    '--unlock-secret-fd',
    unlockFd(unlock),
    '--automation',
  ];

  it('takes the typing that follows a login passphrase typed at the terminal and equal to the unlock passphrase, so a later read finds none of it', async () => {
    const paths = await layout();
    const stdin = new AnsweringTerminal([
      unlockPassphrase,
      `${unlockPassphrase}\r${typedAfterAnAnswer}`,
    ]);
    try {
      const refused = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--automation',
          '--unlock-secret-fd',
          unlockFd(),
        ],
        { env: paths.env, stdin, stdinIsTTY: true },
      );

      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(leftUnread(stdin)).toBe('');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('leaves the typing waiting at the terminal when it refuses a login passphrase equal to the unlock passphrase and both came from descriptors, since no prompt read the terminal, so a later read still finds it', async () => {
    const paths = await layout();
    const stdin = new AnsweringTerminal([]);
    stdin.push(Buffer.from(`${typedAfterAnAnswer}\r`));
    try {
      const refused = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--automation',
          '--unlock-secret-fd',
          unlockFd(),
          '--secret-fd',
          await descriptorFor(paths.root, 'equal.passphrase', unlockPassphrase),
        ],
        { env: paths.env, stdin, stdinIsTTY: true },
      );

      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(leftUnread(stdin)).toBe(`${typedAfterAnAnswer}\r`);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('takes the typing that follows an unlock passphrase typed at the terminal when the equal login passphrase came from a descriptor, so a later read finds none of it', async () => {
    const paths = await layout();
    const stdin = new TypingOnAfterTheAnswer([unlockPassphrase, unlockPassphrase]);
    try {
      const refused = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--automation',
          '--secret-fd',
          await descriptorFor(paths.root, 'equal.passphrase', unlockPassphrase),
        ],
        { env: paths.env, stdin, stdinIsTTY: true },
      );

      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(leftUnread(stdin)).toBe('');
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses an equal passphrase on a first setup before it starts a daemon, so a retry with the same passphrase is refused again and a new unlock passphrase enrolls', async () => {
    const paths = await layout();
    try {
      const refused = await run(equalSetupArgs(strongPassphrase), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(existsSync(custodyFile(paths))).toBe(false);
      expect(existsSync(join(paths.config, 'installation-trust.json'))).toBe(false);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);

      const retried = await run(equalSetupArgs(strongPassphrase), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(retried.code, retried.err).toBe(2);
      expect(retried.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(existsSync(custodyFile(paths))).toBe(false);

      const renewed = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(renewed.code, renewed.err).toBe(0);
      expect(envelope(renewed.out).result).toMatchObject({ kind: 'enrolled' });
      for (const output of [refused, retried, renewed]) {
        expect(`${output.out}${output.err}`).not.toContain(strongPassphrase);
      }
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('stops the daemon it started and cancels its attempt when the daemon refuses the passphrase as the unlock passphrase', async () => {
    const paths = await layout();
    try {
      const methods: string[] = [];
      const refused = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
        ceremony: refusingCompletionAsUnlock(methods),
      });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('The unlock passphrase must differ from the login passphrase.');
      expect(methods).toContain('identity.enrollment.cancel');
      expect(await runRecordEnd(paths)).toEqual({ kind: 'stopped' });
      expect(existsSync(paths.socketPath)).toBe(false);
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('reports not enrolled without reading a passphrase for a daemon that runs over removed state under a kept enrolled config', async () => {
    const paths = await layout();
    try {
      await startDaemonOverRemovedState(paths);
      const stdin = new UnreadInput();
      const status = await run(['status'], { env: paths.env, stdin });
      expect(status.code, status.err).toBe(0);
      expect(envelope(status.out).result).toEqual({
        enrollment: 'uninitialized',
        daemon: 'reachable',
      });
      expect(status.err).toContain('not enrolled');
      expect(status.err).not.toContain('Login passphrase');
      expect(stdin.reads).toBe(0);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('refuses setup while a daemon over removed state runs, reads no passphrase, keeps that daemon, and enrolls after daemon stop', async () => {
    const paths = await layout();
    try {
      await startDaemonOverRemovedState(paths);

      const stdin = new UnreadInput();
      const refused = await run(setupArgs(), { env: paths.env, stdin });
      expect(refused.code, refused.err).toBe(2);
      expect(envelope(refused.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'daemon_running',
      });
      expect(refused.err).toContain('Run `stendar daemon stop`, then `stendar setup`.');
      expect(stdin.reads).toBe(0);
      expect(await runRecordEnd(paths)).toEqual({ kind: 'started' });

      const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: new UnreadInput() });
      expect(stopped.code, stopped.err).toBe(0);
      const enrolled = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(enrolled.code, enrolled.err).toBe(0);
      expect(envelope(enrolled.out).result).toMatchObject({ kind: 'enrolled' });
    } finally {
      await release(paths);
    }
  }, 300_000);

  const strongPassphraseDigest = '566994958124bd4d0f55d2b1267a44485401160b06d775b4e49a543bbcf6ed75';
  const differingPassphraseDigest =
    '22576b6d789fadae295a037316b176e5e9037b0b88d7d4334c3fcb518c420be7';

  it.each([
    {
      label: 'enrolls',
      passphrase: `${strongPassphrase}-differs`,
      code: 0,
      digests: [strongPassphraseDigest, differingPassphraseDigest],
      count: 2,
    },
    {
      label: 'refuses an equal passphrase',
      passphrase: strongPassphrase,
      code: 2,
      digests: [strongPassphraseDigest],
      count: 2,
    },
  ])(
    'wipes the unlock passphrase digest and the passphrase digest when setup $label',
    async ({ passphrase, code, digests, count }) => {
      const paths = await layout();
      try {
        watchedDigests.seen.length = 0;
        watchedDigests.hex.clear();
        for (const digest of digests) watchedDigests.hex.add(digest);
        const result = await run(equalSetupArgs(strongPassphrase), {
          env: paths.env,
          stdin: secretStdin(`${passphrase}\n`),
        });
        expect(result.code, result.err).toBe(code);
        expect(watchedDigests.seen).toHaveLength(count);
        expect(new Set(watchedDigests.seen.map((seen) => seen.hex))).toEqual(new Set(digests));
        expect(watchedDigests.seen.every(({ digest }) => digest.every((byte) => byte === 0))).toBe(
          true,
        );
      } finally {
        watchedDigests.hex.clear();
        await release(paths);
      }
    },
    300_000,
  );

  it('refuses a malformed --unlock-secret-fd value before it records custody or starts a daemon', async () => {
    const paths = await layout();
    try {
      const result = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          'x3',
          '--automation',
        ],
        { env: paths.env, stdin: secretStdin(`${strongPassphrase}\n`) },
      );
      expect(result.code, result.err).toBe(2);
      expect(result.err).toContain('--unlock-secret-fd');
      expect(existsSync(join(paths.config, 'custody.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  });

  it('records encrypted-file custody at setup, refuses a restart without the unlock passphrase, and restarts with it against the same state', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      expect(JSON.parse(await readFile(join(paths.config, 'custody.json'), 'utf8'))).toEqual({
        version: 'custody.v1',
        mode: 'encrypted-file',
      });
      const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
      expect(stopped.code, stopped.err).toBe(0);
      const before = await readFile(join(paths.state, 'daemon-process.json'), 'utf8');

      const refused = await run(['daemon', 'start', '--automation'], {
        env: paths.env,
        stdin: new UnreadInput(),
      });
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('--unlock-secret-fd');
      expect(await readFile(join(paths.state, 'daemon-process.json'), 'utf8')).toBe(before);

      const prompted = await run(['daemon', 'start'], {
        env: paths.env,
        stdin: new TtySecretInput(unlockPassphrase),
        stdinIsTTY: true,
      });
      expect(prompted.code, `${prompted.out}${prompted.err}`).toBe(0);
      expect(prompted.err).toContain('Unlock passphrase: ');
      expect(prompted.err).not.toContain('Confirm unlock passphrase: ');
      expect((await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') })).code).toBe(
        0,
      );

      const restarted = await run(
        ['daemon', 'start', '--unlock-secret-fd', unlockFd(), '--automation'],
        {
          env: paths.env,
          stdin: new UnreadInput(),
        },
      );
      expect(restarted.code, `${restarted.out}${restarted.err}`).toBe(0);
      const status = await run(
        ['setup', '--route', 'global', '--recovery-codes', 'decline', '--automation'],
        {
          env: paths.env,
          stdin: new UnreadInput(),
        },
      );
      expect(status.code, status.err).toBe(0);
      expect(envelope(status.out).result).toEqual({ kind: 'initialized' });

      const daemonLog = await readFile(join(paths.state, 'daemon-stderr.log'), 'utf8');
      for (const output of [setup, stopped, refused, prompted, restarted, status]) {
        expect(`${output.out}${output.err}`).not.toContain(unlockPassphrase);
      }
      expect(daemonLog).not.toContain(unlockPassphrase);
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('reports a daemon that daemon start spawned and that exits before it is reachable with the code it handed off', async () => {
    const paths = await layout();
    try {
      recordCustody(paths.config);
      writeEnrollmentClient(paths.config, {
        version: 'enrollment-client.v1',
        attemptId: 'enr_daemon_start_exit',
        receipt: { kind: 'enrolled' },
      });
      const first = await run(
        ['daemon', 'start', '--unlock-secret-fd', unlockFd(), '--automation'],
        {
          env: paths.env,
          stdin: new UnreadInput(),
        },
      );
      expect(first.code, `${first.out}${first.err}`).toBe(0);
      expect((await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') })).code).toBe(
        0,
      );
      const wrongUnlock = 'a-wrong-unlock-passphrase-for-this-custody';

      const rejected = await run(
        ['daemon', 'start', '--unlock-secret-fd', unlockFd(wrongUnlock), '--automation'],
        {
          env: paths.env,
          stdin: new UnreadInput(),
        },
      );
      expect(rejected.code, rejected.err).toBe(2);
      expect(rejected.err).toContain('unlock passphrase rejected');
      expect(envelope(rejected.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'unlock_passphrase_rejected',
      });
      expect(`${rejected.out}${rejected.err}`).not.toContain(wrongUnlock);

      await writeFile(join(paths.state, 'protected-secrets.enc.json'), '{');
      const unavailable = await run(
        ['daemon', 'start', '--unlock-secret-fd', unlockFd(), '--automation'],
        {
          env: paths.env,
          stdin: new UnreadInput(),
        },
      );
      expect(unavailable.code, unavailable.err).toBe(3);
      expect(unavailable.err).toContain(
        'The daemon exited before it became reachable: custody_unavailable.',
      );
      expect(envelope(unavailable.out).result).toMatchObject({
        kind: 'command-failed',
        code: 'custody_unavailable',
      });
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('reads no unlock passphrase when setup runs again against a running daemon, and refuses --unlock-secret-fd there without the automation flag', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const again = await run(
        ['setup', '--route', 'global', '--recovery-codes', 'decline', '--automation'],
        {
          env: paths.env,
          stdin: secretStdin(`${strongPassphrase}\n`),
        },
      );
      expect(again.code, again.err).toBe(0);
      expect(envelope(again.out).result).toEqual({ kind: 'initialized' });
      const refused = await run(
        [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          unlockFd(),
        ],
        { env: paths.env, stdin: new UnreadInput() },
      );
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain(loginRefusalTexts.terminalRequired);
    } finally {
      await release(paths);
    }
  }, 180_000);
});

describe('the setup pseudo-terminal driver', () => {
  it('types an answer only once the command waits for it, so a stall after the prompt loses nothing', async () => {
    const answered = await onTerminal(
      {
        cwd: tmpdir(),
        argv: ['/bin/sh', '-c', 'exec python3 -I -c "$1"', 'sh', stallsAfterItsPrompt('Answer: ')],
        env: { PATH: process.env.PATH },
      },
      [{ after: 'Answer: ', send: 'typed-answer' }],
    );
    expect(answered.code, answered.output).toBe(0);
    expect(answered.output).toContain('got typed-answer');
  }, 30_000);
});

describe('built stendar setup on a pseudo-terminal', () => {
  beforeAll(() => {
    expect(existsSync(builtCli)).toBe(true);
  });

  it('enrolls through the route, recovery-code, passphrase, and confirmation prompts', async () => {
    const paths = await layout();
    try {
      const setup = await setupOnTerminal(paths, interactiveSetup(strongPassphrase));
      expect(setup.code, setup.output).toBe(0);
      expect(setup.answered).toBe(6);
      expect(setup.output).toMatch(/^ *kind: +enrolled\r$/mu);
      expect(setup.output).not.toContain(strongPassphrase);
      expect(setup.output).not.toContain(unlockPassphrase);
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('refuses setup whose unlock passphrase entries differ, before it records custody or starts a daemon', async () => {
    const paths = await layout();
    try {
      const setup = await setupOnTerminal(paths, [
        ...interactiveSetup(strongPassphrase).slice(0, 3),
        { after: 'Confirm unlock passphrase: ', send: `${unlockPassphrase}-different` },
      ]);
      expect(setup.code, setup.output).toBe(2);
      expect(setup.answered).toBe(4);
      expect(setup.output).toContain('The unlock passphrase entries did not match.');
      expect(setup.output).not.toContain(unlockPassphrase);
      expect(existsSync(join(paths.config, 'custody.json'))).toBe(false);
      expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
    } finally {
      await release(paths);
    }
  }, 300_000);

  it('leaves no copy of a login passphrase over 1024 bytes in memory when setup refuses it as invalid-secret: too-long', async () => {
    const paths = await layout();
    try {
      const typed = randomBytes(550).toString('hex');
      const setup = await trackedSetupOnTerminal(paths, typed, [
        ...interactiveSetup(strongPassphrase).slice(0, 4),
        { after: 'Login passphrase: ', send: typed },
        { after: 'Confirm login passphrase: ', send: typed },
      ]);
      expect(setup.code, setup.output).toBe(2);
      expect(setup.output).toContain(
        'invalid-secret: too-long. Run `stendar setup` again with a different login passphrase.',
      );
      const copies = trackedCopies(setup.output);
      expect(copies?.tracked, setup.output).toBeGreaterThan(0);
      expect(copies?.unwiped, setup.output).toBe(0);
    } finally {
      await release(paths);
    }
  }, 300_000);

  it.each([
    {
      prompt: 'Confirm unlock passphrase: ',
      entered: (typed: string): readonly PtyStep[] => [
        ...interactiveSetup(strongPassphrase).slice(0, 2),
        { after: 'Unlock passphrase: ', send: typed },
      ],
    },
    {
      prompt: 'Login passphrase: ',
      entered: (typed: string): readonly PtyStep[] => [
        ...interactiveSetup(strongPassphrase).slice(0, 2),
        { after: 'Unlock passphrase: ', send: typed },
        { after: 'Confirm unlock passphrase: ', send: typed },
      ],
    },
    {
      prompt: 'Confirm login passphrase: ',
      entered: (typed: string): readonly PtyStep[] => [
        ...interactiveSetup(typed).slice(0, 4),
        { after: 'Login passphrase: ', send: typed },
      ],
    },
  ])(
    'leaves no copy of the passphrase typed before $prompt in memory when the terminal hangs up there',
    async ({ prompt, entered }) => {
      const paths = await layout();
      try {
        const typed = randomBytes(7).toString('hex');
        const setup = await trackedSetupOnTerminal(paths, typed, [
          ...entered(typed),
          { after: prompt, signal: 'SIGHUP' },
        ]);
        expect(setup.code, setup.output).toBe(129);
        const copies = trackedCopies(setup.output);
        expect(copies?.tracked, setup.output).toBeGreaterThan(0);
        expect(copies?.unwiped, setup.output).toBe(0);
        expect(existsSync(join(paths.state, 'daemon-process.json'))).toBe(false);
      } finally {
        await release(paths);
      }
    },
    300_000,
  );

  it('enrolls on the next run after setup is interrupted with SIGINT after admission', async () => {
    const paths = await layout();
    try {
      await stoppedAfterRefusedSetup(paths);
      const interrupted = await setupOnTerminal(paths, [
        ...interactiveSetup(strongPassphrase).slice(0, 4),
        { after: 'Login passphrase: ', signal: 'SIGINT' },
      ]);
      expect(interrupted.code, interrupted.output).toBe(130);
      expect(interrupted.answered).toBe(5);
      const again = await setupOnTerminal(paths, interactiveSetup(strongPassphrase));
      expect(again.code, again.output).toBe(0);
      expect(again.output).toMatch(/^ *kind: +enrolled\r$/mu);
    } finally {
      await release(paths);
    }
  }, 300_000);
});

const runBuilt = async (
  paths: { readonly root: string; readonly env: NodeJS.ProcessEnv },
  argv: readonly string[],
  stdin: string,
): Promise<{ readonly code: number | null; readonly out: string; readonly err: string }> => {
  const child = spawn(process.execPath, [builtCli, ...argv], {
    cwd: paths.root,
    env: paths.env,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  sendUnlock(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => resolve(exitCode));
  });
  return { code, out, err };
};

const stackFrame = /^\s+at /mu;

const processesWorkingIn = async (directory: string): Promise<RecordedProcess[]> => {
  const pids = (await readdir('/proc')).filter((entry) => /^[0-9]+$/u.test(entry)).map(Number);
  const matches = await Promise.all(
    pids.map((pid) =>
      readlink(`/proc/${String(pid)}/cwd`).then(
        (cwd) => (cwd === directory ? pid : undefined),
        () => undefined,
      ),
    ),
  );
  return matches.flatMap((pid) => (pid === undefined ? [] : (recordProcess(pid) ?? [])));
};

describe('built stendar failure output', () => {
  beforeAll(() => {
    expect(existsSync(builtCli)).toBe(true);
  });

  it('exits 3 with the AUTHENTICATION_REJECTED envelope and no stack trace for a wrong passphrase', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const listed = await runBuilt(
        paths,
        ['credential', 'list', '--automation'],
        'not-the-setup-passphrase\n',
      );
      expect(listed.code, listed.err).toBe(3);
      expect(JSON.parse(listed.out)).toMatchObject({
        requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
        result: { kind: 'command-failed', code: 'AUTHENTICATION_REJECTED' },
      });
      expect(listed.err).not.toMatch(stackFrame);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('setup enrolls when the daemon cannot write its run record, the daemon log says so, and daemon stop signals nothing and gives the command that finds the daemon', async () => {
    const paths = await layout();
    const state = await realpath(paths.state);
    try {
      await mkdir(join(paths.state, 'daemon-process.json', 'in-the-way'), { recursive: true });

      const setup = await runBuilt(paths, spawnedSetupArgs(), `${strongPassphrase}\n`);
      const stop = await run(['daemon', 'stop'], { env: paths.env, stdin: new UnreadInput() });

      expect(setup.code, setup.err).toBe(0);
      expect(JSON.parse(setup.out)).toMatchObject({ result: { kind: 'enrolled' } });
      expect(await readFile(join(paths.state, 'daemon-stderr.log'), 'utf8')).toContain(
        'the daemon run record was not written',
      );
      expect(stop.code).toBe(3);
      expect(stop.err).toContain(`\`fuser ${join(paths.state, 'occupancy.sqlite')}\``);
      expect(await processesWorkingIn(state)).toHaveLength(1);
    } finally {
      for (const owned of await processesWorkingIn(state)) signalProcess(owned, 'SIGKILL');
      await release(paths);
    }
  }, 180_000);

  it('setup exits 4 with the fixed state-directory envelope and no path or stack trace when it cannot create the state directory', async () => {
    const paths = await layout();
    try {
      await writeFile(join(paths.root, 'blocker'), '');
      const setup = await runBuilt(
        {
          root: paths.root,
          env: {
            ...paths.env,
            STENDAR_LOCAL_RUNTIME_STATE_DIR: join(paths.root, 'blocker', 'state'),
          },
        },
        spawnedSetupArgs(),
        `${strongPassphrase}\n`,
      );
      expect(setup.code, setup.err).toBe(4);
      expect(JSON.parse(setup.out)).toEqual({
        requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
        result: {
          kind: 'command-failed',
          code: 'CONNECTION_FAILURE',
          message: 'setup could not create the daemon state directory (ENOTDIR)',
        },
      });
      expect(setup.out).not.toContain(paths.root);
      expect(setup.err).not.toContain(paths.root);
      expect(setup.err).not.toMatch(stackFrame);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it('exits 4 with the connection-failure envelope and no stack trace when the daemon is unreachable', async () => {
    const paths = await layout();
    try {
      const setup = await run(setupArgs(), {
        env: paths.env,
        stdin: secretStdin(`${strongPassphrase}\n`),
      });
      expect(setup.code, setup.err).toBe(0);
      const stopped = await run(['daemon', 'stop'], { env: paths.env, stdin: secretStdin('') });
      expect(stopped.code, stopped.err).toBe(0);
      const listed = await runBuilt(
        paths,
        ['credential', 'list', '--automation'],
        `${strongPassphrase}\n`,
      );
      expect(listed.code, listed.err).toBe(4);
      expect(JSON.parse(listed.out)).toMatchObject({
        requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
        result: {
          kind: 'command-failed',
          code: matching.stringMatching(/^(ENOENT|ECONNREFUSED)$/u),
        },
      });
      expect(listed.err).toContain('runtime socket is unavailable');
      expect(listed.err).not.toMatch(stackFrame);
    } finally {
      await release(paths);
    }
  }, 180_000);

  it.each(['quote', 'balance', 'positions'])(
    'exits 2 with the retired result envelope and no stack trace for the hidden %s command',
    async (command) => {
      const paths = await layout();
      try {
        const retired = await runBuilt(paths, [command], '');
        expect(retired.code, retired.err).toBe(2);
        expect(JSON.parse(retired.out)).toEqual({
          requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
          result: { kind: 'retired' },
        });
        expect(retired.err).toContain(`stendar ${command} was removed.`);
        expect(retired.err).not.toMatch(stackFrame);
      } finally {
        await release(paths);
      }
    },
    60_000,
  );

  it('exits 2 with the retired result envelope and no stack trace for a retired command', async () => {
    const paths = await layout();
    try {
      const retired = await runBuilt(paths, ['local', 'schedule'], '');
      expect(retired.code, retired.err).toBe(2);
      expect(JSON.parse(retired.out)).toEqual({
        requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
        result: { kind: 'retired' },
      });
      expect(retired.err).toBe('stendar local schedule was retired.\n');
    } finally {
      await release(paths);
    }
  }, 60_000);
});
