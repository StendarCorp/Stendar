import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import {
  callRecordPath,
  daemonLogPath,
  previousCallRecordPath,
  previousDaemonLogPath,
} from '@stendar/client-protocol/installation';
import {
  agentRemoteTokenDigest,
  formatAgentRemoteTokenRecord,
  newAgentRemoteToken,
} from '@stendar/control/lifecycle';
import { signalProcess } from '@stendar/control/resources/process-signal';
import { SystemComputer } from '../src/integration/installation-changes.js';
import type { DoctorLogin } from '../src/integration/doctor.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import {
  resolveIntegrationRuntime,
  runIntegrationArgv,
  type SecretInputStream,
} from '../src/integration/index.js';
import { registerSupportBundleCommand } from '../src/integration/support-bundle.js';
import { systemPaths, type SystemHost } from '../src/integration/system-install.js';
import { lockHelper, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { matching } from '../../../tests/matchers.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-bundle-'));
  roots.push(root);
  for (const directory of ['config', 'state', 'home', 'tmp', 'out']) {
    mkdirSync(path.join(root, directory), { mode: 0o700 });
  }
  const state = path.join(root, 'state');
  return {
    root,
    state,
    bundle: path.join(root, 'out', 'stendar-support-bundle.json'),
    env: {
      HOME: path.join(root, 'home'),
      TMPDIR: path.join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(state, 'protected-secrets.enc.json'),
      PATH: process.env.PATH,
    } satisfies NodeJS.ProcessEnv,
  };
};

const host: HostFacts = {
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'interop is disabled' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'interop is disabled' }),
  bootIdentity: () => ({ kind: 'unknown' }),
  processStartTime: () => undefined,
};

const clockTrusted = {
  kind: 'clock',
  state: 'trusted',
  cause: 'clock_trusted',
  needsAction: false,
};

interface DisclosedRecord {
  readonly id: string;
  readonly ordinal: number;
  readonly eventType: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly actorId: string | null;
  readonly subjectCredentialIds: readonly string[];
}

const auditRecord = (ordinal: number, overrides: Partial<DisclosedRecord> = {}) => ({
  id: `audit_${String(ordinal)}`,
  ordinal,
  eventType: 'identity.credential.revoked',
  recordedAt: `2026-11-22T10:${String(ordinal % 60).padStart(2, '0')}:00.000Z`,
  scope: 'workspace',
  actorId: 'human_ada',
  subjectCredentialIds: [],
  ...overrides,
});

const answering = (input: {
  readonly doctor?: () => Promise<unknown>;
  readonly auditPages?: readonly (readonly DisclosedRecord[])[];
  readonly invoked?: { operationId: string; input: unknown }[];
}): DoctorLogin => {
  const pages = input.auditPages ?? [[]];
  return () =>
    Effect.succeed({
      invoke: async (operationId: string, request?: unknown) => {
        input.invoked?.push({ operationId, input: request });
        if (operationId === 'doctor.read') {
          return input.doctor === undefined
            ? { view: 'human', parts: [clockTrusted] }
            : input.doctor();
        }
        if (operationId !== 'audit.read') throw new Error(`unexpected ${operationId}`);
        const cursor: unknown =
          typeof request === 'object' && request !== null ? Reflect.get(request, 'cursor') : null;
        const index = typeof cursor === 'string' ? Number(cursor.slice('page-'.length)) : 0;
        return {
          accepted: true,
          records: pages[index] ?? [],
          nextCursor: index + 1 < pages.length ? `page-${String(index + 1)}` : null,
        };
      },
    });
};

const refusingLogin: DoctorLogin = () => Effect.fail(new Error('login refused'));

const capture = () => {
  const text = { out: '', err: '', code: 0 };
  const into = (stream: 'out' | 'err') =>
    new Writable({
      write(chunk, _encoding, callback) {
        text[stream] += String(chunk);
        callback();
      },
    });
  return {
    text,
    streams: {
      stdout: into('out'),
      stderr: into('err'),
      setExitCode: (code: number) => {
        text.code = code;
      },
    },
  };
};

const observed = {
  true: { kind: 'responding' },
  false: { kind: 'absent' },
  unknown: { kind: 'unknown', detail: 'the daemon socket gave no answer' },
} as const;

const bundleWith = async (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly file: string;
  readonly login: DoctorLogin;
  readonly daemonAnswers: boolean | 'unknown';
  readonly platform?: NodeJS.Platform;
  readonly host?: HostFacts;
  readonly systemHost?: SystemHost;
  readonly whileLooking?: () => void;
}) => {
  const { text, streams } = capture();
  const program = new Command();
  program.exitOverride();
  registerSupportBundleCommand(
    program,
    resolveIntegrationRuntime({
      stdin: Readable.from([]) as SecretInputStream,
      ...streams,
      env: input.env,
      platform: input.platform ?? 'linux',
      stdinIsTTY: false,
      host: input.host ?? host,
      ...(input.systemHost === undefined ? {} : { systemHost: input.systemHost }),
      nodeEngineRange: cliPackage.engines.node,
    }),
    {
      login: input.login,
      observeDaemon: async () => {
        input.whileLooking?.();
        return observed[`${input.daemonAnswers}`];
      },
    },
  );
  await program.parseAsync(['support-bundle', input.file], { from: 'user' });
  return text;
};

const systemService = (state: string): SystemHost => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-support-bundle-system-'));
  roots.push(root);
  const configDirectory = path.join(root, 'etc-stendar');
  const stateDirectory = path.join(root, 'var-lib-stendar');
  for (const directory of [configDirectory, stateDirectory]) mkdirSync(directory, { mode: 0o700 });
  return {
    systemdRuns: () => true,
    installed: () => true,
    uid: () => 0,
    superuser: 0,
    arch: 'x64',
    glibc: true,
    paths: {
      ...systemPaths,
      lockMarkerPath: path.join(root, 'runtime-locked'),
      encryptedCredentialDirectory: path.join(root, 'credstore.encrypted'),
      configDirectory,
      stateDirectory,
    },
    computer: new SystemComputer({
      run: async (command, args) => {
        switch ([command, ...args].join(' ')) {
          case 'systemctl is-active stendar.service':
            return { code: state === 'active' ? 0 : 3, stdout: `${state}\n` };
          case 'getent passwd stendar':
            return { code: 0, stdout: 'stendar:x:990:990::/var/lib/stendar:/usr/sbin/nologin\n' };
          default:
            return { code: 127, stdout: '' };
        }
      },
      chown: () => undefined,
    }),
    lockHelper,
    settleMilliseconds: 10,
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const bundleOf = (file: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isRecord(parsed)) throw new Error('the bundle is not a JSON object');
  return parsed;
};

const logLine = (index: number): string =>
  JSON.stringify({
    context: { step: index },
    level: 'info',
    msg: `scheduler tick ${String(index)}`,
    timestamp: '2026-11-22T10:00:00.000Z',
  });

const writeDaemonLog = (state: string, lines: readonly string[]): void => {
  writeFileSync(daemonLogPath(state), `${lines.join('\n')}\n`, { mode: 0o600 });
};

const nothingSentText =
  'Stendar sent nothing. Stendar has no built-in way to send data to Stendar Corp: no telemetry, no crash reports, and no uploads.';
const emailText =
  'Read the file first. If you choose to share it, email it yourself to support@stendar.com.';

describe('stendar support-bundle contents', () => {
  it('records the Stendar version and the platform without the host name or the user name', async () => {
    const installed = installation();

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(bundleOf(installed.bundle)).toMatchObject({
      kind: 'stendar-support-bundle',
      stendarVersion: '0.0.0 (development build, no release stamp)',
      platform: { os: 'linux', kernelRelease: '6.8.0-45-generic', node: 'v26.14.0', wsl: false },
    });
    expect(readFileSync(installed.bundle, 'utf8')).not.toContain(hostname());
  });

  it('includes the daemon log and excludes both call-record generations from the written bundle and CLI output', async () => {
    const installed = installation();
    const current = 'current-call-record-fixture';
    const previous = 'previous-call-record-fixture';
    writeDaemonLog(installed.state, [logLine(123)]);
    writeFileSync(callRecordPath(installed.state), JSON.stringify({ msg: current }) + '\n');
    writeFileSync(
      previousCallRecordPath(installed.state),
      JSON.stringify({ msg: previous }) + '\n',
    );
    const output = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });
    const contents = readFileSync(installed.bundle, 'utf8');
    expect(contents).toContain('scheduler tick 123');
    for (const channel of [contents, output.out, output.err]) {
      expect(channel).not.toContain(current);
      expect(channel).not.toContain(previous);
    }
  });

  it('holds the doctor report with the host parts and the human view of doctor.read', async () => {
    const installed = installation();

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    const doctor = bundleOf(installed.bundle).doctor;
    expect(doctor).toMatchObject({ kind: 'doctor' });
    const parts = isRecord(doctor) && Array.isArray(doctor.parts) ? doctor.parts : [];
    expect(parts).toContainEqual(matching.objectContaining({ kind: 'run_state' }));
    expect(parts).toContainEqual(clockTrusted);
  });

  it('leaves the remote token rows of the doctor report out of the bundle', async () => {
    const installed = installation();
    const credentials = path.join(installed.root, 'config', 'agent-credentials');
    mkdirSync(credentials, { mode: 0o700 });
    writeFileSync(
      path.join(credentials, 'grok-bot.remote-token'),
      formatAgentRemoteTokenRecord({
        version: 1,
        sha256: agentRemoteTokenDigest(newAgentRemoteToken()),
        createdAt: '2026-11-01T00:00:00.000Z',
        expiresAt: '2026-12-01T00:00:00.000Z',
      }),
      { mode: 0o600 },
    );

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    const doctor = bundleOf(installed.bundle).doctor;
    const parts = isRecord(doctor) && Array.isArray(doctor.parts) ? doctor.parts : [];
    expect(parts).toContainEqual(clockTrusted);
    expect(parts).not.toContainEqual(matching.objectContaining({ kind: 'remote_token' }));
    expect(readFileSync(installed.bundle, 'utf8')).not.toContain('grok-bot');
  });

  it('keeps the newest 200 daemon log lines across the rotated and the current log, oldest first', async () => {
    const installed = installation();
    writeFileSync(
      previousDaemonLogPath(installed.state),
      `${Array.from({ length: 150 }, (_, index) => logLine(index)).join('\n')}\n`,
    );
    writeDaemonLog(
      installed.state,
      Array.from({ length: 100 }, (_, index) => logLine(150 + index)),
    );

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    const daemonLog = bundleOf(installed.bundle).daemonLog;
    const lines = isRecord(daemonLog) && Array.isArray(daemonLog.lines) ? daemonLog.lines : [];
    expect(lines).toHaveLength(200);
    expect(lines[0]).toMatchObject({ kind: 'record', msg: 'scheduler tick 50' });
    expect(lines.at(-1)).toMatchObject({ kind: 'record', msg: 'scheduler tick 249' });
  });

  it('follows the audit read cursor to the end and keeps the event type and time of the newest 50 records', async () => {
    const installed = installation();
    const firstPage = Array.from({ length: 50 }, (_, index) => auditRecord(index + 1));
    const secondPage = Array.from({ length: 30 }, (_, index) =>
      auditRecord(index + 51, { eventType: 'authority.control-change.decide' }),
    );

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({ auditPages: [firstPage, secondPage] }),
      daemonAnswers: true,
    });

    expect(bundleOf(installed.bundle).audit).toEqual({
      kind: 'read',
      complete: true,
      records: [
        ...firstPage.slice(30).map(({ eventType, recordedAt }) => ({ eventType, recordedAt })),
        ...secondPage.map(({ eventType, recordedAt }) => ({ eventType, recordedAt })),
      ],
    });
  });

  it('says the audit section may miss newer records when the audit log is longer than the 5,000 records it reads', async () => {
    const installed = installation();
    const pages = Array.from({ length: 101 }, (_, page) =>
      Array.from({ length: 50 }, (_, index) => auditRecord(page * 50 + index + 1)),
    );

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({ auditPages: pages }),
      daemonAnswers: true,
    });

    expect(bundleOf(installed.bundle).audit).toMatchObject({ kind: 'read', complete: false });
    expect(result.err).toContain(
      'The audit log holds more than 5,000 records, so newer records than these are not in the file.',
    );
  });

  it('writes the bundle under WSL with the WSL platform flag', async () => {
    const installed = installation();

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
      host: { ...host, kernelRelease: () => '5.15.167.4-microsoft-standard-WSL2' },
    });

    expect(result.code).toBe(0);
    expect(bundleOf(installed.bundle).platform).toMatchObject({ os: 'linux', wsl: true });
  });

  it('writes the bundle on native Windows, where the daemon log lives in the Windows state directory', async () => {
    const installed = installation();
    const env = {
      USERPROFILE: installed.env.HOME,
      LOCALAPPDATA: path.join(installed.root, 'state-root'),
      APPDATA: path.join(installed.root, 'config-root'),
      PATH: process.env.PATH,
    };

    const result = await bundleWith({
      env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: false,
      platform: 'win32',
    });

    expect(result.code).toBe(0);
    expect(bundleOf(installed.bundle).platform).toMatchObject({ os: 'win32', wsl: false });
  });

  it('writes the file readable and writable only by its owner', async () => {
    const installed = installation();

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(statSync(installed.bundle).mode & 0o777).toBe(0o600);
  });

  it('replaces an audit event type that is not a plain dotted name with unrecognized', async () => {
    const installed = installation();

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({
        auditPages: [[auditRecord(1, { eventType: 'payout to 000123456789 at Ada Bank' })]],
      }),
      daemonAnswers: true,
    });

    expect(bundleOf(installed.bundle).audit).toEqual({
      kind: 'read',
      complete: true,
      records: [{ eventType: 'unrecognized', recordedAt: '2026-11-22T10:01:00.000Z' }],
    });
  });
});

describe('stendar support-bundle keeps secrets out', () => {
  const clientSecret = 'cs_live_planted-client-secret-7781';
  const privateKey = `0x${'5e'.repeat(32)}`;
  const pemBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDplanted';
  const pemKey = `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
  const accountNumber = '000123456789';
  const credentialId = 'cred_planted_subject_4410';

  it('keeps a planted secret, private key, and account number out of the bundle file, stdout, and stderr while keeping the redacted lines', async () => {
    const installed = installation();
    writeDaemonLog(installed.state, [
      JSON.stringify({
        context: { clientSecret, privateKey, accountNumber, venue: 'coinbase' },
        level: 'warn',
        msg: `payout prepared token=${clientSecret} with ${privateKey}`,
        timestamp: '2026-11-22T10:00:00.000Z',
      }),
      `Uncaught Error: payout failed account_number=${accountNumber} ${pemKey.replaceAll('\n', ' ')}`,
      `    at pay (${installed.env.HOME}/project/pay.js:3:9)`,
    ]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({
        auditPages: [
          [
            auditRecord(1, {
              scope: `bank-account-${accountNumber}`,
              actorId: credentialId,
              subjectCredentialIds: [credentialId],
            }),
          ],
        ],
      }),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    const written = readFileSync(installed.bundle, 'utf8');
    for (const planted of [clientSecret, privateKey, pemBody, accountNumber, credentialId]) {
      expect(written).not.toContain(planted);
      expect(result.out).not.toContain(planted);
      expect(result.err).not.toContain(planted);
    }
    expect(written).not.toContain(installed.env.HOME);
    const lines = bundleOf(installed.bundle).daemonLog;
    expect(lines).toEqual({
      kind: 'read',
      lines: [
        {
          kind: 'record',
          timestamp: '2026-11-22T10:00:00.000Z',
          level: 'warn',
          msg: 'payout prepared token=[REDACTED] with [REDACTED]',
          context: {
            clientSecret: '[REDACTED]',
            privateKey: '[REDACTED]',
            accountNumber: '[REDACTED]',
            venue: 'coinbase',
          },
        },
        {
          kind: 'text',
          text: 'Uncaught Error: payout failed account_number=[REDACTED] [REDACTED]',
        },
        { kind: 'text', text: '    at pay (<home>/project/pay.js:3:9)' },
      ],
    });
  });

  it.each([
    { where: 'inside the newest 200 lines', recordsAfter: 2 },
    { where: 'with its BEGIN line before the newest 200 lines', recordsAfter: 198 },
  ])('keeps a multi-line PEM private key out of the bundle $where', async ({ recordsAfter }) => {
    const installed = installation();
    writeDaemonLog(installed.state, [
      logLine(0),
      ...pemKey.split('\n'),
      ...Array.from({ length: recordsAfter }, (_, index) => logLine(index + 1)),
    ]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    const written = readFileSync(installed.bundle, 'utf8');
    expect(written).not.toContain(pemBody);
    expect(written).toContain(`scheduler tick ${String(recordsAfter)}`);
  });

  it('keeps planted secrets out of a JSON line without a message, an inspected error object, and a snake_case assignment', async () => {
    const installed = installation();
    const planted = ['tok_live_planted_1', 'cs_live_planted_2', 'cs_live_planted_3'];
    writeDaemonLog(installed.state, [
      JSON.stringify({ token: planted[0], level: 'error' }),
      `Error: provider refused { code: 'EAUTH', clientSecret: '${planted[1]}' }`,
      `refresh failed client_secret=${planted[2]}`,
    ]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    const written = readFileSync(installed.bundle, 'utf8');
    for (const value of planted) expect(written).not.toContain(value);
    expect(bundleOf(installed.bundle).daemonLog).toEqual({
      kind: 'read',
      lines: [
        { kind: 'json', value: { token: '[REDACTED]', level: 'error' } },
        {
          kind: 'text',
          text: "Error: provider refused { code: 'EAUTH', clientSecret: '[REDACTED]' }",
        },
        { kind: 'text', text: 'refresh failed client_secret=[REDACTED]' },
      ],
    });
  });
});

describe('stendar support-bundle without the daemon parts', () => {
  it.each([
    {
      record: 'does not name it',
      startTimeOf: () => '1',
      cause: 'run_state_unknown',
      reason: 'daemon_state_unknown',
    },
    {
      record: 'names it',
      startTimeOf: (pid: number) => defaultHostFacts.processStartTime(pid) ?? 'unknown',
      cause: 'not_responding',
      reason: 'daemon_not_answering',
    },
  ])(
    'explains the missing audit event types with the run state that its doctor report shows, when nothing listens, a process holds the daemon lock and the run record $record',
    async ({ startTimeOf, cause, reason }) => {
      const installed = installation();
      const holder = await holdDaemonLock(installed.state);
      writeRunRecord(installed.state, {
        version: 'daemon-process.v2',
        boot: defaultHostFacts.bootIdentity(),
        pid: holder.pid,
        startTimeTicks: startTimeOf(holder.pid),
        startedAt: '2026-11-22T10:00:00.000Z',
        end: { kind: 'started' },
      });

      const result = await bundleWith({
        env: installed.env,
        file: installed.bundle,
        login: answering({}),
        daemonAnswers: false,
        host: defaultHostFacts,
      });

      const bundle = bundleOf(installed.bundle);
      expect(bundle.audit).toEqual({ kind: 'not_read', reason });
      expect(bundle.doctor).toMatchObject({
        parts: matching.arrayContaining([matching.objectContaining({ cause })]),
      });
      expect(result.err).not.toContain('not running');
    },
  );

  it.each([
    {
      change: 'an install profile record appears',
      systemUnit: false,
      make: (installed: ReturnType<typeof installation>) => {
        writeFileSync(
          path.join(installed.root, 'config', 'install-profile.json'),
          `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: installed.state })}\n`,
        );
      },
    },
    {
      change: 'the unit file of the system service appears',
      systemUnit: true,
      make: () => undefined,
    },
  ])(
    'says it could not tell whether the daemon runs, and advises no start, when $change while it looks',
    async ({ systemUnit, make }) => {
      const installed = installation();
      let looked = false;

      const result = await bundleWith({
        env: installed.env,
        file: installed.bundle,
        login: refusingLogin,
        daemonAnswers: false,
        systemHost: { ...systemService('inactive'), installed: () => looked && systemUnit },
        whileLooking: () => {
          looked = true;
          make(installed);
        },
      });

      expect(looked).toBe(true);
      expect(result.code).toBe(0);
      const { audit, doctor } = bundleOf(installed.bundle);
      expect(audit).toEqual({ kind: 'not_read', reason: 'daemon_state_unknown' });
      expect(doctor).toMatchObject({
        parts: matching.arrayContaining([
          {
            kind: 'run_state',
            state: 'unknown',
            cause: 'run_state_unknown',
            needsAction: true,
            step: 'Run `stendar daemon status`. It names the process or file in the way and what to do about it.',
          },
        ]),
      });
      expect(result.err).toContain('because Stendar could not tell whether the daemon runs.');
      expect(`${JSON.stringify(doctor)}${result.err}`).not.toMatch(
        /not running|never_started|stendar daemon start|stendar setup/u,
      );
    },
  );

  it.each([
    { service: 'active', reason: 'daemon_not_answering' },
    { service: 'activating', reason: 'daemon_state_unknown' },
    { service: 'deactivating', reason: 'daemon_state_unknown' },
    { service: 'reloading', reason: 'daemon_state_unknown' },
    { service: 'inactive', reason: 'daemon_not_running' },
    { service: 'failed', reason: 'daemon_not_running' },
  ])(
    'explains the missing audit event types of a system service that systemd reports as $service with $reason',
    async ({ service, reason }) => {
      const installed = installation();

      await bundleWith({
        env: installed.env,
        file: installed.bundle,
        login: answering({}),
        daemonAnswers: 'unknown',
        systemHost: systemService(service),
      });

      expect(bundleOf(installed.bundle).audit).toEqual({ kind: 'not_read', reason });
    },
  );

  it.each(['inactive', 'failed'])(
    'says it could not tell whether the daemon runs, and gives the command for root and no start, when it runs without root beside a service that systemd reports as %s',
    async (state) => {
      const installed = installation();

      const result = await bundleWith({
        env: installed.env,
        file: installed.bundle,
        login: answering({}),
        daemonAnswers: 'unknown',
        systemHost: { ...systemService(state), uid: () => 1000 },
      });

      const { audit, doctor } = bundleOf(installed.bundle);
      expect(audit).toEqual({ kind: 'not_read', reason: 'daemon_state_unknown' });
      expect(doctor).toMatchObject({
        parts: matching.arrayContaining([
          {
            kind: 'service',
            state,
            cause: 'service_unknown',
            needsAction: true,
            step: 'Run `sudo stendar daemon status`. It names what is in the way and what to do about it.',
          },
        ]),
      });
      expect(`${JSON.stringify(doctor)}${result.err}`).not.toMatch(/not running|daemon start/u);
    },
  );

  it.each(['inactive', 'failed'])(
    'says it could not tell whether the daemon runs when systemd reports the service as %s and a process holds its lock',
    async (state) => {
      const installed = installation();
      const systemHost = systemService(state);
      await holdDaemonLock(systemHost.paths.stateDirectory);

      const result = await bundleWith({
        env: installed.env,
        file: installed.bundle,
        login: answering({}),
        daemonAnswers: 'unknown',
        systemHost,
      });

      const { audit, doctor } = bundleOf(installed.bundle);
      expect(audit).toEqual({ kind: 'not_read', reason: 'daemon_state_unknown' });
      expect(`${JSON.stringify(doctor)}${result.err}`).not.toMatch(/not running|daemon start/u);
    },
  );

  it('says it could not tell whether the daemon runs, never that it is not running, when the liveness check is inconclusive', async () => {
    const installed = installation();

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: 'unknown',
    });

    const bundle = bundleOf(installed.bundle);
    expect(bundle.audit).toEqual({ kind: 'not_read', reason: 'daemon_state_unknown' });
    expect(bundle.doctor).toMatchObject({
      parts: matching.arrayContaining([matching.objectContaining({ cause: 'run_state_unknown' })]),
    });
    expect(result.err).toContain('because Stendar could not tell whether the daemon runs.');
    expect(result.err).not.toContain('not running');
  });

  it('writes the host doctor parts and the log lines without logging in, and says why it read no audit event types, while the daemon is down', async () => {
    const installed = installation();
    writeDaemonLog(installed.state, [logLine(1)]);
    let loggedIn = false;

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: () => {
        loggedIn = true;
        return Effect.fail(new Error('login refused'));
      },
      daemonAnswers: false,
    });

    expect(result.code).toBe(0);
    expect(loggedIn).toBe(false);
    const bundle = bundleOf(installed.bundle);
    expect(bundle.audit).toEqual({ kind: 'not_read', reason: 'daemon_not_running' });
    expect(bundle.doctor).toMatchObject({
      parts: matching.arrayContaining([matching.objectContaining({ cause: 'never_started' })]),
    });
    expect(bundle.daemonLog).toEqual({
      kind: 'read',
      lines: [matching.objectContaining({ msg: 'scheduler tick 1' })],
    });
    expect(result.err).toContain(
      'It holds no audit event types, because the daemon is not running.',
    );
  });

  it('adds the login_refused doctor part and reads no audit event types when the login does not complete', async () => {
    const installed = installation();

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: refusingLogin,
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    const bundle = bundleOf(installed.bundle);
    expect(bundle.audit).toEqual({ kind: 'not_read', reason: 'login_refused' });
    expect(bundle.doctor).toMatchObject({
      parts: matching.arrayContaining([matching.objectContaining({ cause: 'login_refused' })]),
    });
    expect(result.err).toContain('It holds no audit event types, because the login was refused.');
  });

  it('writes an empty log section when the daemon has never written a log', async () => {
    const installed = installation();

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(bundleOf(installed.bundle).daemonLog).toEqual({ kind: 'read', lines: [] });
  });

  it('writes the bundle and keeps the other lines when one JSON line is nested too deeply to redact', async () => {
    const installed = installation();
    writeDaemonLog(installed.state, [
      logLine(1),
      `${'['.repeat(20_000)}${']'.repeat(20_000)}`,
      `${'['.repeat(5_000)}${']'.repeat(5_000)}`,
      `{"msg":"deep context","context":${'{"next":'.repeat(50_000)}"leaf"${'}'.repeat(50_000)}}`,
      logLine(2),
    ]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    expect(bundleOf(installed.bundle).daemonLog).toEqual({
      kind: 'read',
      lines: [
        matching.objectContaining({ msg: 'scheduler tick 1' }),
        { kind: 'text', text: '[a JSON log line Stendar could not redact, left out]' },
        { kind: 'text', text: '[a JSON log line Stendar could not redact, left out]' },
        { kind: 'text', text: '[a JSON log line Stendar could not redact, left out]' },
        matching.objectContaining({ msg: 'scheduler tick 2' }),
      ],
    });
  });

  it('does not wait on a daemon log path that is a FIFO and says the log is not a regular file', async () => {
    const installed = installation();
    execFileSync('mkfifo', [daemonLogPath(installed.state)]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    expect(bundleOf(installed.bundle).daemonLog).toEqual({
      kind: 'not_read',
      reason: 'unreadable',
      code: 'not a regular file',
    });
  });

  it('still writes the bundle and says why it holds no daemon log lines when the daemon log cannot be read', async () => {
    const installed = installation();
    const elsewhere = path.join(installed.root, 'elsewhere.log');
    writeFileSync(elsewhere, `${logLine(1)}\n`);
    symlinkSync(elsewhere, daemonLogPath(installed.state));

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(0);
    expect(bundleOf(installed.bundle).daemonLog).toEqual({
      kind: 'not_read',
      reason: 'unreadable',
      code: 'ELOOP',
    });
    expect(JSON.parse(result.out)).toMatchObject({ logLines: null });
    expect(result.err).toContain(
      'It holds no daemon log lines, because the daemon log could not be read (ELOOP).',
    );
  });

  it.each([
    [
      'invalid-override',
      (installed: ReturnType<typeof installation>) => ({
        ...installed.env,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative/state',
      }),
    ],
    [
      'unreadable-profile-record',
      (installed: ReturnType<typeof installation>) => {
        writeFileSync(path.join(installed.root, 'config', 'install-profile.json'), '{not json');
        return installed.env;
      },
    ],
  ])(
    'says the daemon log and audit were not read, rather than empty, when Stendar cannot locate the installation (%s)',
    async (code, environment) => {
      const installed = installation();
      writeDaemonLog(installed.state, [logLine(1)]);
      const env = environment(installed);

      const result = await bundleWith({
        env,
        file: installed.bundle,
        login: answering({}),
        daemonAnswers: true,
      });

      expect(result.code).toBe(0);
      expect(bundleOf(installed.bundle)).toMatchObject({
        daemonLog: { kind: 'not_read', reason: 'installation_not_located', code },
        audit: { kind: 'not_read', reason: 'installation_not_located' },
      });
      expect(JSON.parse(result.out)).toMatchObject({ logLines: null, auditRecords: null });
      expect(result.err).toContain(
        `It holds no daemon log lines, because Stendar could not locate this installation (${code}).`,
      );
      expect(result.err).toContain(
        'It holds no audit event types, because Stendar could not locate this installation.',
      );
    },
  );
});

describe('stendar support-bundle output', () => {
  it('prints the file and what it holds, says that Stendar sent nothing, and tells the user to email the file only if they choose to', async () => {
    const installed = installation();
    writeDaemonLog(installed.state, [logLine(1), logLine(2)]);

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: answering({ auditPages: [[auditRecord(1)]] }),
      daemonAnswers: true,
    });

    expect(JSON.parse(result.out)).toEqual({
      kind: 'support-bundle-written',
      file: installed.bundle,
      sentToStendar: false,
      logLines: 2,
      auditRecords: 1,
    });
    expect(result.err.split('\n')).toEqual([
      `Wrote the support bundle to ${installed.bundle}.`,
      'It holds the Stendar version, the platform, the stendar doctor report without its remote token rows, and the newest 2 daemon log lines after redaction.',
      'It also holds the event types and times of the newest 1 audit record it read, without amounts, addresses, or account identifiers.',
      nothingSentText,
      emailText,
      '',
    ]);
  });

  it('logs in to the installation whose daemon answered', async () => {
    const installed = installation();
    const loggedInTo: unknown[] = [];

    await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: (...login) => {
        loggedInTo.push(login[3]);
        return answering({})(...login);
      },
      daemonAnswers: true,
    });

    expect(loggedInTo).toEqual([
      matching.objectContaining({
        configDirectory: installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
        stateDirectory: installed.env.STENDAR_LOCAL_RUNTIME_STATE_DIR,
      }),
    ]);
  });

  it('refuses a file that already exists with exit 2, leaves it unchanged, and logs in to nothing', async () => {
    const installed = installation();
    writeFileSync(installed.bundle, 'notes the user keeps');
    let loggedIn = false;

    const result = await bundleWith({
      env: installed.env,
      file: installed.bundle,
      login: (...login) => {
        loggedIn = true;
        return answering({})(...login);
      },
      daemonAnswers: true,
    });

    expect(result.code).toBe(2);
    expect(loggedIn).toBe(false);
    expect(readFileSync(installed.bundle, 'utf8')).toBe('notes the user keeps');
    expect(result.err).toContain(
      `${installed.bundle} already exists. Choose a new file name; the support bundle never replaces a file.`,
    );
  });

  it('exits 3 and names the error code when the file cannot be created, such as in a missing directory', async () => {
    const installed = installation();
    const file = path.join(installed.root, 'missing', 'bundle.json');

    const result = await bundleWith({
      env: installed.env,
      file,
      login: answering({}),
      daemonAnswers: true,
    });

    expect(result.code).toBe(3);
    expect(existsSync(file)).toBe(false);
    expect(result.err).toContain(`The support bundle could not be written to ${file} (ENOENT).`);
  });
});

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const guard = fileURLToPath(new URL('./network-guard.ts', import.meta.url));
const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));

const guarded = (input: {
  readonly root: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: string;
}) =>
  new Promise<{ code: number | null; stderr: string; attempts: string }>((resolve, reject) => {
    const attemptsFile = path.join(input.root, 'network-attempts.log');
    writeFileSync(attemptsFile, '');
    const child = spawn(
      process.execPath,
      ['--import', tsxLoader, '--import', guard, ...input.args],
      {
        env: {
          ...input.env,
          PATH: process.env.PATH,
          STENDAR_NETWORK_ATTEMPTS_FILE: attemptsFile,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stderr, attempts: readFileSync(attemptsFile, 'utf8') });
    });
    child.stdin.end(input.stdin ?? '');
  });

describe('the network guard that the no-network tests rely on', () => {
  it('records a TCP connection, a DNS lookup, a UDP send, and a child process, so an empty record means none happened', async () => {
    const root = installation().root;
    const probe = [
      "import dgram from 'node:dgram';",
      "import dns from 'node:dns';",
      "import { execFileSync } from 'node:child_process';",
      "await fetch('http://127.0.0.1:65000/').catch(() => undefined);",
      "await dns.promises.lookup('example.invalid').catch(() => undefined);",
      "const udp = dgram.createSocket('udp4');",
      "try { udp.send('x', 65001, '127.0.0.1'); } catch {}",
      'udp.close();',
      "try { execFileSync('true'); } catch {}",
    ].join('\n');

    const run = await guarded({ root, args: ['--input-type=module', '--eval', probe] });

    expect(run.attempts.split('\n').filter(Boolean)).toEqual([
      'tcp connect 127.0.0.1:65000',
      'dns lookup via promise',
      'udp send',
      'child process execFileSync true',
    ]);
  }, 60_000);
});

const clockStabilityMilliseconds = 90_000;

describe('stendar support-bundle opens no network connection', () => {
  const passphrase = 'stendar-bundle-seed-passphrase-6604';
  const unlockPassphrase = 'stendar-bundle-unlock-passphrase';
  let live: ReturnType<typeof installation> | undefined;

  beforeAll(async () => {
    const installed = installation();
    roots.splice(roots.indexOf(installed.root), 1);
    const unlockFile = path.join(installed.root, 'unlock');
    writeFileSync(unlockFile, unlockPassphrase, { mode: 0o600 });
    const { streams } = capture();
    const code = await runIntegrationArgv(
      [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'decline',
        '--unlock-secret-fd',
        String(openSync(unlockFile, 'r')),
        '--automation',
      ],
      {
        stdin: Readable.from([Buffer.from(`${passphrase}\n`)]) as SecretInputStream,
        ...streams,
        env: installed.env,
        platform: 'linux',
        stdinIsTTY: false,
        nodeEngineRange: cliPackage.engines.node,
      },
    );
    if (code !== 0) throw new Error(`setup exited ${String(code)}`);
    live = installed;
  }, 180_000);

  afterAll(() => {
    if (live === undefined) return;
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(path.join(live.state, 'daemon-process.json'), 'utf8'),
      );
      if (
        isRecord(parsed) &&
        typeof parsed.pid === 'number' &&
        typeof parsed.startTimeTicks === 'string'
      ) {
        signalProcess({ pid: parsed.pid, startTime: parsed.startTimeTicks }, 'SIGKILL');
      }
    } finally {
      rmSync(live.root, { recursive: true, force: true });
    }
  });

  it('writes the bundle with no network connection, DNS lookup, or child process while the daemon is down', async () => {
    const installed = installation();

    const run = await guarded({
      root: installed.root,
      args: [builtCli, 'support-bundle', installed.bundle],
      env: installed.env,
    });

    expect({ code: run.code, attempts: run.attempts }).toEqual({ code: 0, attempts: '' });
    expect(bundleOf(installed.bundle).audit).toEqual({
      kind: 'not_read',
      reason: 'daemon_not_running',
    });
  }, 60_000);

  it('writes the bundle with no network connection, DNS lookup, or child process while it logs in to a live daemon and reads doctor and audit', async () => {
    if (live === undefined) throw new Error('the live daemon did not start');
    const installed = live;
    const attempt = async (index: number) => {
      const file = path.join(installed.root, 'out', `bundle-${String(index)}.json`);
      const run = await guarded({
        root: installed.root,
        args: [builtCli, 'support-bundle', file, '--automation'],
        env: installed.env,
        stdin: `${passphrase}\n`,
      });
      return { file, run };
    };
    const loginRefused = (written: string): boolean => {
      const audit = bundleOf(written).audit;
      return isRecord(audit) && audit.reason === 'login_refused';
    };
    const attempts: string[] = [];
    let index = 0;
    const { file, run } = await vi.waitFor(
      async () => {
        const written = await attempt(index);
        index += 1;
        attempts.push(written.run.attempts);
        if (written.run.code === 0 && loginRefused(written.file)) {
          throw new Error('the daemon refused the login while its clock settles');
        }
        return written;
      },
      { timeout: clockStabilityMilliseconds, interval: 5_000 },
    );

    expect({ code: run.code, attempts: attempts.join('') }).toEqual({ code: 0, attempts: '' });
    const bundle = bundleOf(file);
    expect(bundle.audit).toMatchObject({ kind: 'read', complete: true });
    expect(bundle.doctor).toMatchObject({
      parts: matching.arrayContaining([matching.objectContaining({ cause: 'running' })]),
    });
    expect(readFileSync(file, 'utf8')).not.toContain(passphrase);
  }, 180_000);
});
