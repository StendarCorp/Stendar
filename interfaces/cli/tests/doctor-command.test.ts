import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  lchownSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Command } from 'commander';
import { Effect } from 'effect';
import {
  agentRemoteTokenDigest,
  formatAgentRemoteTokenRecord,
  newAgentRemoteToken,
} from '@stendar/control/lifecycle';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { createCli } from '../src/cli.js';
import { encodeInstallationCertificate } from '../../../apps/local-runtime/src/adapters/installation-certificate.ts';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import type { ProcessSessionKey } from '../src/integration/session-key.js';
import {
  custodyRecordPath,
  isRecordedStartFailureReason,
  readDaemonRunRecord,
  recordEncryptedFileCustody,
  startFailureReasons,
  writeEnrollmentClient,
  type StartFailureReason,
} from '@stendar/client-protocol/installation';
import {
  doctorHostRows,
  registerDoctorCommand,
  writeDoctorReport,
  type DoctorLogin,
} from '../src/integration/doctor.js';
import {
  locateInstallationEndpoint,
  resolveIntegrationRuntime,
  runIntegrationArgv,
  type SecretInputStream,
} from '../src/integration/index.js';
import type { IntegrationRuntime } from '../src/integration/execute.js';
import { systemPaths, type SystemHost } from '../src/integration/system-install.js';
import { signalProcess } from '@stendar/control/resources/process-signal';
import { launchDaemonsWithWallClockAhead } from './wall-clock-ahead-daemons.ts';
import { matching } from '../../../tests/matchers.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const reviewNotice = 'Review this report before you send it to anyone.';
const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const stateDirectory = path.join(root, 'state');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(stateDirectory, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
  };
  const endpoint = locateInstallationEndpoint({ platform: 'linux', env });
  if (endpoint.kind !== 'located') throw new Error('test installation is not located');
  return {
    root,
    stateDirectory,
    env,
    trustRecordPath: endpoint.trustRecordPath,
    recordPath: path.join(stateDirectory, 'daemon-process.json'),
  };
};

const pemCertificate = (der: Uint8Array): string => {
  const lines =
    Buffer.from(der)
      .toString('base64')
      .match(/.{1,64}/gu) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
};

const writeValidTrustRecord = async (trustRecordPath: string): Promise<void> => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-doctor-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  mkdirSync(path.dirname(trustRecordPath), { recursive: true, mode: 0o700 });
  writeFileSync(
    trustRecordPath,
    JSON.stringify({
      certificatePem,
      generation: 1,
      publicKeyFingerprint: createHash('sha256')
        .update(
          new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }),
        )
        .digest('hex'),
    }),
  );
};

const writeRunRecord = (recordPath: string, end: unknown): void => {
  writeFileSync(
    recordPath,
    `${JSON.stringify({
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: recordedBoot },
      pid: 4321,
      startTimeTicks: '100',
      startedAt: '2026-10-26T12:00:00.000Z',
      end,
    })}\n`,
  );
};

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\nproc /proc proc rw,nosuid 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.15.1',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'interop is disabled' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'interop is disabled' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
  processStartTime: () => undefined,
  ...overrides,
});

const remoteCredentialId = (digit: string) => `ncr_${digit.repeat(32)}`;

const writeRemoteAgent = (
  configDirectory: string,
  name: string,
  input: { readonly credentialId: string; readonly tokenExpiresAt: Date },
): void => {
  const directory = path.join(configDirectory, 'agent-credentials');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(directory, `${name}.credential`),
    `stendar_credential_${input.credentialId}_${'S'.repeat(43)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(directory, `${name}.remote-token`),
    formatAgentRemoteTokenRecord({
      version: 1,
      sha256: agentRemoteTokenDigest(newAgentRemoteToken()),
      createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: input.tokenExpiresAt.toISOString(),
    }),
    { mode: 0o600 },
  );
};

const daysFromNow = (days: number): Date => new Date(Date.now() + days * 86_400_000);

const isoDay = (instant: Date): string => instant.toISOString().slice(0, 10);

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

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly host?: HostFacts;
    readonly platform?: NodeJS.Platform;
    readonly stdin?: string;
    readonly entry?: 'stendar';
    readonly systemHost?: SystemHost;
  },
) => {
  const { text, streams } = capture();
  const runtime = {
    stdin: Readable.from(
      input.stdin === undefined ? [] : [Buffer.from(input.stdin)],
    ) as SecretInputStream,
    ...streams,
    env: input.env,
    platform: input.platform ?? 'linux',
    stdinIsTTY: false,
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.systemHost === undefined ? {} : { systemHost: input.systemHost }),
  };
  if (input.entry === 'stendar') {
    await createCli({ integrationCommand: { runtime } }).parseAsync(argv, { from: 'user' });
  } else {
    text.code = await runIntegrationArgv(argv, {
      ...runtime,
      nodeEngineRange: cliPackage.engines.node,
    });
  }
  return text;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const envelopeOf = (stdout: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed)) throw new Error('stdout is not a JSON object');
  return parsed;
};

const partsOf = (report: unknown): readonly Record<string, unknown>[] => {
  if (!isRecord(report) || !Array.isArray(report.parts)) throw new Error('no parts in report');
  return report.parts.filter(isRecord);
};

describe('stendar doctor host checks', () => {
  it('reports the Node version in use against the CLI package engines range of >=26.15.1, with the install step below it', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);

    const observed = await Promise.all(
      ['v26.15.1', 'v27.0.0', 'v26.15.0', 'v25.99.0'].map(async (version) => {
        const { out } = await run(['doctor'], {
          env: installed.env,
          host: host({ nodeVersion: () => version }),
          entry: 'stendar',
        });
        return partsOf(envelopeOf(out).result).find((part) => part.kind === 'node');
      }),
    );

    const unsupported = (version: string) => ({
      kind: 'node',
      subjectLabel: version,
      state: 'unsupported',
      cause: 'node_unsupported',
      needsAction: true,
      step: 'Install a supported Node version, as the install guide says.',
    });
    expect(observed).toEqual([
      {
        kind: 'node',
        subjectLabel: 'v26.15.1',
        state: 'supported',
        cause: 'node_supported',
        needsAction: false,
      },
      {
        kind: 'node',
        subjectLabel: 'v27.0.0',
        state: 'supported',
        cause: 'node_supported',
        needsAction: false,
      },
      unsupported('v26.15.0'),
      unsupported('v25.99.0'),
    ]);
  });

  it('reports an absent trust record without action or step, so the run-state part gives the only step', async () => {
    const installed = installation();

    const { out, err } = await run(['doctor'], { env: installed.env, host: host() });

    expect(partsOf(envelopeOf(out).result).find((part) => part.kind === 'trust_record')).toEqual({
      kind: 'trust_record',
      state: 'absent',
      cause: 'trust_record_absent',
      needsAction: false,
    });
    expect(err).toBe(
      [
        `run_state never_started: Run \`stendar setup\` before enrollment, or \`stendar daemon start\` after it. ${secretText}`,
        reviewNotice,
        '',
      ].join('\n'),
    );
  });

  it('reports the trust record as absent without action or step when a relative directory variable leaves its location unresolved, so the layout part gives the only fix', async () => {
    const installed = installation();

    const { out, err } = await run(['doctor'], {
      env: { ...installed.env, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: 'relative/config' },
      host: host(),
    });

    expect(partsOf(envelopeOf(out).result).find((part) => part.kind === 'trust_record')).toEqual({
      kind: 'trust_record',
      state: 'absent',
      cause: 'trust_record_absent',
      needsAction: false,
    });
    expect(err).not.toContain('trust_record');
    expect(err).toContain(
      'layout layout_override_invalid: Set the state and config directory variables to absolute paths, or unset them.',
    );
  });

  it('reports a trust record that parses as valid and a malformed one as invalid with the support step', async () => {
    const valid = installation();
    await writeValidTrustRecord(valid.trustRecordPath);
    const malformed = installation();
    mkdirSync(path.dirname(malformed.trustRecordPath), { recursive: true });
    writeFileSync(malformed.trustRecordPath, '{"certificatePem":"not a certificate"}');

    const observed = await Promise.all(
      [valid, malformed].map(async (installed) => {
        const { out } = await run(['doctor'], { env: installed.env, host: host() });
        return partsOf(envelopeOf(out).result).find((part) => part.kind === 'trust_record');
      }),
    );

    expect(observed).toEqual([
      { kind: 'trust_record', state: 'valid', cause: 'trust_record_valid', needsAction: false },
      {
        kind: 'trust_record',
        state: 'invalid',
        cause: 'trust_record_invalid',
        needsAction: true,
        step: 'Send this report to support.',
      },
    ]);
  });

  it('reports a trust record path that exists but cannot be read, such as a symbolic link loop, as invalid with the support step rather than absent', async () => {
    const installed = installation();
    const directory = path.dirname(installed.trustRecordPath);
    mkdirSync(directory, { recursive: true });
    const loop = path.join(directory, 'loop');
    symlinkSync(installed.trustRecordPath, loop);
    symlinkSync(loop, installed.trustRecordPath);

    const { out } = await run(['doctor'], { env: installed.env, host: host() });

    expect(partsOf(envelopeOf(out).result).find((part) => part.kind === 'trust_record')).toEqual({
      kind: 'trust_record',
      state: 'invalid',
      cause: 'trust_record_invalid',
      needsAction: true,
      step: 'Send this report to support.',
    });
  });
});

describe('stendar doctor exclusions with the daemon down', () => {
  it('keeps the Linux user, the host name, and every installation path out of stdout and stderr on native Linux', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);

    const { out, err } = await run(['doctor'], {
      env: installed.env,
      host: host({ linuxUser: () => 'jdoe-wombat-seed-user' }),
    });

    for (const value of ['jdoe-wombat-seed-user', hostname(), installed.root]) {
      expect(`${out}${err}`.includes(value), value).toBe(false);
    }
  });
});

describe('stendar doctor layout check', () => {
  const layoutPart = async (env: NodeJS.ProcessEnv, facts: HostFacts = host()) => {
    const { out } = await run(['doctor'], { env, host: facts });
    return partsOf(envelopeOf(out).result).find((part) => part.kind === 'layout');
  };

  it('reports the default layout when no directory variable is set', async () => {
    const installed = installation();

    expect(await layoutPart({ HOME: path.join(installed.root, 'home') })).toEqual({
      kind: 'layout',
      state: 'default',
      cause: 'layout_default',
      needsAction: false,
    });
  });

  it('reports an override without action when a directory variable names an absolute path', async () => {
    const installed = installation();

    expect(await layoutPart(installed.env)).toEqual({
      kind: 'layout',
      state: 'override',
      cause: 'layout_override',
      needsAction: false,
    });
  });

  it('reports a relative directory variable as an invalid override with the step to fix it', async () => {
    const installed = installation();

    expect(
      await layoutPart({ ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative/state' }),
    ).toEqual({
      kind: 'layout',
      state: 'invalid',
      cause: 'layout_override_invalid',
      needsAction: true,
      step: 'Set the state and config directory variables to absolute paths, or unset them.',
    });
  });

  it('reports a state directory on a Windows drive mount with the step to move it, without naming the path', async () => {
    const installed = installation();
    const table = `/dev/sdc / ext4 rw,relatime 0 0\nC:\\134 ${installed.root} 9p rw,aname=drvfs;path=C:\\134 0 0\n`;

    const { out, err } = await run(['doctor'], {
      env: installed.env,
      host: host({ mountTable: () => table }),
    });

    expect(partsOf(envelopeOf(out).result).find((part) => part.kind === 'layout')).toEqual({
      kind: 'layout',
      state: 'windows_mounted',
      cause: 'windows_mounted_directory',
      needsAction: true,
      step: 'Choose a directory in the Linux file system and set the state or config directory variable to it.',
    });
    expect(`${out}${err}`.includes(installed.root)).toBe(false);
  });
});

describe('stendar doctor directory check', () => {
  const directoryParts = async (env: NodeJS.ProcessEnv) => {
    const { out, err } = await run(['doctor'], { env, host: host() });
    return {
      said: `${out}${err}`,
      parts: partsOf(envelopeOf(out).result).filter((part) => part.kind === 'directory'),
    };
  };

  const openDirectories = (directories: readonly string[], mode: number): void => {
    for (const directory of directories) {
      mkdirSync(directory, { recursive: true });
      chmodSync(directory, mode);
    }
  };

  it('names each Stendar directory in the home directory that other accounts can open, with the step to close it', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-open-'));
    roots.push(root);
    const config = path.join(root, '.config', 'stendar-dev');
    const state = path.join(root, '.local', 'state', 'stendar-dev');
    openDirectories(
      [
        config,
        path.join(config, 'agent-credentials'),
        state,
        path.join(state, 'audit-exports'),
        path.join(state, 'ipc'),
      ],
      0o755,
    );

    const { said, parts } = await directoryParts({ HOME: root });

    const step = (named: string) =>
      `Run \`chmod 700\` on this directory: \`${named}\`. The daemon also closes it to other accounts each time it starts.`;
    expect(parts).toEqual(
      [
        'state directory (~/.local/state/stendar-dev)',
        'config directory (~/.config/stendar-dev)',
        'agent credentials directory (~/.config/stendar-dev/agent-credentials)',
        'audit export directory (~/.local/state/stendar-dev/audit-exports)',
        'socket directory (~/.local/state/stendar-dev/ipc)',
      ].map((named) => ({
        kind: 'directory',
        state: 'open',
        cause: 'directory_open',
        subjectLabel: named,
        needsAction: true,
        step: step(named),
      })),
    );
    expect(said).not.toContain(root);
  });

  it('names a directory outside the home directory without its path', async () => {
    const installed = installation();
    openDirectories([path.join(installed.root, 'config')], 0o710);

    const { said, parts } = await directoryParts(installed.env);

    expect(parts).toMatchObject([{ cause: 'directory_open', subjectLabel: 'config directory' }]);
    expect(said).not.toContain(installed.root);
  });

  it('names a directory without its path when the configured path does not show where it is', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-named-'));
    roots.push(root);
    const home = path.join(root, 'home');
    openDirectories([home, path.join(root, 'elsewhere')], 0o755);

    const { said, parts } = await directoryParts({
      HOME: home,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `${home}/../elsewhere`,
    });

    expect(parts).toMatchObject([{ cause: 'directory_open', subjectLabel: 'config directory' }]);
    expect(said).not.toContain('elsewhere');
  });

  const replaceStep = (named: string) =>
    `Stendar cannot close this to other accounts, because it is not a directory that your account owns: \`${named}\`. Run \`stendar daemon stop\`, put a directory that your account owns in its place, move into it what Stendar keeps there, then run \`stendar daemon start\`. If another account runs Stendar, run \`stendar doctor\` as that account instead.`;

  it.each(['', '/'])(
    'says how to replace a linked config directory configured with the ending "%s"',
    async (suffix) => {
      const installed = installation();
      const elsewhere = path.join(installed.root, 'elsewhere');
      const config = path.join(installed.root, 'config');
      openDirectories([elsewhere, path.join(elsewhere, 'agent-credentials')], 0o755);
      symlinkSync(elsewhere, config);

      const { parts } = await directoryParts({
        ...installed.env,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `${config}${suffix}`,
      });

      expect(parts).toEqual([
        {
          kind: 'directory',
          state: 'link',
          cause: 'directory_unsupported',
          subjectLabel: 'config directory',
          needsAction: true,
          step: replaceStep('config directory'),
        },
      ]);
    },
  );

  it('says that the config path is not a directory, beside the profile record it cannot read', async () => {
    const installed = installation();
    writeFileSync(path.join(installed.root, 'config'), '');

    const { out } = await run(['doctor'], { env: installed.env, host: host() });
    const parts = partsOf(envelopeOf(out).result);

    expect(parts.filter((part) => part.kind === 'directory')).toEqual([
      {
        kind: 'directory',
        state: 'not_a_directory',
        cause: 'directory_unsupported',
        subjectLabel: 'config directory',
        needsAction: true,
        step: replaceStep('config directory'),
      },
    ]);
    expect(parts.find((part) => part.kind === 'layout')).toMatchObject({
      cause: 'profile_record_unreadable',
    });
  });

  it('reports nothing for directories that only their owner can open', async () => {
    const installed = installation();
    openDirectories([path.join(installed.root, 'config'), installed.stateDirectory], 0o700);

    expect((await directoryParts(installed.env)).parts).toEqual([]);
  });
});

describe('stendar doctor install profile', () => {
  const systemHost = (
    serviceState: string,
    unlock: {
      readonly locked?: boolean;
      readonly unattended?: boolean;
      readonly tpm2?: boolean;
      readonly clientAccounts?: Readonly<
        Record<string, { readonly uid: number; readonly gids: string; readonly groups: string }>
      >;
      readonly openServiceFiles?: boolean;
      readonly readableServiceFile?: boolean;
    } = {},
  ): SystemHost => {
    const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-system-'));
    roots.push(root);
    const paths = {
      ...systemPaths,
      lockMarkerPath: path.join(root, 'runtime-locked'),
      encryptedCredentialDirectory: path.join(root, 'credstore.encrypted'),
      configDirectory: path.join(root, 'etc-stendar'),
      stateDirectory: path.join(root, 'var-lib-stendar'),
    };
    mkdirSync(paths.configDirectory, { mode: 0o700 });
    mkdirSync(paths.stateDirectory, { mode: 0o700 });
    if (unlock.openServiceFiles === true) chmodSync(paths.stateDirectory, 0o755);
    if (unlock.readableServiceFile === true) {
      chmodSync(paths.configDirectory, 0o711);
      writeFileSync(path.join(paths.configDirectory, 'custody.json'), '{}\n', { mode: 0o644 });
    }
    const accounts = unlock.clientAccounts ?? {};
    if (unlock.locked === true) writeFileSync(paths.lockMarkerPath, '{}\n');
    if (unlock.unattended === true) {
      mkdirSync(paths.encryptedCredentialDirectory);
      writeFileSync(path.join(paths.encryptedCredentialDirectory, 'stendar.unlock-key'), 'sealed');
    }
    return {
      installed: () => true,
      uid: () => 0,
      superuser: 0,
      arch: 'x64',
      glibc: true,
      paths,
      run: async (command, args) => {
        const line = [command, ...args].join(' ');
        if (line === 'systemctl is-active stendar.service') {
          return { code: serviceState === 'active' ? 0 : 3, stdout: `${serviceState}\n` };
        }
        if (line === 'getent group stendar-clients') {
          return { code: 0, stdout: `stendar-clients:x:990:${Object.keys(accounts).join(',')}\n` };
        }
        const account = accounts[args.at(-1) ?? ''];
        if (account !== undefined && line.startsWith('getent passwd ')) {
          return { code: 0, stdout: `${args[1]}:x:${String(account.uid)}:990::/home/a:/bin/sh\n` };
        }
        if (account !== undefined && line.startsWith('id -G ')) {
          return { code: 0, stdout: `${account.gids}\n` };
        }
        if (account !== undefined && line.startsWith('id -Gn ')) {
          return { code: 0, stdout: `${account.groups}\n` };
        }
        if (line === 'systemd-creds has-tpm2') {
          return unlock.tpm2 === true
            ? { code: 0, stdout: 'yes\n' }
            : { code: 27, stdout: 'partial\n' };
        }
        return { code: 127, stdout: '' };
      },
      chown: () => undefined,
    };
  };

  const partsFor = async (input: { readonly systemHost?: SystemHost }) => {
    const installed = installation();
    const { out } = await run(['doctor'], { env: installed.env, host: host(), ...input });
    return partsOf(envelopeOf(out).result);
  };

  it('reports the same-user profile and the layout part when no system install is present', async () => {
    const parts = await partsFor({});

    expect(parts.find((part) => part.kind === 'profile')).toEqual({
      kind: 'profile',
      state: 'same_user',
      cause: 'profile_same_user',
      needsAction: false,
    });
    expect(parts.some((part) => part.kind === 'layout')).toBe(true);
    expect(parts.some((part) => part.kind === 'service')).toBe(false);
  });

  const agentComputerHome = (record: string) => {
    const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-agent-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const config = path.join(root, 'config');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(config, { mode: 0o700 });
    writeFileSync(path.join(config, 'install-profile.json'), record.replaceAll('HOME', home));
    return { HOME: home, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config };
  };

  it("reports the agent's own computer profile first, with its state directory and the short statements", async () => {
    const env = agentComputerHome(
      '{"version":"install-profile.v1","profile":"agent-computer","stateDirectory":"HOME/stendar/state"}\n',
    );
    const { out, err } = await run(['doctor'], { env, host: host() });
    const parts = partsOf(envelopeOf(out).result);

    expect(parts[0]).toEqual({
      kind: 'profile',
      subjectLabel: 'state in ~/stendar/state',
      state: 'agent_computer',
      cause: 'profile_agent_computer',
      needsAction: false,
      step: 'If no AI agent controls this computer, run `stendar setup --profile same-user` to switch profiles.',
    });
    expect(parts.find((part) => part.kind === 'layout')).toEqual({
      kind: 'layout',
      state: 'recorded',
      cause: 'layout_recorded',
      needsAction: false,
    });
    expect(err.split('\n').slice(0, 5)).toEqual([
      "Install profile: agent's own computer, state in ~/stendar/state.",
      'Policy and live limits apply when an agent uses Stendar. The audit log records what happened.',
      'A hostile agent is not stopped: it can rewrite the database, read credentials and replace the launcher.',
      'The provider that runs this computer can read everything on it.',
      'The only hard limit is the venue key and the portfolio it trades.',
    ]);
    expect(`${out}${err}`).not.toContain(env.HOME);
  });

  it('names an unreadable install profile record in place of the profile part', async () => {
    const env = agentComputerHome('{"profile":"agent-computer"}\n');
    const { out, err } = await run(['doctor'], { env, host: host() });
    const parts = partsOf(envelopeOf(out).result);

    expect(parts.some((part) => part.kind === 'profile')).toBe(false);
    expect(parts.find((part) => part.kind === 'layout')).toMatchObject({
      cause: 'profile_record_unreadable',
      needsAction: true,
    });
    expect(parts.some((part) => part.kind === 'run_state')).toBe(false);
    expect(err).not.toContain('Install profile');
  });

  it('reports the system profile with the service state in place of the layout and run-state parts', async () => {
    const parts = await partsFor({ systemHost: systemHost('active') });

    expect(parts.find((part) => part.kind === 'profile')).toEqual({
      kind: 'profile',
      state: 'system_service',
      cause: 'profile_system',
      needsAction: false,
    });
    expect(parts.find((part) => part.kind === 'service')).toEqual({
      kind: 'service',
      state: 'active',
      cause: 'service_active',
      needsAction: false,
    });
    expect(parts.some((part) => part.kind === 'layout')).toBe(false);
  });

  it('gives the step for each stopped or unknown service state', async () => {
    const observed = await Promise.all(
      ['activating', 'inactive', 'failed', 'reloading'].map(async (state) =>
        (await partsFor({ systemHost: systemHost(state) })).find((part) => part.kind === 'service'),
      ),
    );

    expect(observed).toEqual([
      {
        kind: 'service',
        state: 'activating',
        cause: 'service_starting',
        needsAction: false,
        step: 'Wait a moment, then run `stendar doctor` again.',
      },
      {
        kind: 'service',
        state: 'inactive',
        cause: 'service_inactive',
        needsAction: true,
        step: 'Run `sudo stendar daemon start`.',
      },
      {
        kind: 'service',
        state: 'failed',
        cause: 'service_failed',
        needsAction: true,
        step: 'Run `sudo stendar daemon start`. If it fails again, read the reason with `sudo tail /var/lib/stendar/daemon-stderr.log`.',
      },
      {
        kind: 'service',
        state: 'unknown',
        cause: 'service_unknown',
        needsAction: true,
        step: 'Run `systemctl status stendar.service`, then send this report to support.',
      },
    ]);
  });

  it('reports a locked service with the unlock step and the passphrase unlock source', async () => {
    const parts = await partsFor({ systemHost: systemHost('active', { locked: true }) });

    expect(parts.find((part) => part.kind === 'service')).toEqual({
      kind: 'service',
      state: 'locked',
      cause: 'service_locked',
      needsAction: true,
      step: `Run \`sudo stendar daemon unlock\` and type the unlock passphrase. ${secretText}`,
    });
    expect(parts.filter((part) => part.kind === 'unlock')).toEqual([
      { kind: 'unlock', state: 'passphrase', cause: 'unlock_passphrase', needsAction: false },
    ]);
  });

  it('reports no agent account part when no account is root, privileged or able to read the service files', async () => {
    const parts = await partsFor({
      systemHost: systemHost('active', {
        clientAccounts: {
          'agent-one': { uid: 52001, gids: '52001 990', groups: 'agent-one stendar-clients' },
        },
      }),
    });

    expect(parts.filter((part) => part.kind === 'agent_account')).toEqual([]);
  });

  it('warns about an agent account that can read a file inside a service directory it cannot list', async () => {
    const parts = await partsFor({
      systemHost: systemHost('active', {
        readableServiceFile: true,
        clientAccounts: {
          'agent-one': { uid: 52001, gids: '52001 990', groups: 'agent-one stendar-clients' },
        },
      }),
    });

    expect(
      parts
        .filter((part) => part.kind === 'agent_account')
        .map(({ cause, subjectLabel }) => ({ cause, subjectLabel })),
    ).toEqual([
      {
        cause: 'agent_account_reads_service_files',
        subjectLabel: matching.stringMatching(/^agent-one \(.*etc-stendar\)$/u),
      },
    ]);
  });

  it('warns about an agent account that is root, in a group that can become root, or able to read the service files', async () => {
    const parts = await partsFor({
      systemHost: systemHost('active', {
        openServiceFiles: true,
        clientAccounts: {
          root: { uid: 0, gids: '0 990', groups: 'root stendar-clients' },
          'agent-sudo': {
            uid: 52002,
            gids: '52002 27 990',
            groups: 'agent-sudo sudo stendar-clients',
          },
        },
      }),
    });

    expect(
      parts
        .filter((part) => part.kind === 'agent_account')
        .map(({ cause, subjectLabel, needsAction }) => ({ cause, subjectLabel, needsAction })),
    ).toEqual([
      { cause: 'agent_account_root', subjectLabel: 'root', needsAction: true },
      {
        cause: 'agent_account_reads_service_files',
        subjectLabel: matching.stringMatching(/^root \(.*etc-stendar, .*var-lib-stendar\)$/u),
        needsAction: true,
      },
      { cause: 'agent_account_privileged', subjectLabel: 'agent-sudo (sudo)', needsAction: true },
      {
        cause: 'agent_account_reads_service_files',
        subjectLabel: matching.stringMatching(/^agent-sudo \(.*var-lib-stendar\)$/u),
        needsAction: true,
      },
    ]);
  });

  describe('service directories', () => {
    const thisUid = process.getuid?.() ?? -1;
    const thisGid = process.getegid?.() ?? -1;
    const serviceUid = thisUid === 0 ? 991 : thisUid;

    const serviceDirectoryParts = async (input: {
      readonly socketMode: number;
      readonly clientGid: number;
      readonly serviceUid: number | 'missing';
      readonly linkedConfig?: boolean;
    }) => {
      const service = systemHost('active', { openServiceFiles: true });
      const runtimeDirectory = path.join(path.dirname(service.paths.stateDirectory), 'run-stendar');
      mkdirSync(runtimeDirectory);
      chmodSync(runtimeDirectory, input.socketMode);
      if (input.linkedConfig === true) {
        renameSync(service.paths.configDirectory, `${service.paths.configDirectory}-moved`);
        symlinkSync(`${service.paths.configDirectory}-moved`, service.paths.configDirectory);
      }
      for (const directory of [
        runtimeDirectory,
        service.paths.stateDirectory,
        service.paths.configDirectory,
      ]) {
        lchownSync(directory, serviceUid, thisGid);
      }
      const parts = await partsFor({
        systemHost: {
          ...service,
          paths: { ...service.paths, socketPath: path.join(runtimeDirectory, 'runtime.sock') },
          run: async (command, args) => {
            const line = [command, ...args].join(' ');
            if (line === 'getent passwd stendar' && input.serviceUid !== 'missing') {
              return {
                code: 0,
                stdout: `stendar:x:${String(input.serviceUid)}:991::/var/lib/stendar:/usr/sbin/nologin\n`,
              };
            }
            return line === 'getent group stendar-clients'
              ? { code: 0, stdout: `stendar-clients:x:${String(input.clientGid)}:\n` }
              : service.run(command, args);
          },
        },
      });
      return parts.filter((part) => part.kind === 'directory');
    };
    const open = (named: string) => ({
      kind: 'directory',
      state: 'open',
      cause: 'service_directory_open',
      subjectLabel: named,
      needsAction: true,
      step: `Run \`sudo stendar daemon stop\`, replace any directory that doctor says to replace, then run \`sudo stendar daemon start\`. When the service starts, it closes this directory to other accounts: \`${named}\`.`,
    });

    it.each([
      { socketMode: 0o750, clientGid: thisGid, named: ['state directory'] },
      { socketMode: 0o755, clientGid: thisGid, named: ['state directory', 'socket directory'] },
      { socketMode: 0o750, clientGid: thisGid + 1, named: ['state directory', 'socket directory'] },
    ])(
      'names $named for socket mode $socketMode and client group $clientGid',
      async ({ socketMode, clientGid, named }) => {
        expect(await serviceDirectoryParts({ socketMode, clientGid, serviceUid })).toEqual(
          named.map(open),
        );
      },
    );

    it('asks to replace a linked directory before the restart that closes an open one', async () => {
      const parts = await serviceDirectoryParts({
        socketMode: 0o750,
        clientGid: thisGid,
        serviceUid,
        linkedConfig: true,
      });

      expect(parts).toEqual([
        open('state directory'),
        {
          kind: 'directory',
          state: 'link',
          cause: 'service_directory_unsupported',
          subjectLabel: 'config directory',
          needsAction: true,
          step: 'Stendar cannot close this to other accounts, because it is not a directory that the `stendar` account owns: `config directory`. Run `sudo stendar daemon stop`, put a directory that the `stendar` account owns in its place, move into it what Stendar keeps there, then run `sudo stendar daemon start`.',
        },
      ]);
    });

    it.each(['missing', 0] as const)(
      'says it could not check them when the service account is %s',
      async (uid) => {
        const parts = await serviceDirectoryParts({
          socketMode: 0o755,
          clientGid: thisGid,
          serviceUid: uid,
        });

        expect(parts.map(({ cause, needsAction }) => ({ cause, needsAction }))).toEqual(
          ['state', 'config', 'socket'].map(() => ({
            cause: 'service_directory_unverified',
            needsAction: false,
          })),
        );
      },
    );
  });

  it.each([
    [true, 'unattended_tpm2'],
    [false, 'unattended_host_key'],
  ] as const)('reports unattended start, with a TPM2 sealing its key: %s', async (tpm2, cause) => {
    const parts = await partsFor({ systemHost: systemHost('active', { unattended: true, tpm2 }) });

    expect(parts.filter((part) => part.kind === 'unlock')).toEqual([
      { kind: 'unlock', state: 'unattended', cause, needsAction: false },
    ]);
  });
});

describe('the doctor report on stderr', () => {
  const written = (parts: readonly Record<string, unknown>[]) => {
    const { text, streams } = capture();
    writeDoctorReport({
      runtime: streams,
      parts: parts.map((part) => ({
        kind: 'capability_family',
        state: 'active',
        cause: 'family_active',
        needsAction: false,
        ...part,
      })),
      daemonPartsRead: true,
    });
    return text;
  };

  it('exits 5 when doctor read the daemon parts and one part needs action', () => {
    const { code } = written([
      { subjectId: 'lifecycle' },
      { subjectId: 'payments', state: 'paused', cause: 'family_paused', needsAction: true },
    ]);

    expect(code).toBe(5);
  });
});

describe('stendar doctor with the daemon down', () => {
  it('reports an expired remote token with the rotate step, and its credential as not checked', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    const expired = daysFromNow(-1);
    writeRemoteAgent(String(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR), 'grok-bot', {
      credentialId: remoteCredentialId('1'),
      tokenExpiresAt: expired,
    });

    const { out, err } = await run(['doctor'], { env: installed.env, host: host() });

    const step =
      "The HTTP server refuses this token. Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install), and give the new token to the agent's host.";
    expect(partsOf(envelopeOf(out).result)).toContainEqual({
      kind: 'remote_token',
      subjectLabel: `grok-bot: token until ${isoDay(expired)}, credential ${remoteCredentialId('1')} not checked`,
      state: 'expired',
      cause: 'remote_token_expired',
      needsAction: true,
      step,
    });
    expect(err).toContain(`remote_token remote_token_expired: ${step}\n`);
    expect(`${out}${err}`).not.toContain(String(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR));
  });

  it('exits 5 and prints the report as the envelope result on one stdout line when the daemon never started', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);

    const { code, out } = await run(['doctor'], { env: installed.env, host: host() });

    expect(code).toBe(5);
    expect(out.endsWith('\n')).toBe(true);
    expect(out.slice(0, -1).includes('\n')).toBe(false);
    const envelope = envelopeOf(out);
    expect(envelope.requestId).toMatch(/^req_[0-9a-f]{32}$/u);
    expect(envelope.result).toMatchObject({ kind: 'doctor' });
    expect(partsOf(envelope.result)).toContainEqual({
      kind: 'run_state',
      state: 'never_started',
      cause: 'never_started',
      needsAction: true,
      step: `Run \`stendar setup\` before enrollment, or \`stendar daemon start\` after it. ${secretText}`,
    });
  });

  it('writes one stderr line for each part that needs action and then the review notice', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);

    const { err } = await run(['doctor'], { env: installed.env, host: host() });

    expect(err).toBe(
      [
        `run_state never_started: Run \`stendar setup\` before enrollment, or \`stendar daemon start\` after it. ${secretText}`,
        reviewNotice,
        '',
      ].join('\n'),
    );
  });

  it('exits 5 with only the review notice on stderr for a daemon a human stopped, because doctor could not read the daemon parts', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeRunRecord(installed.recordPath, { kind: 'stopped' });

    const { code, out, err } = await run(['doctor'], { env: installed.env, host: host() });

    expect(code).toBe(5);
    expect(partsOf(envelopeOf(out).result)).toContainEqual({
      kind: 'run_state',
      state: 'stopped',
      cause: 'stopped',
      needsAction: false,
      step: `Run \`stendar daemon start\`. ${secretText}`,
    });
    expect(err).toBe(`${reviewNotice}\n`);
  });

  it('reports a daemon recorded as started under an earlier boot as not started since the restart, with the start step', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeRunRecord(installed.recordPath, { kind: 'started' });

    const { out } = await run(['doctor'], {
      env: installed.env,
      host: host({
        bootIdentity: () => ({ kind: 'known', id: '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3' }),
      }),
    });

    expect(partsOf(envelopeOf(out).result)).toContainEqual({
      kind: 'run_state',
      state: 'not_started_since_restart',
      cause: 'not_started_since_restart',
      needsAction: true,
      step: `Run \`stendar daemon start\`. ${secretText}`,
    });
  });

  it('reports a recorded daemon process that still exists but does not answer liveness as not responding, with the stop and start step', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeRunRecord(installed.recordPath, { kind: 'started' });

    const { out } = await run(['doctor'], {
      env: installed.env,
      host: host({ processStartTime: (pid) => (pid === 4321 ? '100' : undefined) }),
    });

    expect(partsOf(envelopeOf(out).result)).toContainEqual({
      kind: 'run_state',
      state: 'not_responding',
      cause: 'not_responding',
      needsAction: true,
      step: `Run \`stendar daemon stop\`, then \`stendar daemon start\`. ${secretText}`,
    });
  });

  it('reports a failed start as a run-state part that needs action and a start-failure part that carries the step of its reason', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeRunRecord(installed.recordPath, { kind: 'failed_to_start', reason: 'untyped' });

    const { out, err } = await run(['doctor'], { env: installed.env, host: host() });

    const parts = partsOf(envelopeOf(out).result);
    const runState = parts.findIndex((part) => part.kind === 'run_state');
    expect(parts.slice(runState, runState + 2)).toEqual([
      { kind: 'run_state', state: 'failed_to_start', cause: 'failed_to_start', needsAction: true },
      {
        kind: 'start_failure',
        state: 'failed_to_start',
        cause: 'untyped',
        needsAction: true,
        step: 'Review the daemon log in the state directory, then send this report to support.',
      },
    ]);
    expect(err).toBe(
      [
        'run_state failed_to_start',
        'start_failure untyped: Review the daemon log in the state directory, then send this report to support.',
        reviewNotice,
        '',
      ].join('\n'),
    );
  });
});

const startFailureRows = doctorHostRows.filter((row) => row.partKind === 'start_failure');

const renderedStep = (step: (typeof startFailureRows)[number]['step']): string | undefined =>
  step === null ? undefined : step.secret ? `${step.text} ${secretText}` : step.text;

const startFailurePartOf = (out: string) =>
  partsOf(envelopeOf(out).result).find((part) => part.kind === 'start_failure');

describe('stendar doctor for each recorded start failure', () => {
  it('registers one start-failure row for each code that the daemon or the launcher records', () => {
    expect(new Set(startFailureRows.map((row) => row.cause))).toEqual(new Set(startFailureReasons));
  });

  it.each(startFailureRows.filter((row) => isRecordedStartFailureReason(row.cause)))(
    'shows a start recorded as failed with $cause as that row, with its step',
    async (row) => {
      const installed = installation();
      await writeValidTrustRecord(installed.trustRecordPath);
      writeRunRecord(installed.recordPath, {
        kind: 'failed_to_start',
        reason: row.cause,
      });

      const { out } = await run(['doctor'], {
        env: installed.env,
        host: host(),
      });

      expect(startFailurePartOf(out)).toEqual({
        kind: 'start_failure',
        state: 'failed_to_start',
        cause: row.cause,
        needsAction: row.needsAction,
        step: renderedStep(row.step),
      });
    },
  );

  it('shows a readiness timeout with the step to start again and the secret guidance', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeRunRecord(installed.recordPath, {
      kind: 'failed_to_start',
      reason: 'readiness_timeout',
    });

    const { out } = await run(['doctor'], { env: installed.env, host: host() });

    expect(startFailurePartOf(out)).toMatchObject({
      cause: 'readiness_timeout',
      needsAction: true,
      step: `Run \`stendar daemon start\` again. If it fails again, send this report to support. ${secretText}`,
    });
  });

  it('shows a start that failed before any daemon process existed, from a record without a process identity', async () => {
    const installed = installation();
    await writeValidTrustRecord(installed.trustRecordPath);
    writeFileSync(
      installed.recordPath,
      `${JSON.stringify({
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: recordedBoot },
        startedAt: '2026-10-26T12:00:00.000Z',
        end: { kind: 'failed_to_start', reason: 'release_files_missing' },
      })}\n`,
    );

    const { out } = await run(['doctor'], { env: installed.env, host: host() });

    expect(partsOf(envelopeOf(out).result)).toContainEqual({
      kind: 'run_state',
      state: 'failed_to_start',
      cause: 'failed_to_start',
      needsAction: true,
    });
    expect(startFailurePartOf(out)).toEqual({
      kind: 'start_failure',
      state: 'failed_to_start',
      cause: 'release_files_missing',
      needsAction: true,
      step: 'Install the release again.',
    });
  });
});

const passphrase = 'stendar-doctor-seed-passphrase-5521';
const unlockPassphrase = 'stendar-doctor-unlock-passphrase';

const unlockFd = (root: string): string => {
  const file = path.join(root, `unlock-${String(Date.now())}-${String(Math.random()).slice(2)}`);
  writeFileSync(file, unlockPassphrase, { mode: 0o600 });
  return String(openSync(file, 'r'));
};

const liveInstallation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-doctor-live-'));
  roots.push(root);
  const state = path.join(root, 'state');
  for (const directory of ['config', 'state', 'home', 'tmp']) {
    mkdirSync(path.join(root, directory), { mode: 0o700 });
  }
  return {
    root,
    state,
    recordPath: path.join(state, 'daemon-process.json'),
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

const wallClockAheadStates = new Set<string>();
launchDaemonsWithWallClockAhead(wallClockAheadStates);

const enrolled = async () => {
  const installed = liveInstallation();
  const setup = await run(
    [
      'setup',
      '--route',
      'global',
      '--recovery-codes',
      'decline',
      '--unlock-secret-fd',
      unlockFd(installed.root),
      '--automation',
    ],
    { env: installed.env, stdin: `${passphrase}\n` },
  );
  if (setup.code !== 0) throw new Error(`setup failed: ${setup.err}`);
  return installed;
};

const stopLiveDaemon = (recordPath: string): void => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (
      isRecord(parsed) &&
      typeof parsed.pid === 'number' &&
      typeof parsed.startTimeTicks === 'string'
    )
      signalProcess({ pid: parsed.pid, startTime: parsed.startTimeTicks }, 'SIGKILL');
  } catch {
    return;
  }
};

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, encoding: 'utf8' }).map((entry) =>
    path.join(directory, entry),
  );

const loginRefused = {
  kind: 'login',
  state: 'refused',
  cause: 'login_refused',
  needsAction: true,
  step: `Run \`stendar doctor\` again. If the login is refused again, send this report to support. ${secretText}`,
};

describe('stendar doctor against a live daemon', () => {
  it('exits 0 with the report as one bare JSON line and only the review notice when every part was read and none needs action', async () => {
    const installed = await enrolled();
    try {
      const { code, out, err } = await run(['doctor', '--automation'], {
        env: installed.env,
        stdin: `${passphrase}\n`,
      });

      expect(code, err).toBe(0);
      expect(out.endsWith('\n')).toBe(true);
      expect(out.slice(0, -1).includes('\n')).toBe(false);
      const report = envelopeOf(out);
      expect(Object.hasOwn(report, 'requestId')).toBe(false);
      expect(report.kind).toBe('doctor');
      const causes = partsOf(report).map((part) => part.cause);
      for (const cause of ['trust_record_valid', 'running', 'clock_trusted', 'enrolled']) {
        expect(causes).toContain(cause);
      }
      expect(err).toBe(`${reviewNotice}\n`);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  it('deletes no file and leaves the run record byte for byte unchanged', async () => {
    const installed = await enrolled();
    try {
      const before = filesUnder(installed.root);
      const record = readFileSync(installed.recordPath, 'utf8');

      await run(['doctor', '--automation'], { env: installed.env, stdin: `${passphrase}\n` });

      const after = new Set(filesUnder(installed.root));
      expect(before.filter((file) => !after.has(file))).toEqual([]);
      expect(readFileSync(installed.recordPath, 'utf8')).toBe(record);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  it('exits 5 with the login_refused part and still prints the host checks when no passphrase arrives', async () => {
    const installed = await enrolled();
    try {
      const { code, out, err } = await run(['doctor', '--automation'], {
        env: installed.env,
        stdin: '',
      });

      expect(code).toBe(5);
      const parts = partsOf(envelopeOf(out).result);
      expect(parts).toContainEqual(loginRefused);
      expect(parts.find((part) => part.kind === 'run_state')?.cause).toBe('running');
      expect(parts.some((part) => part.kind === 'enrollment')).toBe(false);
      expect(err).toBe(`login login_refused: ${loginRefused.step}\n${reviewNotice}\n`);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  it('reports a live daemon as running even when its run record says it failed to start under an earlier boot', async () => {
    const installed = await enrolled();
    try {
      const recorded: unknown = JSON.parse(readFileSync(installed.recordPath, 'utf8'));
      if (!isRecord(recorded)) throw new Error('no run record');
      writeFileSync(
        installed.recordPath,
        `${JSON.stringify({
          ...recorded,
          boot: { kind: 'known', id: '00000000-0000-4000-8000-000000000000' },
          end: { kind: 'failed_to_start', reason: 'untyped' },
        })}\n`,
      );

      const { code, out, err } = await run(['doctor', '--automation'], {
        env: installed.env,
        stdin: `${passphrase}\n`,
      });

      expect(code, err).toBe(0);
      const parts = partsOf(envelopeOf(out));
      expect(parts.find((part) => part.kind === 'run_state')).toEqual({
        kind: 'run_state',
        state: 'running',
        cause: 'running',
        needsAction: false,
      });
      expect(parts.some((part) => part.kind === 'start_failure')).toBe(false);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  const restartedDaemon = async (installed: Awaited<ReturnType<typeof enrolled>>) => {
    const stopped = await run(['daemon', 'stop'], { env: installed.env });
    expect(stopped.code, stopped.err).toBe(0);
    const started = await run(
      ['daemon', 'start', '--unlock-secret-fd', unlockFd(installed.root), '--automation'],
      {
        env: installed.env,
      },
    );
    expect(started.code, started.err).toBe(0);
    return run(['doctor', '--automation'], {
      env: installed.env,
      stdin: `${passphrase}\n`,
    });
  };

  it('exits 0 right after a daemon restart on the same boot', async () => {
    const installed = await enrolled();
    try {
      const { code, out, err } = await restartedDaemon(installed);

      expect(code, err).toBe(0);
      const parts = partsOf(envelopeOf(out));
      expect(parts).not.toContainEqual(loginRefused);
      expect(parts.find((part) => part.kind === 'run_state')?.cause).toBe('running');
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  it('does not exit 0 right after a daemon restart whose wall clock moved while the daemon was down, while the login waits out the clock stability window', async () => {
    const installed = await enrolled();
    try {
      wallClockAheadStates.add(installed.state);
      const { code, out } = await restartedDaemon(installed);

      expect(code).toBe(5);
      const parts = partsOf(envelopeOf(out).result);
      expect(parts).toContainEqual(loginRefused);
      expect(parts.find((part) => part.kind === 'run_state')?.cause).toBe('running');
      expect(parts.some((part) => part.kind === 'clock')).toBe(false);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);

  it('keeps the passphrase, the host name, the Windows profile path, and every installation path out of stdout and stderr, and shows the Linux user under WSL only as the subject label of its own part', async () => {
    const installed = await enrolled();
    const profile = path.join(installed.root, 'wombat-seed-windows-profile');
    mkdirSync(profile);
    try {
      const { code, out, err } = await run(['doctor', '--automation'], {
        env: { ...installed.env, WSL_DISTRO_NAME: 'Ubuntu-24.04' },
        stdin: `${passphrase}\n`,
        host: {
          ...defaultHostFacts,
          kernelRelease: () => '5.15.167.4-microsoft-standard-WSL2',
          linuxUser: () => 'jdoe-wombat-seed-user',
          windowsProfileDirectory: async () => ({ kind: 'found', directory: profile }),
        },
      });

      expect(code, err).toBe(0);
      const parts = partsOf(envelopeOf(out));
      expect(
        parts.filter((part) => JSON.stringify(part).includes('jdoe-wombat-seed-user')),
      ).toEqual([
        {
          kind: 'wsl_user',
          subjectLabel: 'jdoe-wombat-seed-user',
          state: 'reported',
          cause: 'wsl_user_reported',
          needsAction: false,
        },
      ]);
      const output = `${JSON.stringify(parts.filter((part) => part.kind !== 'wsl_user'))}${err}`;
      for (const value of [
        passphrase,
        hostname(),
        'jdoe-wombat-seed-user',
        profile,
        installed.root,
        installed.state,
        tmpdir(),
      ]) {
        expect(output.includes(value), value).toBe(false);
      }
      expect(`${out}${err}`.includes(passphrase)).toBe(false);
    } finally {
      stopLiveDaemon(installed.recordPath);
    }
  }, 180_000);
});

describe('stendar doctor with a fake login against a live daemon', () => {
  const clockTrusted = {
    kind: 'clock',
    state: 'trusted',
    cause: 'clock_trusted',
    needsAction: false,
  };
  const clockBehind = {
    kind: 'clock',
    state: 'behind',
    cause: 'clock_behind',
    needsAction: true,
    step: 'Correct the host clock.',
  };
  let live: Awaited<ReturnType<typeof enrolled>> | undefined;

  beforeAll(async () => {
    live = await enrolled();
    const owned = roots.indexOf(live.root);
    if (owned !== -1) roots.splice(owned, 1);
  }, 180_000);

  afterAll(() => {
    if (live === undefined) return;
    stopLiveDaemon(live.recordPath);
    rmSync(live.root, { recursive: true, force: true });
  });

  const doctorWith = async (login: DoctorLogin, page: Partial<IntegrationRuntime> = {}) => {
    if (live === undefined) throw new Error('the live daemon did not start');
    const { text, streams } = capture();
    const program = new Command();
    program.exitOverride();
    registerDoctorCommand(
      program,
      resolveIntegrationRuntime({
        stdin: Readable.from([]) as SecretInputStream,
        ...streams,
        env: live.env,
        platform: 'linux',
        stdinIsTTY: false,
        nodeEngineRange: cliPackage.engines.node,
        ...page,
      }),
      login,
    );
    await program.parseAsync(['doctor'], { from: 'user' });
    return text;
  };

  const answering =
    (read: () => Promise<unknown>): DoctorLogin =>
    () =>
      Effect.succeed({
        invoke: async (operationId) => {
          if (operationId !== 'doctor.read') throw new Error(`unexpected ${operationId}`);
          return read();
        },
      });

  const daemonKinds = new Set(['clock', 'login']);
  const hostCausesOf = (parts: readonly Record<string, unknown>[]) =>
    parts.filter((part) => !daemonKinds.has(String(part.kind))).map((part) => part.cause);

  it.each([
    { outcome: 'succeeds', fails: false, exit: 0 },
    { outcome: 'fails', fails: true, exit: 5 },
  ])(
    'finalizes its authenticated connection once before clearing the key when doctor.read $outcome',
    async ({ fails, exit }) => {
      let heldKey: ProcessSessionKey | undefined;
      const clearedAtRelease: boolean[] = [];
      const result = await doctorWith((key) => {
        heldKey = key;
        return Effect.acquireRelease(
          Effect.succeed({
            invoke: async () => {
              if (fails) throw new Error('doctor read failed');
              return { view: 'human', parts: [clockTrusted] };
            },
          }),
          () => Effect.sync(() => clearedAtRelease.push(key.privateMaterialCleared())),
        );
      });
      expect(result.code).toBe(exit);
      expect(clearedAtRelease).toEqual([false]);
      expect(heldKey?.privateMaterialCleared()).toBe(true);
    },
  );

  it('exits 5 with the daemon part that needs action in the envelope result and its step on stderr, when doctor read every daemon part and only that part needs action', async () => {
    const { code, out, err } = await doctorWith(
      answering(async () => ({ view: 'human', parts: [clockTrusted, clockBehind] })),
    );

    expect(code).toBe(5);
    const envelope = envelopeOf(out);
    expect(envelope.result).toMatchObject({ kind: 'doctor' });
    const parts = partsOf(envelope.result);
    expect(parts.slice(-2)).toEqual([clockTrusted, clockBehind]);
    expect(parts.filter((part) => part.needsAction === true)).toEqual([clockBehind]);
    expect(hostCausesOf(parts)).toContain('running');
    expect(err).toBe(`clock clock_behind: Correct the host clock.\n${reviewNotice}\n`);
  }, 30_000);

  const relayAnswers =
    (relay: unknown): DoctorLogin =>
    () =>
      Effect.succeed({
        invoke: async (operationId) =>
          operationId === 'doctor.read'
            ? { view: 'human', parts: [clockTrusted] }
            : { kind: 'status', relay, phones: [] },
      });
  const enabledRelay = {
    state: 'enabled',
    endpoint: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
    connection: 'connected',
    admission: 'none',
    lastRefusal: null,
  };

  it('exits 5 with a phone_page part when the page that the relay serves differs from the page this Stendar expects', async () => {
    const fetched: string[] = [];
    const { code, out, err } = await doctorWith(relayAnswers(enabledRelay), {
      expectedPhonePage: { kind: 'expected', sha256: 'a'.repeat(64) },
      fetchPageFile: async (url) => {
        fetched.push(url.origin);
        return { kind: 'read', bytes: new TextEncoder().encode(url.pathname) };
      },
    });

    const step =
      'Do not approve from the phone. Run `stendar relay check-page` to see both hashes, then run your own relay or wait until the relay serves the expected page. Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
    expect(code).toBe(5);
    expect({
      origins: [...new Set(fetched)],
      parts: partsOf(envelopeOf(out).result).filter((part) => part.kind === 'phone_page'),
    }).toEqual({
      origins: ['https://relay.example.test'],
      parts: [
        {
          kind: 'phone_page',
          subjectLabel: 'user-operated',
          state: 'changed',
          cause: 'phone_page_changed',
          needsAction: true,
          step,
        },
      ],
    });
    expect(err).toBe(`phone_page phone_page_changed: ${step}\n${reviewNotice}\n`);
  }, 30_000);

  it('reports phone_page_matches, needing nothing, when the relay serves the page this Stendar expects', async () => {
    const fileNames = [
      'index.html',
      'licenses.txt',
      'manifest.webmanifest',
      'page.css',
      'page.js',
      'service-worker.js',
    ];
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const listing = fileNames.map((name) => `${sha256(`/${name}`)}  ./${name}\n`).join('');
    const { out } = await doctorWith(relayAnswers(enabledRelay), {
      expectedPhonePage: { kind: 'expected', sha256: sha256(listing) },
      fetchPageFile: async (url) => ({
        kind: 'read',
        bytes: new TextEncoder().encode(url.pathname),
      }),
    });

    const envelope = envelopeOf(out);
    const result = 'result' in envelope ? envelope.result : envelope;
    expect(partsOf(result).filter((part) => part.kind === 'phone_page')).toEqual([
      {
        kind: 'phone_page',
        subjectLabel: 'user-operated',
        state: 'match',
        cause: 'phone_page_matches',
        needsAction: false,
      },
    ]);
  }, 30_000);

  it('reads no page and shows no phone_page part while the relay is off', async () => {
    const fetched: string[] = [];
    const { code, out } = await doctorWith(relayAnswers({ state: 'disabled' }), {
      expectedPhonePage: { kind: 'expected', sha256: 'a'.repeat(64) },
      fetchPageFile: async (url) => {
        fetched.push(url.href);
        return { kind: 'failed', reason: 'status_404' };
      },
    });

    expect(code).toBe(0);
    expect({
      fetched,
      pageParts: partsOf(envelopeOf(out)).filter((part) => part.kind === 'phone_page'),
    }).toEqual({ fetched: [], pageParts: [] });
  }, 30_000);

  it('lists each remote token with its credential and expiry, and warns about one that expires within 7 days', async () => {
    if (live === undefined) throw new Error('the live daemon did not start');
    const configDirectory = String(live.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR);
    const soon = daysFromNow(3);
    const later = daysFromNow(30);
    const credentialEnd = daysFromNow(60);
    writeRemoteAgent(configDirectory, 'grok-bot', {
      credentialId: remoteCredentialId('1'),
      tokenExpiresAt: soon,
    });
    writeRemoteAgent(configDirectory, 'web-agent', {
      credentialId: remoteCredentialId('2'),
      tokenExpiresAt: later,
    });
    const credential = (digit: string, scopes: readonly string[]) => ({
      id: remoteCredentialId(digit),
      scopes,
      expiresAt: credentialEnd.toISOString(),
      revoked: false,
    });
    try {
      const { code, out, err } = await doctorWith(() =>
        Effect.succeed({
          invoke: async (operationId) =>
            operationId === 'doctor.read'
              ? { view: 'human', parts: [clockTrusted] }
              : {
                  kind: 'credentials',
                  credentials: [
                    credential('1', ['actions:read', 'actions:approve-on-card']),
                    credential('2', ['actions:read']),
                  ],
                },
        }),
      );

      const step =
        "The token expires within 7 days. Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install) before then, and give the new token to the agent's host.";
      expect(code).toBe(5);
      const parts = partsOf(envelopeOf(out).result);
      expect(parts.filter((part) => part.kind === 'remote_token')).toEqual([
        {
          kind: 'remote_token',
          subjectLabel: `grok-bot: token until ${isoDay(soon)}, credential ${remoteCredentialId('1')} until ${isoDay(credentialEnd)}`,
          state: 'expiring',
          cause: 'remote_token_expiring',
          needsAction: true,
          step,
        },
        {
          kind: 'remote_token',
          subjectLabel: `web-agent: token until ${isoDay(later)}, credential ${remoteCredentialId('2')} until ${isoDay(credentialEnd)}`,
          state: 'active',
          cause: 'remote_token_active',
          needsAction: false,
        },
      ]);
      expect(parts.at(-1)).toEqual(clockTrusted);
      expect(err).toBe(`remote_token remote_token_expiring: ${step}\n${reviewNotice}\n`);
    } finally {
      rmSync(path.join(configDirectory, 'agent-credentials'), { recursive: true, force: true });
    }
  }, 30_000);

  it('prints a host part whose label is longer than a daemon part may be, because host parts are not daemon parts', async () => {
    if (live === undefined) throw new Error('the live daemon did not start');
    const configDirectory = String(live.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR);
    const later = daysFromNow(30);
    const name = 'research-agent-on-the-shared-build-host';
    writeRemoteAgent(configDirectory, name, {
      credentialId: remoteCredentialId('3'),
      tokenExpiresAt: later,
    });
    try {
      const { out } = await doctorWith(() =>
        Effect.succeed({
          invoke: async (operationId) =>
            operationId === 'doctor.read'
              ? { view: 'human', parts: [clockTrusted] }
              : {
                  kind: 'credentials',
                  credentials: [
                    {
                      id: remoteCredentialId('3'),
                      scopes: ['actions:read'],
                      expiresAt: daysFromNow(60).toISOString(),
                      revoked: false,
                    },
                  ],
                },
        }),
      );

      const envelope = envelopeOf(out);
      const labels = partsOf('result' in envelope ? envelope.result : envelope)
        .filter((part) => part.kind === 'remote_token')
        .map((part) => String(part.subjectLabel));
      expect(labels).toHaveLength(1);
      expect(labels[0]?.startsWith(`${name}: token until`)).toBe(true);
      expect(labels[0]?.length).toBeGreaterThan(128);
    } finally {
      rmSync(path.join(configDirectory, 'agent-credentials'), { recursive: true, force: true });
    }
  }, 30_000);

  it('exits 5 with the host parts and no daemon part when doctor.read rejects after the login succeeds', async () => {
    const { code, out, err } = await doctorWith(
      answering(async () => {
        throw new Error('doctor.read failed');
      }),
    );

    expect(code).toBe(5);
    const parts = partsOf(envelopeOf(out).result);
    expect(hostCausesOf(parts)).toContain('running');
    expect(parts.filter((part) => daemonKinds.has(String(part.kind)))).toEqual([]);
    expect(err).toBe(`${reviewNotice}\n`);
  }, 30_000);

  it('exits 5 and prints no daemon part when doctor.read returns a view that is not the human view', async () => {
    const { code, out } = await doctorWith(
      answering(async () => ({
        view: 'agent',
        parts: [clockTrusted],
        finalLine:
          'Some parts are visible only to a human. A human runs `stendar doctor` to see them.',
      })),
    );

    expect(code).toBe(5);
    const parts = partsOf(envelopeOf(out).result);
    expect(hostCausesOf(parts)).toContain('running');
    expect(parts.filter((part) => daemonKinds.has(String(part.kind)))).toEqual([]);
  }, 30_000);

  it('exits 5 and prints no daemon part when one daemon part carries a field of the wrong type', async () => {
    const observed = await Promise.all(
      [{ needsAction: 'true' }, { count: '2' }].map(async (wrongField) => {
        const { code, out } = await doctorWith(
          answering(async () => ({
            view: 'human',
            parts: [clockTrusted, { ...clockTrusted, ...wrongField }],
          })),
        );
        const parts = partsOf(envelopeOf(out).result);
        return {
          code,
          running: hostCausesOf(parts).includes('running'),
          daemonParts: parts.filter((part) => daemonKinds.has(String(part.kind))),
        };
      }),
    );

    expect(observed).toEqual([
      { code: 5, running: true, daemonParts: [] },
      { code: 5, running: true, daemonParts: [] },
    ]);
  }, 30_000);

  it('exits 5 with the login_refused part and the host parts when the login dies with a defect instead of a typed failure', async () => {
    const { code, out, err } = await doctorWith(() =>
      Effect.die(new Error('stdin raw mode wombat-seed-defect')),
    );

    expect(code).toBe(5);
    const parts = partsOf(envelopeOf(out).result);
    expect(parts).toContainEqual(loginRefused);
    expect(hostCausesOf(parts)).toContain('running');
    expect(err).toBe(`login login_refused: ${loginRefused.step}\n${reviewNotice}\n`);
    expect(`${out}${err}`.includes('wombat-seed-defect')).toBe(false);
  }, 30_000);
});

const foreignListeners: Server[] = [];

afterEach(async () => {
  await Promise.all(
    foreignListeners.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

const unlockDescriptorWith = (root: string, text: string): string => {
  const file = path.join(root, `unlock-${String(Date.now())}-${String(Math.random()).slice(2)}`);
  writeFileSync(file, text, { mode: 0o600 });
  return String(openSync(file, 'r'));
};

type LiveInstallation = ReturnType<typeof liveInstallation>;

const configDirectoryOf = (installed: LiveInstallation): string =>
  installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR;

const startDaemon = (installed: LiveInstallation, unlockText: string = unlockPassphrase) =>
  run(
    [
      'daemon',
      'start',
      '--unlock-secret-fd',
      unlockDescriptorWith(installed.root, unlockText),
      '--automation',
    ],
    {
      env: installed.env,
    },
  );

const custodyInstallation = (): LiveInstallation => {
  const installed = liveInstallation();
  recordEncryptedFileCustody(configDirectoryOf(installed));
  writeEnrollmentClient(configDirectoryOf(installed), {
    version: 'enrollment-client.v1',
    attemptId: 'enr_doctor_command',
    receipt: { kind: 'enrolled' },
  });
  return installed;
};

const startedAndStopped = async (): Promise<LiveInstallation> => {
  const installed = custodyInstallation();
  const started = await startDaemon(installed);
  if (started.code !== 0) throw new Error(`daemon start failed: ${started.err}`);
  const stopped = await run(['daemon', 'stop'], { env: installed.env });
  if (stopped.code !== 0) throw new Error(`daemon stop failed: ${stopped.err}`);
  return installed;
};

const updateProductDatabase = (installed: LiveInstallation, statement: string): void => {
  const database = new DatabaseSync(path.join(installed.state, 'product.sqlite'));
  try {
    database.exec(statement);
  } finally {
    database.close();
  }
};

const listenAt = (socketPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.destroy();
    });
    foreignListeners.push(server);
    server.once('error', reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolve();
    });
  });

const liveDaemons: string[] = [];

afterEach(() => {
  for (const recordPath of liveDaemons.splice(0)) stopLiveDaemon(recordPath);
});

const wrongUnlockPassphrase = 'a-wrong-unlock-passphrase-for-doctor';

const failingStarts: readonly {
  readonly reason: StartFailureReason;
  readonly when: string;
  readonly prepare: () => Promise<{
    readonly installed: LiveInstallation;
    readonly unlockText?: string;
  }>;
}[] = [
  {
    reason: 'unlock_passphrase_rejected',
    when: 'the unlock passphrase does not open custody',
    prepare: async () => ({
      installed: await startedAndStopped(),
      unlockText: wrongUnlockPassphrase,
    }),
  },
  {
    reason: 'custody_file_missing',
    when: 'the encrypted custody file is gone after a start published the installation identity',
    prepare: async () => {
      const installed = await startedAndStopped();
      rmSync(installed.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE);
      return { installed };
    },
  },
  {
    reason: 'custody_unavailable',
    when: 'the custody record is gone',
    prepare: async () => {
      const installed = await startedAndStopped();
      rmSync(custodyRecordPath(configDirectoryOf(installed)));
      return { installed };
    },
  },
  {
    reason: 'custody_unavailable',
    when: 'the encrypted custody file is unreadable',
    prepare: async () => {
      const installed = await startedAndStopped();
      writeFileSync(installed.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE, '{', { mode: 0o600 });
      return { installed };
    },
  },
  {
    reason: 'installation_occupied',
    when: 'a daemon of another installation holds the same encrypted secret file',
    prepare: async () => {
      const holder = custodyInstallation();
      liveDaemons.push(holder.recordPath);
      const started = await startDaemon(holder);
      if (started.code !== 0) throw new Error(`daemon start failed: ${started.err}`);
      const installed = custodyInstallation();
      return {
        installed: {
          ...installed,
          env: {
            ...installed.env,
            STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE:
              holder.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE,
          },
        },
      };
    },
  },
  {
    reason: 'legacy_state_layout',
    when: 'the state directory holds a legacy audit file',
    prepare: async () => {
      const installed = await startedAndStopped();
      writeFileSync(path.join(installed.state, 'audit.v1.jsonl'), '', {
        mode: 0o600,
      });
      return { installed };
    },
  },
  {
    reason: 'migration_blocked',
    when: 'a recorded migration checksum changed',
    prepare: async () => {
      const installed = await startedAndStopped();
      updateProductDatabase(
        installed,
        `UPDATE stendar_lifecycle_migration_history SET definition_checksum = '${'0'.repeat(64)}' WHERE ordinal = 1`,
      );
      return { installed };
    },
  },
  {
    reason: 'lineage_mismatch',
    when: 'the database records another lineage posture',
    prepare: async () => {
      const installed = await startedAndStopped();
      updateProductDatabase(
        installed,
        "UPDATE stendar_lifecycle_lineage_posture SET posture = 'verification_fixture'",
      );
      return { installed };
    },
  },
  {
    reason: 'socket_in_use',
    when: 'another process listens on the daemon socket',
    prepare: async () => {
      const installed = await startedAndStopped();
      await listenAt(path.join(installed.state, 'ipc', 'runtime.sock'));
      return { installed };
    },
  },
  {
    reason: 'untyped',
    when: 'the product database is not a database',
    prepare: async () => {
      const installed = custodyInstallation();
      writeFileSync(path.join(installed.state, 'product.sqlite'), 'not a database', {
        mode: 0o600,
      });
      return { installed };
    },
  },
];

describe('stendar doctor after a real daemon fails to start', () => {
  it.each(failingStarts)(
    'records $reason when $when, and doctor shows the step of its row',
    async ({ reason, prepare }) => {
      const { installed, unlockText } = await prepare();
      liveDaemons.push(installed.recordPath);

      const started = await startDaemon(installed, unlockText);

      expect(started.code, started.err).not.toBe(0);
      expect(envelopeOf(started.out).result).toMatchObject({
        kind: 'command-failed',
        code: reason,
      });
      expect(readDaemonRunRecord(installed.state)).toMatchObject({
        kind: 'present',
        record: { end: { kind: 'failed_to_start', reason } },
      });
      const { out } = await run(['doctor'], { env: installed.env });
      const row = startFailureRows.find((candidate) => candidate.cause === reason);
      expect(startFailurePartOf(out)).toEqual({
        kind: 'start_failure',
        state: 'failed_to_start',
        cause: reason,
        needsAction: row?.needsAction,
        step: renderedStep(row?.step ?? null),
      });
      expect(`${started.out}${started.err}${out}`).not.toContain(installed.root);
      expect(`${started.out}${started.err}${out}`).not.toContain(wrongUnlockPassphrase);
    },
    180_000,
  );
});

describe('stendar daemon start after a real daemon fails to start', () => {
  it('tells the person which build to run, when to start over, and when to keep the state for support when it finds a changed migration history', async () => {
    const blocked = failingStarts.find(({ reason }) => reason === 'migration_blocked');
    if (blocked === undefined) {
      throw new Error('no migration_blocked start');
    }
    const { installed } = await blocked.prepare();
    liveDaemons.push(installed.recordPath);

    const started = await startDaemon(installed);

    expect(started.code, started.err).not.toBe(0);
    expect(started.err).toContain(
      'This build cannot open the stored state. If a newer build last ran this state, install that build again. If a build from before the beta wrote it, start over with the steps under "Start over on the same version" on the Installation page. Otherwise keep the state directory as it is and send this report to support.',
    );
  }, 180_000);
});
