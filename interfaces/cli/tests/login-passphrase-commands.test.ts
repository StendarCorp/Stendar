import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { encodeInstallationCertificate } from '../../../apps/local-runtime/src/adapters/installation-certificate.js';
import { fixtureListener } from './owned-human-harness.js';
import cliPackage from '../package.json' with { type: 'json' };
import { createCli } from '../src/cli.js';
import {
  automationFlag,
  markerConfirmationPhrase,
  type ControllingTerminal,
} from '../src/integration/login-passphrase.js';
import {
  agentComputerApproveWarning,
  agentComputerCardScopeWarning,
} from '../src/integration/agent-computer.js';
import type { IntegrationRuntime } from '../src/integration/execute.js';
import { runIntegrationArgv } from '../src/integration/register.js';
import type { SecretInputStream } from '../src/integration/secret-input.js';
import { writeEnrollmentClient } from '@stendar/client-protocol/installation';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { matching } from '../../../tests/matchers.js';
import {
  loginRefusalTexts,
  separateTerminal,
  StuckTerminal,
  unreadAfterTheCommand,
  trackSecretAllocations,
  TypedTerminal,
} from './passphrase-terminal-harness.js';

const unlockPassphrase = 'login-rule-table-unlock-passphrase-5530';
const overLimit = 'x'.repeat(13_000);
const tooLong = 'invalid-secret: too-long';
const doctorSecretGuidance =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const doctorLoginSupportAdvice =
  'login login_refused: Run `stendar doctor` again. If the login is refused again, send this report to support.';
const loginDescriptor = 7;
const unlockDescriptor = 8;
const codeDescriptor = 9;
const ownerCodeDescriptor = 10;
const actionId = `act_${'7'.repeat(32)}`;
const bindingId = `con_${'1'.repeat(32)}`;
const digest = 'a'.repeat(64);
const planId = `pln_${'2'.repeat(32)}`;
const pairedPhoneId = `mch_${'3'.repeat(32)}`;
const controlsDocument = JSON.stringify({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '250' },
    rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 3_600_000 },
  },
  weakRecovery: 'refused',
});

const roots: string[] = [];

const scratch = (prefix: string) => {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  const state = path.join(root, 'state');
  for (const directory of ['config', 'state', 'home', 'tmp']) {
    mkdirSync(path.join(root, directory), { mode: 0o700 });
  }
  writeEnrollmentClient(path.join(root, 'config'), {
    version: 'enrollment-client.v1',
    attemptId: 'enr_login_table',
    receipt: { kind: 'enrolled' },
  });
  return {
    root,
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

class CountedInput extends Readable implements SecretInputStream {
  reads = 0;
  private readonly content: string;
  constructor(content: string) {
    super();
    this.content = content;
  }
  override _read(): void {
    this.reads += 1;
    this.push(Buffer.from(this.content));
    this.push(null);
  }
}

const discard = () =>
  new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

interface Channel {
  readonly stdin: SecretInputStream;
  readonly stdinIsTTY: boolean;
  readonly descriptor: boolean;
  readonly controllingTerminal?: () => ControllingTerminal | undefined;
}

const run = async (input: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly channel: Channel;
  readonly descriptors?: ReadonlyMap<number, string>;
}) => {
  let err = '';
  let code = 0;
  const descriptorReads: number[] = [];
  const runtime: Partial<IntegrationRuntime> = {
    stdin: input.channel.stdin,
    stdout: discard(),
    stderr: new Writable({
      write(chunk, _encoding, callback) {
        err += String(chunk);
        callback();
      },
    }),
    env: input.env,
    platform: 'linux',
    stdinIsTTY: input.channel.stdinIsTTY,
    readFileDescriptor: ({ fd }) => {
      descriptorReads.push(fd);
      const content =
        fd === loginDescriptor && input.channel.descriptor ? overLimit : input.descriptors?.get(fd);
      if (content === undefined) throw new Error('descriptor is not open');
      return Buffer.from(content);
    },
    setExitCode: (next) => {
      code = next;
    },
    controllingTerminal: input.channel.controllingTerminal ?? (() => undefined),
    nodeEngineRange: cliPackage.engines.node,
  };
  const result = await runIntegrationArgv(input.argv, runtime);
  return { code: result === 0 ? code : result, err, descriptorReads };
};

const fileArgument = (name: string, body: string): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-login-table-file-'));
  roots.push(root);
  const file = path.join(root, name);
  writeFileSync(file, body, { mode: 0o600 });
  return file;
};

const freshBundleFile = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-login-table-bundle-'));
  roots.push(root);
  return path.join(root, 'support-bundle.json');
};

const dayMilliseconds = 86_400_000;

const boundedGrant = () => ({
  subject: { principalKind: 'agent', principalId: 'agent-table' },
  workspaceId: 'ws-table',
  effectType: 'exchange',
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '5' },
  rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: dayMilliseconds },
  rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: dayMilliseconds },
  expiry: { kind: 'at', expiresAt: new Date(Date.now() + 7 * dayMilliseconds).toISOString() },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

interface LoginCommand {
  readonly path: readonly string[];
  readonly argv: () => readonly string[];
  readonly installation: 'enrolled' | 'fresh';
  readonly login: 'message' | 'doctor-part';
  readonly unlockArgv?: readonly string[];
  readonly unlockLines?: readonly string[];
  readonly confirmsTypedPassphrase?: boolean;
  readonly typedPassphraseRefusal?: { readonly code: number; readonly message: string };
  readonly provesTheReadPath?: true;
}

const enrolled = (
  commandPath: readonly string[],
  extra: () => readonly string[] = () => [],
): LoginCommand => ({
  path: commandPath,
  argv: () => [...commandPath, ...extra()],
  installation: 'enrolled',
  login: 'message',
});

const loginRejected = { code: 3, message: 'authentication was rejected' } as const;

const terminalOnlyLoginCommands: readonly LoginCommand[] = [
  { ...enrolled(['proposals', 'review']), typedPassphraseRefusal: loginRejected },
];

const terminalOnlyRefusal =
  'proposals review reads the login passphrase and every answer at a terminal. Run it at a terminal without --secret-fd.';

const setupLoginCommand: LoginCommand = {
  path: ['setup'],
  argv: () => ['setup', '--route', 'global', '--recovery-codes', 'decline'],
  installation: 'fresh',
  login: 'message',
  unlockArgv: ['--unlock-secret-fd', String(unlockDescriptor)],
  unlockLines: [unlockPassphrase, unlockPassphrase],
  provesTheReadPath: true,
};

const loginCommands: readonly LoginCommand[] = [
  {
    ...enrolled(['credential', 'issue'], () => [
      '--kind',
      'agent',
      '--name',
      'Table reader',
      '--scope',
      'audit:read',
    ]),
    typedPassphraseRefusal: loginRejected,
    provesTheReadPath: true,
  },
  enrolled(['credential', 'list']),
  enrolled(['credential', 'revoke'], () => ['cred_table']),
  enrolled(['credential', 'card-approvals'], () => ['cred_table', '--off']),
  enrolled(['requests', 'list']),
  enrolled(['requests', 'show'], () => ['ccr_table']),
  enrolled(['requests', 'receipt'], () => ['ccr_table']),
  enrolled(['requests', 'decide'], () => ['ccr_table', '--reject']),
  enrolled(['routes', 'list']),
  enrolled(['routes', 'set', 'global'], () => ['--primary', 'self']),
  enrolled(['routes', 'history'], () => ['global']),
  enrolled(['recovery-codes', 'show']),
  enrolled(['recovery-codes', 'replace']),
  enrolled(['recovery-codes', 'invalidate'], () => ['--set', `rcs_${'c'.repeat(32)}`]),
  {
    ...enrolled(['recover'], () => ['--code-fd', String(codeDescriptor)]),
    confirmsTypedPassphrase: true,
    typedPassphraseRefusal: { code: 3, message: 'authentication is required' },
    provesTheReadPath: true,
  },
  enrolled(['owner', 'select'], () => ['--code-fd', String(ownerCodeDescriptor)]),
  enrolled(['audit', 'read']),
  enrolled(['audit', 'verify']),
  enrolled(['audit', 'export']),
  {
    ...enrolled(['doctor']),
    login: 'doctor-part',
    typedPassphraseRefusal: { code: 5, message: doctorLoginSupportAdvice },
    provesTheReadPath: true,
  },
  {
    ...enrolled(['support-bundle'], () => [freshBundleFile()]),
    login: 'doctor-part',
    typedPassphraseRefusal: { code: 0, message: 'the login was refused' },
    provesTheReadPath: true,
  },
  enrolled(['actions', 'list']),
  enrolled(['actions', 'show'], () => [actionId]),
  enrolled(['actions', 'cancel'], () => [actionId]),
  enrolled(['restart-hold', 'show']),
  enrolled(['restart-hold', 'set'], () => ['--on']),
  enrolled(['proposals', 'list']),
  enrolled(['proposals', 'decide'], () => [actionId, '--reject']),
  enrolled(['proposals', 'retry-routing'], () => [actionId]),
  enrolled(['emergency', 'list']),
  enrolled(['emergency', 'stop'], () => ['--scope', 'global']),
  enrolled(['emergency', 'resume'], () => ['--scope', 'global']),
  enrolled(['emergency', 'authority'], () => ['--capability', 'stop', '--scope', 'global']),
  enrolled(['emergency', 'revoke-authority'], () => ['--capability', 'stop', '--scope', 'global']),
  enrolled(['emergency', 'self-stop'], () => [
    '--principal-kind',
    'agent',
    '--principal-id',
    'agent_table',
    '--enable',
  ]),
  enrolled(['approval-settings', 'show']),
  enrolled(['approval-settings', 'set'], () => ['--key', 'proposal', '--validity', '1h']),
  enrolled(['approval-settings', 'card-cap', 'show']),
  enrolled(['approval-settings', 'card-cap', 'set'], () => ['--max', '100']),
  enrolled(['owner', 'associations', 'list']),
  enrolled(['owner', 'associations', 'add'], () => [
    '--credential',
    'ncr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '--scopes',
    'audit:read',
    '--expires',
    '2030-01-01T00:00:00Z',
  ]),
  enrolled(['owner', 'associations', 'restrict'], () => [
    '--association',
    'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '--scopes',
    'audit:read',
  ]),
  enrolled(['owner', 'associations', 'revoke'], () => [
    '--association',
    'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['owner', 'associations', 'offers', 'list']),
  enrolled(['owner', 'associations', 'offers', 'show'], () => [
    '--offer',
    'cao_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['owner', 'associations', 'offers', 'withdraw'], () => [
    '--offer',
    'cao_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['owner', 'confirmations', 'list']),
  enrolled(['owner', 'confirmations', 'show'], () => [
    '--confirmation',
    'oco_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['owner', 'confirmations', 'confirm'], () => [
    '--confirmation',
    'oco_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['owner', 'confirmations', 'decline'], () => [
    '--confirmation',
    'oco_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  ]),
  enrolled(['messaging', 'telegram', 'connect']),
  enrolled(['messaging', 'telegram', 'decisions'], () => ['--mode', 'notify']),
  enrolled(['messaging', 'telegram', 'token', 'replace']),
  enrolled(['messaging', 'telegram', 'disconnect']),
  enrolled(['messaging', 'status']),
  enrolled(['relay', 'enable'], () => ['--url', 'wss://relay.example.test']),
  enrolled(['relay', 'disable']),
  enrolled(['relay', 'status']),
  enrolled(['relay', 'check-page']),
  enrolled(['relay', 'pair']),
  enrolled(['relay', 'devices', 'list']),
  enrolled(['relay', 'devices', 'decisions'], () => [pairedPhoneId, '--mode', 'notify']),
  enrolled(['relay', 'devices', 'rename'], () => [pairedPhoneId, 'Kitchen phone']),
  enrolled(['relay', 'devices', 'revoke'], () => [pairedPhoneId]),
  enrolled(['standing-authorizations', 'list']),
  enrolled(['standing-authorizations', 'request'], () => [
    '--file',
    fileArgument('grant.json', JSON.stringify(boundedGrant())),
  ]),
  enrolled(['standing-authorizations', 'revoke'], () => ['sa_table']),
  enrolled(['policy', 'show']),
  enrolled(['valuation', 'show']),
  enrolled(['valuation', 'parity', 'off']),
  enrolled(['valuation', 'parity', 'request-on']),
  enrolled(['policy', 'request'], () => ['--file', fileArgument('policy.json', '{}')]),
  enrolled(['books', 'orders']),
  enrolled(['books', 'fills']),
  enrolled(['books', 'acquisitions']),
  enrolled(['books', 'fees']),
  enrolled(['books', 'observations']),
  enrolled(['books', 'balances']),
  enrolled(['exchange', 'plan'], () => [
    '--binding',
    bindingId,
    '--account',
    'acct_table',
    '--side',
    'buy',
    '--base',
    'BTC',
    '--quote',
    'USD',
    '--quantity',
    '0.5',
    '--order-type',
    'market',
    '--worst-price',
    '100',
    '--time-in-force',
    'immediate_or_cancel',
    '--posture',
    'paper_mode',
  ]),
  enrolled(['exchange', 'propose'], () => [planId, '--digest', digest]),
  enrolled(['capability-controls', 'show'], () => [bindingId]),
  enrolled(['capability-controls', 'enable-live'], () => [
    bindingId,
    '--order-types',
    'market',
    '--any-instrument',
    '--per-order',
    'unbounded',
    '--rolling-notional',
    'unbounded',
    '--rolling-orders',
    'unbounded',
  ]),
  enrolled(['capability-controls', 'request'], () => [
    bindingId,
    '--document',
    fileArgument('controls.json', controlsDocument),
  ]),
  enrolled(['capability-controls', 'narrow'], () => [
    bindingId,
    '--document',
    fileArgument('narrow.json', controlsDocument),
  ]),
  enrolled(['capability-controls', 'disable'], () => [bindingId]),
  enrolled(['connections', 'add', 'coinbase']),
  enrolled(['connections', 'requests']),
  enrolled(['connections', 'fulfill'], () => ['creq_table']),
  enrolled(['connections', 'decline'], () => ['creq_table']),
  enrolled(['connections', 'list']),
  enrolled(['connections', 'show'], () => ['conn_table']),
  enrolled(['connections', 'refresh'], () => ['conn_table']),
  enrolled(['connections', 'disconnect'], () => ['conn_table']),
  enrolled(['mcp', 'setup'], () => ['claude-code']),
  enrolled(['mcp', 'remote', 'add'], () => ['grok-bot', '--output-fd', '1']),
  enrolled(['mcp', 'remote', 'rotate'], () => ['grok-bot', '--output-fd', '1']),
  enrolled(['mcp', 'remote', 'revoke'], () => ['grok-bot']),
  enrolled(['mcp', 'remote', 'list']),
  {
    ...enrolled(['capabilities'], () => ['--login']),
    typedPassphraseRefusal: loginRejected,
    provesTheReadPath: true,
  },
  enrolled(['describe'], () => ['audit.read', '--login']),
  enrolled(['invoke'], () => [
    'audit.read',
    '--login',
    '--input',
    '{}',
    '--contract-version',
    '1',
    '--input-digest',
    digest,
    '--output-digest',
    digest,
    '--contract-digest',
    digest,
  ]),
  enrolled(['query'], () => [
    'audit.read',
    '--login',
    '--contract-version',
    '1',
    '--contract-digest',
    digest,
  ]),
  enrolled(['operation-recover'], () => ['audit.read', 'idem_table', '--login']),
  enrolled(['wait'], () => ['action:act_table', '--login', '--after', '1', '--for', '1ms']),
  setupLoginCommand,
  enrolled(['status'], () => ['--login']),
];

const commandAt = (program: Command, commandPath: readonly string[]): Command => {
  let current = program;
  for (const name of commandPath) {
    const next = current.commands.find((command) => command.name() === name);
    if (next === undefined) throw new Error(`missing command ${commandPath.join(' ')}`);
    current = next;
  }
  return current;
};

const everyCommandPath = (
  command: Command,
  flag: string = automationFlag,
  prefix: readonly string[] = [],
): string[][] =>
  command.commands.flatMap((child) => {
    const childPath = [...prefix, child.name()];
    const own = child.options.some((entry) => entry.long === flag) ? [childPath] : [];
    return [...own, ...everyCommandPath(child, flag, childPath)];
  });

interface UnlockCommand {
  readonly path: readonly string[];
  readonly argv: () => readonly string[];
  readonly typedEntries: number;
}

const setupUnlockCommand: UnlockCommand = {
  path: setupLoginCommand.path,
  argv: setupLoginCommand.argv,
  typedEntries: 2,
};

const unlockCommands: readonly UnlockCommand[] = [
  setupUnlockCommand,
  { path: ['daemon', 'start'], argv: () => ['daemon', 'start'], typedEntries: 1 },
];

const unlockTooLong = 'The unlock passphrase is too long.';
const unlockDescriptorFlag = '--unlock-secret-fd';

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`;
};

const principal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'table-principal',
  principalKind: 'agent',
  credentialId: 'table-credential',
  expiresAt: new Date(Date.now() + 365 * dayMilliseconds).toISOString(),
  revocationVersion: 1,
  workspaceId: 'table-workspace',
  scopes: ['table.read'],
});

const challengePayload = {
  kind: 'challenge',
  challengeId: `hch_${'ab'.repeat(16)}`,
  challenge: Buffer.alloc(32).toString('base64url'),
  humanId: 'human_table',
  admissionEpoch: 1,
  runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
};

let live: ReturnType<typeof scratch> | undefined;
let closeListener: (() => Promise<void>) | undefined;

const unreachable = async (): Promise<never> => {
  throw new Error('the table daemon answers only the authentication challenge');
};

const unreachableNow = (): never => {
  throw new Error('the table daemon answers only the authentication challenge');
};

beforeAll(async () => {
  const installation = scratch('stendar-login-table-live-');
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-login-table',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const config = installation.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR;
  writeFileSync(
    path.join(config, 'installation-trust.json'),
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
  writeFileSync(
    path.join(config, 'enrollment-receipt.json'),
    JSON.stringify({
      version: 'enrollment-client.v1',
      attemptId: 'attempt_table',
      humanId: 'human_table',
    }),
  );
  const listener = await fixtureListener({
    authenticate: (credential) =>
      credential.kind === 'non-human-credential' ? undefined : principal,
    protocolMajor: 1,
    catalogRevision: 'catalog_login_table',
    requestBytes: 8192,
    responseBytes: 8192,
    maximumWaitMs: 5000,
    facilities: ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'],
    ceremonyMethods: [
      'identity.enrollment.begin',
      'identity.authentication.begin',
      'identity.authentication.complete',
      'identity.session.end',
    ],
    ceremony: async (request) => ({
      kind: 'ceremony-result' as const,
      method: request.method,
      payload:
        request.method === 'identity.enrollment.begin'
          ? { kind: 'initialized' }
          : request.method === 'identity.authentication.begin'
            ? challengePayload
            : { kind: 'rejected' },
    }),
    describe: unreachableNow,
    invocationExecutionShape: () => 'immediate',
    invocationOutcome: () => ({ kind: 'succeeded' as const }),
    invoke: unreachable,
    query: unreachable,
    recover: unreachable,
    wait: unreachable,
    requestTimeoutMs: 6000,
    handlerDeadlineMs: 12000,
    maximumRequestsPerWindow: 100_000,
    rateLimitWindowMs: 1000,
    socketPath: path.join(installation.env.STENDAR_LOCAL_RUNTIME_STATE_DIR, 'ipc', 'runtime.sock'),
    secureContext: createSecureContext({ cert: certificatePem, key: privateKeyPem }),
  });
  closeListener = listener.close;
  live = installation;
});

afterAll(async () => {
  await closeListener?.();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const envFor = (command: LoginCommand, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  if (command.installation === 'fresh')
    return { ...scratch('stendar-login-table-fresh-').env, ...extra };
  if (live === undefined) throw new Error('the live daemon did not start');
  return { ...live.env, ...extra };
};

it('keeps Doctor step secret guidance in the shared renderer', () => {
  const cliSource = new URL('../src/', import.meta.url);
  const directWriters = readdirSync(cliSource, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith('.ts'))
    .map((file) => path.join(file.parentPath, file.name))
    .filter((file) => {
      const source = readFileSync(file, 'utf8');
      return source.includes('DOCTOR_SECRET_STEP_TEXT') || source.includes(doctorSecretGuidance);
    });

  expect(directWriters).toEqual([]);
});

it('tells the user to run stendar doctor in an interactive terminal when it cannot prompt', async () => {
  if (live === undefined) throw new Error('the fixture listener did not start');
  const env = { ...isolatedChildEnvironment(), ...live.env };
  const cli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));
  const { code, out, err } = await new Promise<{ code: number; out: string; err: string }>(
    (resolve, reject) => {
      const child = execFile(
        process.execPath,
        [cli, 'doctor'],
        { env, timeout: 10_000 },
        (error, out, err) => {
          const exitCode = error === null ? 0 : error.code;
          if (typeof exitCode === 'number') resolve({ code: exitCode, out, err });
          else reject(error);
        },
      );
      child.stdin?.end();
    },
  );

  const step = `Run \`stendar doctor\` again. ${doctorSecretGuidance}`;
  expect(code).toBe(5);
  expect(err).toBe(
    `login login_refused: ${step}\nReview this report before you send it to anyone.\n`,
  );
  expect(JSON.parse(out)).toMatchObject({
    result: {
      kind: 'doctor',
      parts: matching.arrayContaining([
        { kind: 'login', state: 'refused', cause: 'login_refused', needsAction: true, step },
      ]),
    },
  });
}, 20_000);

it('retains Doctor support guidance when a terminal fails to enter raw mode', async () => {
  if (live === undefined) throw new Error('the fixture listener did not start');
  const stdin = new StuckTerminal();
  const { code, err } = await run({
    argv: ['doctor'],
    env: live.env,
    channel: { stdin, stdinIsTTY: true, descriptor: false },
  });

  expect(code).toBe(5);
  expect(err).toContain(doctorLoginSupportAdvice);
  expect(err).not.toContain('Login passphrase:');
  expect(stdin.reads).toBe(0);
});

const recoveryCode = 'ABCD-EFGH-JKMN-PQRS-TVWX';

const descriptors: ReadonlyMap<number, string> = new Map([
  [unlockDescriptor, unlockPassphrase],
  [codeDescriptor, recoveryCode],
  [ownerCodeDescriptor, '0123-4567-89AB-CDEF-GHJK'],
]);

const withChannel = (command: LoginCommand, channel: 'stdin' | 'descriptor'): readonly string[] => {
  const argv = [...command.argv(), ...(command.unlockArgv ?? [])];
  if (channel === 'stdin') return argv;
  return command.path[0] === 'recover'
    ? [...argv, '--replacement-fd', String(loginDescriptor)]
    : [...argv, '--secret-fd', String(loginDescriptor)];
};

const admitted = (
  command: LoginCommand,
  result: { readonly code: number; readonly err: string },
): void => {
  for (const refusal of Object.values(loginRefusalTexts)) {
    expect(result.err).not.toContain(refusal);
  }
  if (command.login === 'message') expect(result.err).toContain(tooLong);
};

const refused = (
  result: { readonly code: number; readonly err: string },
  message: string,
  command: LoginCommand,
): void => {
  if (command.login === 'message') {
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(message);
  }
  expect(result.err).not.toContain(automationFlag);
};

describe('every command that reads the login passphrase follows the terminal rule', () => {
  it('covers, with the unlock passphrase table, exactly the commands that declare the automation flag', () => {
    const cli = createCli();
    const declared = everyCommandPath(cli).map((entry) => entry.join(' '));
    expect(
      new Set(
        [...loginCommands, ...terminalOnlyLoginCommands, ...unlockCommands].map((command) =>
          command.path.join(' '),
        ),
      ),
    ).toEqual(new Set(declared));
    for (const command of [...loginCommands, ...terminalOnlyLoginCommands]) {
      expect(commandAt(cli, command.path).helpInformation()).not.toContain(automationFlag);
    }
  });

  describe.each(loginCommands.map((command) => [command.path.join(' '), command] as const))(
    'stendar %s',
    (_name, command) => {
      it('refuses a piped login passphrase without the automation flag and leaves stdin unread', async () => {
        const stdin = new CountedInput(overLimit);
        const result = await run({
          argv: withChannel(command, 'stdin'),
          env: envFor(command),
          channel: { stdin, stdinIsTTY: false, descriptor: false },
          descriptors,
        });
        refused(result, loginRefusalTexts.terminalRequired, command);
        expect(stdin.reads).toBe(0);
      });
    },
  );

  describe.each(
    loginCommands
      .filter((command) => command.provesTheReadPath === true)
      .map((command) => [command.path.join(' '), command] as const),
  )(
    'stendar %s, for every command that reads the login passphrase the way it does',
    (_name, command) => {
      it('refuses a login passphrase descriptor without the automation flag and leaves it unread', async () => {
        const result = await run({
          argv: withChannel(command, 'descriptor'),
          env: envFor(command),
          channel: { stdin: new CountedInput(''), stdinIsTTY: false, descriptor: true },
          descriptors,
        });
        refused(result, loginRefusalTexts.terminalRequired, command);
        expect(result.descriptorReads).not.toContain(loginDescriptor);
      });

      it('reads a login passphrase descriptor with the automation flag when no marker is set', async () => {
        const result = await run({
          argv: [...withChannel(command, 'descriptor'), automationFlag],
          env: envFor(command),
          channel: { stdin: new CountedInput(''), stdinIsTTY: false, descriptor: true },
          descriptors,
        });
        admitted(command, result);
        expect(result.descriptorReads).toContain(loginDescriptor);
      });

      it('reads a piped login passphrase with the automation flag when no marker is set', async () => {
        const stdin = new CountedInput(overLimit);
        const result = await run({
          argv: [...withChannel(command, 'stdin'), automationFlag],
          env: envFor(command),
          channel: { stdin, stdinIsTTY: false, descriptor: false },
          descriptors,
        });
        admitted(command, result);
        expect(stdin.reads).toBeGreaterThan(0);
      });

      it('refuses with the automation flag when a marker is set and no terminal can confirm it', async () => {
        const stdin = new CountedInput(overLimit);
        const result = await run({
          argv: [...withChannel(command, 'descriptor'), automationFlag],
          env: envFor(command, { CLAUDECODE: '1' }),
          channel: { stdin, stdinIsTTY: false, descriptor: true },
          descriptors,
        });
        refused(result, loginRefusalTexts.confirmationUnavailable, command);
        expect(result.descriptorReads).not.toContain(loginDescriptor);
      });

      it('reads the login passphrase with the automation flag and a marker once the human types the confirmation at the controlling terminal', async () => {
        const confirming = separateTerminal([markerConfirmationPhrase]);
        const result = await run({
          argv: [...withChannel(command, 'descriptor'), automationFlag],
          env: envFor(command, { CLAUDECODE: '1' }),
          channel: {
            stdin: new CountedInput(''),
            stdinIsTTY: false,
            descriptor: true,
            controllingTerminal: () => confirming.terminal,
          },
          descriptors,
        });
        admitted(command, result);
        expect(result.descriptorReads).toContain(loginDescriptor);
      });

      it('refuses a mistyped marker confirmation even with the automation flag', async () => {
        const confirming = separateTerminal(['yes']);
        const result = await run({
          argv: [...withChannel(command, 'descriptor'), automationFlag],
          env: envFor(command, { CLAUDECODE: '1' }),
          channel: {
            stdin: new CountedInput(''),
            stdinIsTTY: false,
            descriptor: true,
            controllingTerminal: () => confirming.terminal,
          },
          descriptors,
        });
        refused(result, loginRefusalTexts.confirmationMismatch, command);
        expect(result.descriptorReads).not.toContain(loginDescriptor);
      });

      it('reads the login passphrase typed at the terminal without the automation flag', async () => {
        const terminal = new TypedTerminal([...(command.unlockLines ?? []), overLimit]);
        const result = await run({
          argv: command.argv(),
          env: envFor(command),
          channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
          descriptors,
        });
        admitted(command, result);
        expect(terminal.rawModes.slice(-2)).toEqual([true, false]);
      });
    },
  );
});

describe('stendar recover reads the recovery code at the terminal or from its descriptor', () => {
  const malformed = 'The recovery code is not in the form `stendar recovery-codes` shows.';
  const malformedCode = 'ABCD-EFGH-JKMN';
  const typedForTheShell = 'typed for the shell';

  it('names the terminal and --code-fd when it has neither, and leaves stdin unread', async () => {
    const stdin = new CountedInput(overLimit);
    const result = await run({
      argv: ['recover'],
      env: envFor(enrolled(['recover'])),
      channel: { stdin, stdinIsTTY: false, descriptor: false },
    });
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain('Run it at a terminal, or pass the code with --code-fd <fd>.');
    expect(stdin.reads).toBe(0);
  });

  it('refuses a mistyped code before it asks for the replacement passphrase', async () => {
    const terminal = new TypedTerminal([malformedCode]);
    const result = await run({
      argv: ['recover'],
      env: envFor(enrolled(['recover'])),
      channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
    });
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(malformed);
    expect(result.err).not.toContain(malformedCode);
    expect(result.err).not.toContain('Login passphrase:');
    expect(terminal.isRaw).toBe(false);
  });

  it('refuses a malformed code on the descriptor and leaves stdin unread', async () => {
    const stdin = new CountedInput(overLimit);
    const result = await run({
      argv: ['recover', '--code-fd', String(codeDescriptor), automationFlag],
      env: envFor(enrolled(['recover'])),
      channel: { stdin, stdinIsTTY: false, descriptor: false },
      descriptors: new Map([[codeDescriptor, `${malformedCode}\n`]]),
    });
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(malformed);
    expect(stdin.reads).toBe(0);
  });

  it.each(
    ['--code-fd', '--replacement-fd', '--client-key-fd', '--write-client-key-fd'].flatMap(
      (option) => ['', 'abc'].map((value) => [option, value] as const),
    ),
  )('refuses %s "%s" without prompting or reading any input', async (option, value) => {
    const terminal = new TypedTerminal([typedForTheShell]);
    const result = await run({
      argv: ['recover', option, value],
      env: envFor(enrolled(['recover'])),
      channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
      descriptors,
    });
    expect(result.code, result.err).toBe(2);
    expect(result.err.trim()).toBe(`${option} must be a file descriptor number.`);
    expect(result.descriptorReads).toEqual([]);
    expect(terminal.rawModes).toEqual([]);
    expect(await unreadAfterTheCommand(terminal)).toBe(typedForTheShell);
  });

  it.each([
    ['malformed', new Map([[codeDescriptor, malformedCode]]), malformed],
    ['unreadable', new Map<number, string>(), 'The recovery code descriptor could not be read.'],
  ])(
    'leaves the terminal alone when it refuses a %s code on the descriptor',
    async (_name, supplied, message) => {
      const terminal = new TypedTerminal([typedForTheShell]);
      const result = await run({
        argv: ['recover', '--code-fd', String(codeDescriptor)],
        env: envFor(enrolled(['recover'])),
        channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
        descriptors: supplied,
      });
      expect(result.code, result.err).toBe(2);
      expect(result.err).toContain(message);
      expect(terminal.rawModes).toEqual([]);
      expect(await unreadAfterTheCommand(terminal)).toBe(typedForTheShell);
    },
  );

  it('leaves a terminal it read before alone when it refuses a malformed code on the descriptor', async () => {
    const terminal = new TypedTerminal([malformedCode]);
    const recover = (options: readonly string[]) =>
      run({
        argv: ['recover', ...options],
        env: envFor(enrolled(['recover'])),
        channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
        descriptors: new Map([[codeDescriptor, malformedCode]]),
      });
    const typed = await recover([]);
    expect(typed.err).toContain(malformed);
    const rawModesOfTheTypedRead = [...terminal.rawModes];
    terminal.push(Buffer.from(typedForTheShell));

    const supplied = await recover(['--code-fd', String(codeDescriptor)]);

    expect(supplied.code, supplied.err).toBe(2);
    expect(supplied.err).toContain(malformed);
    expect(rawModesOfTheTypedRead).toContain(true);
    expect(terminal.rawModes).toEqual(rawModesOfTheTypedRead);
    expect(await unreadAfterTheCommand(terminal)).toBe(typedForTheShell);
  });

  it.each([
    ['typed at the terminal', 'refuses as malformed', malformedCode, 2],
    ['typed at the terminal', 'accepts', recoveryCode, 3],
    ['on the descriptor', 'refuses as malformed', malformedCode, 2],
    ['on the descriptor', 'accepts', recoveryCode, 3],
  ])('leaves no copy in memory of a code %s that it %s', async (source, _outcome, code, exit) => {
    const typed = source === 'typed at the terminal';
    const passphrase = randomBytes(12).toString('hex');
    const tracking = trackSecretAllocations(code);
    try {
      const terminal = new TypedTerminal([...(typed ? [code] : []), passphrase, passphrase]);
      const result = await run({
        argv: ['recover', ...(typed ? [] : ['--code-fd', String(codeDescriptor)])],
        env: envFor(enrolled(['recover'])),
        channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
        descriptors: new Map([[codeDescriptor, code]]),
      });
      expect(result.code, result.err).toBe(exit);
      expect(tracking.counts().tracked).toBeGreaterThan(0);
      expect(tracking.counts().unwiped).toBe(0);
    } finally {
      tracking.stop();
    }
  });
});

describe.each(
  terminalOnlyLoginCommands.map((command) => [command.path.join(' '), command] as const),
)('stendar %s reads the login passphrase only at a terminal', (_name, command) => {
  it('refuses a piped login passphrase without the automation flag and leaves stdin unread', async () => {
    const stdin = new CountedInput(overLimit);
    const result = await run({
      argv: withChannel(command, 'stdin'),
      env: envFor(command),
      channel: { stdin, stdinIsTTY: false, descriptor: false },
      descriptors,
    });
    refused(result, loginRefusalTexts.terminalRequired, command);
    expect(stdin.reads).toBe(0);
  });

  it.each([
    ['the automation flag with a piped passphrase', 'stdin', [automationFlag]],
    ['a passphrase descriptor', 'descriptor', []],
    ['a passphrase descriptor with the automation flag', 'descriptor', [automationFlag]],
  ] as const)('refuses %s before it reads any passphrase', async (_case, channel, extra) => {
    const stdin = new CountedInput(overLimit);
    const result = await run({
      argv: [...withChannel(command, channel), ...extra],
      env: envFor(command),
      channel: { stdin, stdinIsTTY: false, descriptor: channel === 'descriptor' },
      descriptors,
    });
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(terminalOnlyRefusal);
    expect(result.err).not.toContain(automationFlag);
    expect(stdin.reads).toBe(0);
    expect(result.descriptorReads).not.toContain(loginDescriptor);
  });

  it('reads the login passphrase typed at the terminal', async () => {
    const terminal = new TypedTerminal([overLimit]);
    const result = await run({
      argv: command.argv(),
      env: envFor(command),
      channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
      descriptors,
    });
    admitted(command, result);
    expect(terminal.rawModes.slice(-2)).toEqual([true, false]);
  });
});

describe.each(
  [...loginCommands, ...terminalOnlyLoginCommands].flatMap((command) =>
    command.typedPassphraseRefusal === undefined
      ? []
      : [[command.path.join(' '), command, command.typedPassphraseRefusal] as const],
  ),
)('stendar %s after it refuses the input it read at the terminal', (_name, command, refusal) => {
  it('leaves no copy in memory of the input typed ahead of the next prompt', async () => {
    const typedAhead = randomBytes(12).toString('hex');
    const typed = randomBytes(12).toString('hex');
    const entries = command.confirmsTypedPassphrase === true ? [typed, typed] : [typed];
    const terminal = new TypedTerminal([...entries, typedAhead]);
    const tracking = trackSecretAllocations(typedAhead);
    try {
      const result = await run({
        argv: command.argv(),
        env: envFor(command),
        channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
        descriptors,
      });
      expect(result.code, result.err).toBe(refusal.code);
      expect(result.err).toContain(refusal.message);
      expect(tracking.counts().tracked).toBeGreaterThan(0);
      expect(tracking.counts().unwiped).toBe(0);
    } finally {
      tracking.stop();
    }
  });
});

const unlockDescriptors: ReadonlyMap<number, string> = new Map([[unlockDescriptor, overLimit]]);

const withUnlockDescriptor = (command: UnlockCommand): readonly string[] => [
  ...command.argv(),
  unlockDescriptorFlag,
  String(unlockDescriptor),
];

const freshEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...scratch('stendar-unlock-table-fresh-').env,
  ...extra,
});

const confirmingTerminal = (line: string) => {
  const { terminal } = separateTerminal([line]);
  return () => terminal;
};

const unlockRefused = (
  result: { readonly code: number; readonly err: string },
  message: string,
): void => {
  expect(result.code, result.err).toBe(2);
  expect(result.err).toContain(message);
  expect(result.err).not.toContain(automationFlag);
};

const unlockRead = (result: { readonly err: string }): void => {
  for (const refusal of Object.values(loginRefusalTexts)) {
    expect(result.err).not.toContain(refusal);
  }
  expect(result.err).toContain(unlockTooLong);
};

describe('every command that reads the unlock passphrase follows the terminal rule', () => {
  it('covers exactly the commands that declare the unlock passphrase descriptor, and their help hides the automation flag', () => {
    const cli = createCli();
    const declared = everyCommandPath(cli, unlockDescriptorFlag).map((entry) => entry.join(' '));
    expect(new Set(unlockCommands.map((command) => command.path.join(' ')))).toEqual(
      new Set(declared),
    );
    for (const command of unlockCommands) {
      const help = commandAt(cli, command.path).helpInformation();
      expect(help).not.toContain(automationFlag);
      expect(help).toContain(unlockDescriptorFlag);
    }
  });

  describe.each(unlockCommands.map((command) => [command.path.join(' '), command] as const))(
    'stendar %s',
    (_name, command) => {
      it('refuses an unlock passphrase descriptor without the automation flag and leaves it unread', async () => {
        const result = await run({
          argv: withUnlockDescriptor(command),
          env: freshEnv(),
          channel: { stdin: new CountedInput(''), stdinIsTTY: false, descriptor: false },
          descriptors: unlockDescriptors,
        });
        unlockRefused(result, loginRefusalTexts.terminalRequired);
        expect(result.descriptorReads).not.toContain(unlockDescriptor);
      });

      it('reads an unlock passphrase descriptor with the automation flag when no marker is set', async () => {
        const result = await run({
          argv: [...withUnlockDescriptor(command), automationFlag],
          env: freshEnv(),
          channel: { stdin: new CountedInput(''), stdinIsTTY: false, descriptor: false },
          descriptors: unlockDescriptors,
        });
        unlockRead(result);
        expect(result.descriptorReads).toContain(unlockDescriptor);
      });

      it('refuses a start with piped stdin and no descriptor without the automation flag and leaves stdin unread', async () => {
        const stdin = new CountedInput(overLimit);
        const result = await run({
          argv: command.argv(),
          env: freshEnv(),
          channel: { stdin, stdinIsTTY: false, descriptor: false },
          descriptors: unlockDescriptors,
        });
        unlockRefused(result, loginRefusalTexts.terminalRequired);
        expect(result.descriptorReads).not.toContain(unlockDescriptor);
        expect(stdin.reads).toBe(0);
      });

      it('refuses with the automation flag when a marker is set and no terminal can confirm it', async () => {
        const result = await run({
          argv: [...withUnlockDescriptor(command), automationFlag],
          env: freshEnv({ AI_AGENT: '1' }),
          channel: { stdin: new CountedInput(''), stdinIsTTY: false, descriptor: false },
          descriptors: unlockDescriptors,
        });
        unlockRefused(result, loginRefusalTexts.confirmationUnavailable);
        expect(result.descriptorReads).not.toContain(unlockDescriptor);
      });

      it('reads the unlock passphrase descriptor with the automation flag and a marker once the human types the confirmation', async () => {
        const result = await run({
          argv: [...withUnlockDescriptor(command), automationFlag],
          env: freshEnv({ AI_AGENT: '1' }),
          channel: {
            stdin: new CountedInput(''),
            stdinIsTTY: false,
            descriptor: false,
            controllingTerminal: confirmingTerminal(markerConfirmationPhrase),
          },
          descriptors: unlockDescriptors,
        });
        unlockRead(result);
        expect(result.descriptorReads).toContain(unlockDescriptor);
      });

      it('refuses a mistyped marker confirmation even with the automation flag', async () => {
        const result = await run({
          argv: [...withUnlockDescriptor(command), automationFlag],
          env: freshEnv({ AI_AGENT: '1' }),
          channel: {
            stdin: new CountedInput(''),
            stdinIsTTY: false,
            descriptor: false,
            controllingTerminal: confirmingTerminal('yes'),
          },
          descriptors: unlockDescriptors,
        });
        unlockRefused(result, loginRefusalTexts.confirmationMismatch);
        expect(result.descriptorReads).not.toContain(unlockDescriptor);
      });

      it('reads the unlock passphrase typed at the Unlock passphrase: prompt without the automation flag', async () => {
        const terminal = new TypedTerminal([overLimit]);
        const result = await run({
          argv: command.argv(),
          env: freshEnv(),
          channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
          descriptors: unlockDescriptors,
        });
        expect(result.err).toContain('Unlock passphrase: ');
        expect(result.err).toContain(tooLong);
        expect(terminal.rawModes).toEqual([true, false]);
      });
    },
  );

  it.each(unlockCommands.map((command) => [command.path.join(' '), command] as const))(
    'leaves no copy in memory of the input typed ahead of the next prompt when stendar %s refuses an empty unlock passphrase typed at the terminal',
    async (_name, command) => {
      const typedAhead = randomBytes(12).toString('hex');
      const terminal = new TypedTerminal([
        ...Array.from({ length: command.typedEntries }, () => ''),
        typedAhead,
      ]);
      const tracking = trackSecretAllocations(typedAhead);
      try {
        const result = await run({
          argv: command.argv(),
          env: freshEnv(),
          channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
          descriptors: unlockDescriptors,
        });
        expect(result.code, result.err).toBe(2);
        expect(result.err).toContain('The unlock passphrase is empty.');
        expect(tracking.counts().tracked).toBeGreaterThan(0);
        expect(tracking.counts().unwiped).toBe(0);
      } finally {
        tracking.stop();
      }
    },
  );
});

describe('stendar setup applies the terminal rule to its own login passphrase read', () => {
  it('refuses a login passphrase descriptor without the automation flag after the unlock passphrase was typed at the terminal, and leaves the descriptor unread', async () => {
    const terminal = new TypedTerminal([unlockPassphrase, unlockPassphrase]);
    const result = await run({
      argv: [...setupLoginCommand.argv(), '--secret-fd', String(loginDescriptor)],
      env: freshEnv(),
      channel: { stdin: terminal, stdinIsTTY: true, descriptor: true },
      descriptors,
    });
    refused(result, loginRefusalTexts.terminalRequired, setupLoginCommand);
    expect(terminal.rawModes).toEqual([true, false, true, false]);
    expect(result.err.indexOf('Confirm unlock passphrase: ')).toBeLessThan(
      result.err.indexOf(loginRefusalTexts.terminalRequired),
    );
    expect(result.descriptorReads).not.toContain(loginDescriptor);
  });
});

describe("terminal warnings on the agent's own computer profile", () => {
  const agentComputerEnv = (): NodeJS.ProcessEnv => {
    if (live === undefined) throw new Error('the live daemon did not start');
    const liveConfig = live.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR;
    const config = path.join(scratch('stendar-login-table-agent-computer-').root, 'agent-config');
    mkdirSync(config, { mode: 0o700 });
    for (const file of ['installation-trust.json', 'enrollment-receipt.json']) {
      copyFileSync(path.join(liveConfig, file), path.join(config, file));
    }
    writeFileSync(
      path.join(config, 'install-profile.json'),
      `${JSON.stringify({
        version: 'install-profile.v1',
        profile: 'agent-computer',
        stateDirectory: live.env.STENDAR_LOCAL_RUNTIME_STATE_DIR,
      })}\n`,
    );
    return { ...live.env, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config };
  };
  const approve = ['proposals', 'decide', actionId, '--approve'];

  it('prints the warning once before the passphrase, then refuses a piped passphrase and leaves stdin unread', async () => {
    const stdin = new CountedInput(overLimit);
    const result = await run({
      argv: approve,
      env: agentComputerEnv(),
      channel: { stdin, stdinIsTTY: false, descriptor: false },
    });

    expect(result.err.startsWith(`${agentComputerApproveWarning}\n`), result.err).toBe(true);
    expect(result.err.split(agentComputerApproveWarning)).toHaveLength(2);
    expect(result.code, result.err).toBe(2);
    expect(result.err).toContain(loginRefusalTexts.terminalRequired);
    expect(stdin.reads).toBe(0);
  });

  it('prints the warning, then reads the login passphrase typed at the terminal under the existing rule', async () => {
    const terminal = new TypedTerminal([overLimit]);
    const result = await run({
      argv: approve,
      env: agentComputerEnv(),
      channel: { stdin: terminal, stdinIsTTY: true, descriptor: false },
    });

    expect(result.err.startsWith(`${agentComputerApproveWarning}\n`), result.err).toBe(true);
    for (const refusal of Object.values(loginRefusalTexts)) {
      expect(result.err).not.toContain(refusal);
    }
    expect(result.err).toContain(tooLong);
    expect(terminal.rawModes.slice(-2)).toEqual([true, false]);
  });

  it.each([
    ['--reject on the agent computer profile', agentComputerEnv, '--reject'],
    [
      '--approve on the same-user profile',
      () => envFor(enrolled(['proposals', 'decide'])),
      '--approve',
    ],
  ] as const)('prints no warning for %s', async (_case, env, flag) => {
    const result = await run({
      argv: ['proposals', 'decide', actionId, flag],
      env: env(),
      channel: { stdin: new CountedInput(overLimit), stdinIsTTY: false, descriptor: false },
    });

    expect(result.err).not.toContain(agentComputerApproveWarning);
    expect(result.err).toContain(loginRefusalTexts.terminalRequired);
  });

  it('prints the warning once before proposals review reads the login passphrase', async () => {
    const result = await run({
      argv: ['proposals', 'review'],
      env: agentComputerEnv(),
      channel: { stdin: new CountedInput(overLimit), stdinIsTTY: false, descriptor: false },
    });

    expect(result.err.startsWith(`${agentComputerApproveWarning}\n`), result.err).toBe(true);
    expect(result.err.split(agentComputerApproveWarning)).toHaveLength(2);
    expect(result.code).not.toBe(0);
  });

  const issuing = {
    'credential issue': (scope: string) => [
      'credential',
      'issue',
      '--kind',
      'agent',
      '--name',
      'agent-computer-card',
      '--scope',
      scope,
    ],
    'mcp remote add': (scope: string) => [
      'mcp',
      'remote',
      'add',
      'grok-bot',
      '--output-fd',
      '1',
      '--scope',
      scope,
    ],
  } as const;

  it.each(
    Object.keys(issuing).flatMap((command) => [
      [command, 'grants actions:approve-on-card', 'actions:approve-on-card', 2] as const,
      [command, 'grants only other scopes', 'audit:read', 1] as const,
    ]),
  )('warns once on %s only when it %s', async (command, _case, scope, pieces) => {
    const result = await run({
      argv: issuing[command as keyof typeof issuing](scope),
      env: agentComputerEnv(),
      channel: { stdin: new CountedInput(overLimit), stdinIsTTY: false, descriptor: false },
    });

    expect(result.err.split(agentComputerCardScopeWarning), result.err).toHaveLength(pieces);
  });
});
