import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as connectNet, createServer as createNetServer, type Socket } from 'node:net';
import { PassThrough, Readable, Writable } from 'node:stream';
import { createServer as createTlsServer } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Cause, Effect, Exit, Schema } from 'effect';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { CommanderError, type Command } from 'commander';
import { assert, describe, expect, it } from 'vitest';
import {
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  classifyClientProtocolFailure,
} from '@stendar/client-protocol';
import { decisionChallengeSigningBytes } from '@stendar/control/identity/sessions/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
} from '@stendar/control/authority/proposals';
import {
  DiagnosticReferenceSchema,
  InvocationRejectedSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { createCli } from '../src/cli.js';
import {
  integrationExitCodes,
  locateInstallationEndpoint,
  readCommandSecret,
  readLoginPassphrase,
  runIntegrationArgv,
  secretReadLimit,
  withProcessSessionKey,
  type IntegrationRuntime,
  type SecretInputStream,
} from '../src/integration/index.js';
import {
  beginHumanAuthentication,
  completeHumanAuthentication,
  reportTransportError,
} from '../src/integration/execute.js';
import { acquireOwnedHumanSession } from '../src/integration/human-session.js';
import type { CuratedConnection } from '../src/integration/curated-support.js';
import {
  InvocationOutcomeUnknown,
  LookupFailed,
  beginChange,
  recordingChanges,
} from '../src/integration/outcome-unknown.js';
import { adviceWords } from './advised-commands.js';
import { builtCliProcessesAtOnce, mapWithAtMost } from './limited-concurrency.js';
import { credentialReceiptCheck, credentialReceiptSteps } from './outcome-unknown.js';
import { repeatAdvice } from '../../../scripts/lint/rerun-advice.ts';
import { pythonTerminalWaitsForInput, stallsAfterItsPrompt } from './pty-driver.js';
import {
  claimCallerDescriptors,
  readOpenedFile,
  readProtectedLine,
  typedAheadRuling,
} from '../src/integration/secret-input.js';
import {
  digest,
  token,
  streams,
  tlsIdentity,
  principal,
  publicKeyObject,
  listenerOptions,
  humanSessionFixture,
  writeTrust,
  type EnrolledHuman,
  writeEnrollmentRecord,
  lifecycle,
  layout,
  secretStdin,
  exerciseOwnedHumanCommand,
  fixtureListener,
  type ClientProtocolListenerOptions,
} from './owned-human-harness.js';
import { publishedOperation } from '../../../apps/local-runtime/tests/fixtures/redesign/published-operations.js';
import { matching } from '../../../tests/matchers.js';
import { disclosureFailure, invocationRejected, normalizedResult } from './runtime-refusals.js';
import {
  cancelledSecretText,
  forbiddenSecretText,
  outputNotTerminalText,
} from './passphrase-terminal-harness.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';

const jsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const printedField = (text: string, ...path: readonly string[]): unknown =>
  path.reduce<unknown>((value, key) => jsonRecord(value)[key], JSON.parse(text));

const resolvePackage = createRequire(import.meta.url).resolve;
const tsxCli = resolvePackage('tsx/cli');
const tsxLoader = pathToFileURL(resolvePackage('tsx')).href;

const childEnv = (
  paths: { readonly env: NodeJS.ProcessEnv },
  argv: readonly string[],
): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: paths.env.HOME,
  TMPDIR: paths.env.TMPDIR,
  XDG_CONFIG_HOME: paths.env.XDG_CONFIG_HOME,
  XDG_STATE_HOME: paths.env.XDG_STATE_HOME,
  XDG_CACHE_HOME: paths.env.XDG_CACHE_HOME,
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: paths.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
  STENDAR_LOCAL_RUNTIME_STATE_DIR: paths.env.STENDAR_LOCAL_RUNTIME_STATE_DIR,
  STENDAR_INTEGRATION_ARGV: JSON.stringify(argv),
});
const harness = fileURLToPath(new URL('./integration-spawn-harness.ts', import.meta.url));
class ExplodingInput extends Readable implements SecretInputStream {
  override _read(): void {
    this.destroy(new Error('stdin was read'));
  }
}

class FakeTerminal extends Readable implements SecretInputStream {
  isRaw = false;
  sawRawRead = false;

  override _read(): void {}

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode) {
      this.sawRawRead = true;
      this.push(Buffer.from(`${token}\n`));
      this.push(null);
    }
    return this;
  }
}

class ScriptedTerminal extends Readable implements SecretInputStream {
  isRaw = false;

  private readonly chunks: readonly Buffer[];

  constructor(chunks: readonly Buffer[]) {
    super();
    this.chunks = chunks;
  }

  override _read(): void {}

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode) {
      for (const chunk of this.chunks) this.push(chunk);
      this.push(null);
    }
    return this;
  }
}

class ChunkPerPromptTerminal extends Readable implements SecretInputStream {
  isRaw = false;
  private prompts = 0;

  private readonly chunks: readonly Buffer[];

  constructor(chunks: readonly Buffer[]) {
    super();
    this.chunks = chunks;
  }

  override _read(): void {}

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode) {
      const chunk = this.chunks[this.prompts];
      this.prompts += 1;
      if (chunk !== undefined) this.push(chunk);
    }
    return this;
  }
}

const pkcs8Ed25519Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');

const scanNeedles = async (root: string, needles: readonly Buffer[]): Promise<boolean> => {
  const found = async (directory: string): Promise<boolean> => {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      return false;
    }
    for (const entry of entries) {
      const path = join(directory, entry);
      const facts = await stat(path);
      if (facts.isDirectory()) {
        if (await found(path)) return true;
        continue;
      }
      if (!facts.isFile()) continue;
      const contents = await readFile(path);
      if (contents.includes('PRIVATE KEY') || contents.includes(pkcs8Ed25519Prefix)) return true;
      if (needles.some((needle) => contents.includes(needle))) return true;
    }
    return false;
  };
  return found(root);
};

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdin: SecretInputStream;
    readonly stdinIsTTY?: boolean;
    readonly platform?: NodeJS.Platform;
  },
) => {
  const captured = streams();
  let code = 0;
  const runtime: Partial<IntegrationRuntime> = {
    stdin: input.stdin,
    stdout: captured.stdout,
    stderr: captured.stderr,
    env: input.env,
    platform: input.platform ?? 'linux',
    stdinIsTTY: input.stdinIsTTY ?? false,
    setExitCode: (next) => {
      code = next;
    },
  };
  const result = await runIntegrationArgv(argv, runtime);
  return { code: result, recorded: code, ...captured.text() };
};

const suppliedByteWindow = 4;

const leakedSuppliedBytes = (channel: string, supplied: string): string | undefined => {
  const output = Buffer.from(channel);
  const bytes = Buffer.from(supplied);
  const width = Math.min(suppliedByteWindow, bytes.byteLength);
  if (width === 0) return undefined;
  for (let index = 0; index <= bytes.byteLength - width; index += 1) {
    const window = bytes.subarray(index, index + width);
    if (output.includes(window)) return window.toString('hex');
  }
  return undefined;
};

const expectNoSuppliedBytes = (
  position: string,
  channels: { readonly stdout: string; readonly stderr: string; readonly envelope: string },
  supplied: readonly string[],
): void => {
  for (const token of supplied) {
    for (const [name, text] of Object.entries(channels)) {
      expect(leakedSuppliedBytes(text, token), `${position} ${name}`).toBeUndefined();
    }
  }
};

const ptyPassphraseBudgetSeconds = 20;

const ptyPassphraseCaptureScript = `
import os, pty, select, subprocess, sys, base64, time
${pythonTerminalWaitsForInput}
budget = ${ptyPassphraseBudgetSeconds}
started = time.monotonic()
master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[1:-1], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
secret = sys.argv[-1].encode()
chunks = []
sent = False
try:
    while True:
        remaining = budget - (time.monotonic() - started)
        if remaining <= 0:
            break
        prompted = (not sent) and b'Login passphrase:' in b''.join(chunks)
        ready, _, _ = select.select([master], [], [], min(0.005 if prompted else 0.25, remaining))
        if ready:
            try:
                data = os.read(master, 4096)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)
        if (not sent) and b'Login passphrase:' in b''.join(chunks) and waits_for_input(proc.pid):
            os.write(master, secret + b'\\r')
            sent = True
        if proc.poll() is not None:
            break
    if proc.poll() is None:
        remaining = max(0.05, budget - (time.monotonic() - started))
        try:
            proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
finally:
    try:
        os.close(master)
    except OSError:
        pass
code = proc.returncode if proc.returncode is not None else 1
sys.stdout.buffer.write(b'CODE %d\\n' % (code if code >= 0 else 1))
sys.stdout.buffer.write(base64.b64encode(b''.join(chunks)))
`;
import { requestedByAgent } from './request-requester-fixture.js';
import {
  enrollmentRequestClaimed,
  enrollmentRequestCreated,
  enrollmentRequestVisible,
} from './enrollment-answers.js';

const capturePtyPassphrase = async (input: {
  readonly argv: readonly string[];
  readonly passphrase: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly exitCode: number;
  readonly innerExitCode: number;
  readonly text: string;
  readonly errorOutput: string;
}> => {
  const child = spawn(
    'python3',
    ['-c', ptyPassphraseCaptureScript, ...input.argv, input.passphrase],
    {
      env: input.env ?? { ...isolatedChildEnvironment(), PATH: process.env.PATH },
    },
  );
  let output = '';
  let errorOutput = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errorOutput += chunk;
  });
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
  const newline = output.indexOf('\n');
  const codeLine = newline === -1 ? output : output.slice(0, newline);
  const encoded = newline === -1 ? '' : output.slice(newline + 1);
  const parsed = /^CODE (-?\d+)$/u.exec(codeLine);
  return {
    exitCode,
    innerExitCode: parsed === null ? 1 : Number(parsed[1]),
    text: Buffer.from(encoded, 'base64').toString('utf8'),
    errorOutput,
  };
};

describe('client protocol integration commands', () => {
  it('returns negotiated capabilities as JSON with exit code 0', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions(),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(['capabilities', '--request-id', 'req_capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(result.code).toBe(0);
      expect(integrationExitCodes.success).toBe(0);
      const envelope = JSON.parse(result.out) as {
        requestId: string;
        idempotencyKey?: string;
        result: { kind: string; catalogRevision: string };
      };
      expect(envelope.requestId).toBe('req_capabilities');
      expect(envelope.idempotencyKey).toBeUndefined();
      expect(envelope.result.kind).toBe('capabilities');
      expect(envelope.result.catalogRevision).toBe('catalog_cli_fixture');
      expect(result.err).toContain('Accepted capabilities.');
      expect(result.err).not.toContain(token);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('mounts the integration commands on the legacy CLI', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions(),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const captured = streams();
    let code = 0;
    try {
      const program = createCli({
        integrationCommand: {
          runtime: {
            stdin: secretStdin(`${token}\n`),
            stdout: captured.stdout,
            stderr: captured.stderr,
            env: paths.env,
            platform: 'linux',
            stdinIsTTY: false,
            setExitCode: (next) => {
              code = next;
            },
          },
        },
      });
      expect(program.commands.map((command) => command.name())).toContain('capabilities');
      await program.parseAsync(['capabilities'], { from: 'user' });
      expect(code).toBe(0);
      expect(printedField(captured.text().out, 'result', 'kind')).toBe('capabilities');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('exits with the connection-failure code and sends no application bytes for a mismatched certificate', async () => {
    const trusted = await tlsIdentity();
    const presented = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, trusted);
    let observedRequests = 0;
    const listener = await fixtureListener({
      ...listenerOptions({
        authenticate: () => {
          observedRequests += 1;
          return principal;
        },
      }),
      socketPath: paths.socketPath,
      secureContext: presented.secureContext,
    });
    try {
      const result = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(result.code).toBe(4);
      expect(integrationExitCodes.connectionFailure).toBe(4);
      expect(observedRequests).toBe(0);
      expect(result.err).toContain('INSTALLATION_IDENTITY_MISMATCH');
      expect(result.err).toContain('installation certificate does not match the trust record');
      expect(result.err).toContain('Do not send a passphrase to this endpoint.');
      expect(result.err).toContain('Repair the installation trust record');
      const envelope = JSON.parse(result.out) as {
        requestId: string;
        result: { kind: string; code: string; message: string };
      };
      expect(envelope.requestId).toMatch(/^req_[0-9a-f]{32}$/u);
      expect(envelope.result).toMatchObject({
        kind: 'command-failed',
        code: 'INSTALLATION_IDENTITY_MISMATCH',
      });
      expect(result.out).not.toContain(token);
      expect(result.err).not.toContain(token);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('does not connect when the trust record is missing or internally inconsistent', async () => {
    const paths = await layout();
    await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
    let connections = 0;
    const server = createNetServer(() => {
      connections += 1;
    });
    await new Promise<void>((resolve) => {
      server.listen(paths.socketPath, resolve);
    });
    try {
      const missing = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(missing.code).toBe(4);
      expect(missing.err).toContain('INSTALLATION_TRUST_UNAVAILABLE');
      expect(missing.err).toContain('Do not send a passphrase to this endpoint.');
      expect(connections).toBe(0);

      const identity = await tlsIdentity();
      await writeTrust(paths.config, identity);
      const recordPath = join(paths.config, 'installation-trust.json');
      const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
        publicKeyFingerprint: string;
      };
      record.publicKeyFingerprint = 'ab'.repeat(32);
      await writeFile(recordPath, JSON.stringify(record));
      const inconsistent = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(inconsistent.code).toBe(4);
      expect(connections).toBe(0);
    } finally {
      server.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects flag and environment secrets before stdin is read and names stdin and --secret-fd', async () => {
    const paths = await layout();
    const flagged = await run(['capabilities', '--secret', 'from-flag'], {
      env: paths.env,
      stdin: new ExplodingInput(),
    });
    expect(flagged.code).toBe(2);
    expect(flagged.err).toContain('stdin');
    expect(flagged.err).toContain('--secret-fd');
    expect(flagged.err).toContain(forbiddenSecretText);

    const environment = await run(['capabilities'], {
      env: { ...paths.env, STENDAR_PASSWORD: 'env-secret-should-not-appear' },
      stdin: new ExplodingInput(),
    });
    expect(environment.code).toBe(2);
    expect(environment.err).toContain('stdin');
    expect(environment.err).toContain('--secret-fd');
    expect(environment.err).not.toContain('env-secret-should-not-appear');
    await rm(paths.root, { recursive: true, force: true });
  });

  it('rejects the old custody passphrase variable before stdin is read, as it rejects other secret variables', async () => {
    const paths = await layout();
    try {
      const result = await run(['capabilities'], {
        env: {
          ...paths.env,
          STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: 'old-custody-passphrase-should-not-appear',
        },
        stdin: new ExplodingInput(),
      });
      expect(result.code).toBe(2);
      expect(result.err).toContain(forbiddenSecretText);
      expect(`${result.out}${result.err}`).not.toContain(
        'old-custody-passphrase-should-not-appear',
      );
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('shows help without reading stdin when a forbidden environment variable is set', async () => {
    const paths = await layout();
    try {
      const help = await run(['capabilities', '--help'], {
        env: { ...paths.env, STENDAR_PASSPHRASE: 'present' },
        stdin: new ExplodingInput(),
      });
      expect(help.code).toBe(0);
      expect(help.out).toContain('capabilities');
      expect(help.err).not.toContain('present');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('accepts --secret-fd and does not treat it as --secret', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions(),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const fdPath = join(paths.temp, 'secret');
    await writeFile(fdPath, `${token}\n`);
    const fd = openSync(fdPath, 'r');
    try {
      const result = await run(['capabilities', '--secret-fd', String(fd)], {
        env: { ...paths.env, STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: 'unrelated' },
        stdin: new ExplodingInput(),
      });
      expect(result.code).toBe(0);
      expect(printedField(result.out, 'result', 'kind')).toBe('capabilities');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('strips exactly one trailing newline and keeps the rest of the secret', async () => {
    const identity = await tlsIdentity();
    const seen: string[] = [];
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions({
        authenticate: (credential) => {
          if (credential.kind !== 'non-human-credential') return undefined;
          seen.push(credential.secret);
          return credential.secret.length > 0 ? principal : undefined;
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      expect(
        (await run(['capabilities'], { env: paths.env, stdin: secretStdin(' hello \n') })).code,
      ).toBe(0);
      expect(
        (await run(['capabilities'], { env: paths.env, stdin: secretStdin('hello\n\n') })).code,
      ).toBe(0);
      expect(
        (await run(['capabilities'], { env: paths.env, stdin: secretStdin('hello\r\n') })).code,
      ).toBe(0);
      expect(seen).toEqual([' hello ', 'hello\n', 'hello\r']);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('accepts a 1024 byte passphrase and rejects 1025 bytes after authentication begins', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const methods: string[] = [];
    const listener = await fixtureListener({
      ...listenerOptions({
        ceremony: async (request) => {
          methods.push(request.method);
          if (request.method === 'identity.authentication.begin') {
            return {
              kind: 'ceremony-result' as const,
              method: request.method,
              payload: {
                kind: 'challenge',
                challengeId: `hch_${'ab'.repeat(16)}`,
                challenge: Buffer.alloc(32).toString('base64url'),
                humanId: 'human_test',
                admissionEpoch: 1,
                runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
              },
            };
          }
          return {
            kind: 'ceremony-result' as const,
            method: request.method,
            payload: { kind: 'rejected' },
          };
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const accepted = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${'a'.repeat(1024)}\n`),
      });
      expect(accepted.code).toBe(3);
      expect(accepted.err).not.toContain('too-long');
      expect(methods).toEqual([
        'identity.authentication.begin',
        'identity.authentication.complete',
      ]);

      methods.length = 0;
      const rejected = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin(`${'b'.repeat(1025)}\n`),
      });
      expect(rejected.code).toBe(2);
      expect(rejected.err).toContain('invalid-secret: too-long');
      expect(methods).toEqual(['identity.authentication.begin']);
      expect(rejected.out).not.toContain('b'.repeat(8));
      expect(rejected.err).not.toContain('b'.repeat(8));
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects an empty non-human credential with the protocol limit, not the passphrase reason', async () => {
    const paths = await layout();
    try {
      const empty = await run(['capabilities'], { env: paths.env, stdin: secretStdin('') });
      expect(empty.code).toBe(2);
      expect(empty.err).toContain('The credential is not accepted by the protocol.');
      expect(empty.err).not.toContain('invalid-secret');
      const envelope = JSON.parse(empty.out) as { result: { code: string } };
      expect(envelope.result.code).toBe('REJECTED');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects a max-length multibyte credential when another byte follows the newline', async () => {
    const paths = await layout();
    const prefix = '你'.repeat(4096);
    try {
      const exact = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${prefix}\n`),
      });
      expect(exact.code).toBe(4);
      expect(exact.err).toContain('INSTALLATION_TRUST_UNAVAILABLE');

      const tailed = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${prefix}\nTAIL`),
      });
      expect(tailed.code).toBe(2);
      expect(tailed.err).toContain('The credential is not accepted by the protocol.');
      expect(tailed.out).not.toContain('TAIL');
      expect(tailed.err).not.toContain('TAIL');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('accepts a 4096-character non-ASCII credential and rejects 4097 characters locally', async () => {
    const paths = await layout();
    try {
      const accepted = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${'é'.repeat(4096)}\n`),
      });
      expect(accepted.code).toBe(4);
      expect(accepted.err).toContain('INSTALLATION_TRUST_UNAVAILABLE');
      expect(accepted.err).not.toContain('not accepted by the protocol');

      const rejected = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${'é'.repeat(4097)}\n`),
      });
      expect(rejected.code).toBe(2);
      expect(rejected.err).toContain('The credential is not accepted by the protocol.');
      expect(rejected.err).not.toContain('invalid-secret');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('omits failure prose that contains the stdin secret', async () => {
    const paths = await layout();
    try {
      for (const secret of ['passphrase', 'a']) {
        const result = await run(['capabilities'], {
          env: paths.env,
          stdin: secretStdin(`${secret}\n`),
        });
        expect(result.code).toBe(4);
        const envelope = JSON.parse(result.out) as { result: { code: string; message: string } };
        expect(envelope.result.code).toBe('INSTALLATION_TRUST_UNAVAILABLE');
        expect(envelope.result.message).toBe('INSTALLATION_TRUST_UNAVAILABLE');
        expect(result.err).toBe('INSTALLATION_TRUST_UNAVAILABLE\n');
        expect(result.out).not.toContain('Do not send a passphrase');
        if (secret !== 'a') {
          expect(result.out).not.toContain(secret);
          expect(result.err).not.toContain(secret);
        }
      }
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects an inline unknown option without echoing its value', async () => {
    const paths = await layout();
    try {
      const result = await run(['capabilities', '--password=supersecret-value'], {
        env: paths.env,
        stdin: new ExplodingInput(),
      });
      expect(result.code).toBe(2);
      expect(result.out).not.toContain('supersecret-value');
      expect(result.err).not.toContain('supersecret-value');
      expect(result.err).toContain('--secret-fd');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects an inline value for an option the selected command does not register', async () => {
    const paths = await layout();
    const secret = 'supersecret-value';
    const cases = [
      ['capabilities', `--input=${secret}`],
      ['describe', `--for=${secret}`],
      ['invoke', `--arguments=${secret}`],
      ['query', `--idempotency-key=${secret}`],
      ['wait', `--contract-digest=${secret}`],
      ['operation-recover', `--output-digest=${secret}`],
      ['capabilities', '--', `--input=${secret}`],
    ];
    try {
      for (const argv of cases) {
        const result = await run(argv, { env: paths.env, stdin: new ExplodingInput() });
        expect(result.code, argv.join(' ')).toBe(2);
        expect(result.out, argv.join(' ')).not.toContain(secret);
        expect(result.err, argv.join(' ')).not.toContain(secret);
        expect(result.err, argv.join(' ')).toContain('--secret-fd');
      }

      const captured = streams();
      let code = 0;
      const program = createCli({
        integrationCommand: {
          runtime: {
            stdin: new ExplodingInput(),
            stdout: captured.stdout,
            stderr: captured.stderr,
            env: paths.env,
            platform: 'linux',
            stdinIsTTY: false,
            setExitCode: (next) => {
              code = next;
            },
          },
        },
      });
      await program.parseAsync(['capabilities', `--input=${secret}`], { from: 'user' });
      expect(code).toBe(2);
      expect(captured.text().out).not.toContain(secret);
      expect(captured.text().err).not.toContain(secret);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('accepts an inline value for an option the command registers', async () => {
    const paths = await layout();
    try {
      const result = await run(['capabilities', '--request-id=req_inline'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(result.code).toBe(4);
      expect(printedField(result.out, 'requestId')).toBe('req_inline');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('reads --secret-fd from the option position without echoing a bad descriptor', async () => {
    const paths = await layout();
    try {
      const descriptor = await run(['capabilities', '--secret-fd=not-a-number'], {
        env: paths.env,
        stdin: new ExplodingInput(),
      });
      expect(descriptor.code).toBe(2);
      expect(descriptor.err).toContain('secret descriptor is invalid');
      expect(descriptor.out).not.toContain('not-a-number');
      expect(descriptor.err).not.toContain('not-a-number');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects an inline value outside the selected command options', async () => {
    const paths = await layout();
    const secret = 'supersecret-value';
    const cases = [
      ['--input=' + secret, 'invoke', 'op'],
      ['--secret-fd=' + secret, 'capabilities'],
      ['--', '--input=' + secret, 'invoke', 'op'],
      ['--password=' + secret],
      ['--', '--password=' + secret],
      ['invoke', 'op', '--', '--input=' + secret],
    ];
    try {
      for (const argv of cases) {
        const result = await run(argv, { env: paths.env, stdin: new ExplodingInput() });
        expect(result.code, argv.join(' ')).toBe(2);
        expect(result.out, argv.join(' ')).not.toContain(secret);
        expect(result.err, argv.join(' ')).not.toContain(secret);
        expect(result.err, argv.join(' ')).toContain('--secret-fd');
      }

      const captured = streams();
      let code = 0;
      const program = createCli({
        integrationCommand: {
          runtime: {
            stdin: new ExplodingInput(),
            stdout: captured.stdout,
            stderr: captured.stderr,
            env: paths.env,
            platform: 'linux',
            stdinIsTTY: false,
            setExitCode: (next) => {
              code = next;
            },
          },
        },
      });
      await program.parseAsync(['--input=' + secret, 'invoke', 'op'], { from: 'user' });
      expect(code).toBe(2);
      expect(captured.text().out).not.toContain(secret);
      expect(captured.text().err).not.toContain(secret);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('drops inline values from commander diagnostics in every position', async () => {
    const paths = await layout();
    const secret = 'q7-unique-token-91';
    const rows = [
      { position: 'before the command', argv: [`--foo=${secret}`, 'capabilities'] },
      { position: 'after --', argv: ['capabilities', '--', `--foo=${secret}`] },
      { position: 'no command', argv: [`--foo=${secret}`] },
      {
        position: 'unknown option on an integration command',
        argv: ['capabilities', `--foo=${secret}`],
      },
      { position: 'unknown command', argv: ['--', `--foo=${secret}`] },
      {
        position: 'newline inside an unknown command',
        argv: [`nosuch=${secret}\nkept-tail`],
      },
      {
        position: 'fullwidth equals on an integration command',
        argv: ['capabilities', `--foo\uFF1D${secret}`],
      },
    ];
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const suppliedTokens = (argv: readonly string[]): readonly string[] =>
      argv.filter((token) => token.includes(secret));
    try {
      for (const row of rows) {
        const start = written.length;
        const result = await run(row.argv, { env: paths.env, stdin: new ExplodingInput() });
        expectNoSuppliedBytes(
          row.position,
          {
            stdout: result.out,
            stderr: `${result.err}${written.slice(start).join('')}`,
            envelope: result.out,
          },
          suppliedTokens(row.argv),
        );
      }

      const captured = streams();
      const program = createCli({
        integrationCommand: {
          runtime: {
            stdin: new ExplodingInput(),
            stdout: captured.stdout,
            stderr: captured.stderr,
            env: paths.env,
            platform: 'linux',
            stdinIsTTY: false,
          },
        },
      });
      const override = (command: Command): void => {
        command.exitOverride();
        for (const child of command.commands) override(child);
      };
      override(program);
      const legacyRows = [
        ['local', `--foo=${secret}`],
        ['local', `---foo=${secret}`],
        ['local', `--=${secret}`],
        ['local', `--foo=ab'${secret}`],
        ['local', `--foo=${secret}\nkept-tail`],
        ['local', `--foo=ab'\n${secret}`],
        ['local', `--foo=${secret}\r\nkept-tail`],
        ['local', `--foo\uFF1D${secret}`],
      ];
      for (const argv of legacyRows) {
        const start = written.length;
        const before = captured.text();
        await program.parseAsync(argv, { from: 'user' }).catch((error: unknown) => {
          if (!(error instanceof CommanderError)) throw error;
        });
        const after = captured.text();
        const stdout = after.out.slice(before.out.length);
        const stderr = `${after.err.slice(before.err.length)}${written.slice(start).join('')}`;
        expectNoSuppliedBytes(
          argv.join(' '),
          { stdout, stderr, envelope: stdout },
          suppliedTokens(argv),
        );
        expect(`${stdout}${stderr}`, argv.join(' ')).toContain('unknown option');
      }
    } finally {
      process.stderr.write = write;
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('rejects an inline value when no command is selected', async () => {
    const paths = await layout();
    const secret = 'supersecret-value';
    const cases = [[`--foo=${secret}`], ['--', `--foo=${secret}`]];
    try {
      for (const argv of cases) {
        const result = await run(argv, { env: paths.env, stdin: new ExplodingInput() });
        expect(result.code, argv.join(' ')).toBe(2);
        expect(result.out, argv.join(' ')).not.toContain(secret);
        expect(result.err, argv.join(' ')).not.toContain(secret);
      }
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('omits an inline value from an unknown legacy option', async () => {
    const secret = 'supersecret-value';
    const captured = streams();
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const program = createCli({
      integrationCommand: {
        runtime: {
          stdin: new ExplodingInput(),
          stdout: captured.stdout,
          stderr: captured.stderr,
          platform: 'linux',
          stdinIsTTY: false,
        },
      },
    });
    const override = (command: Command): void => {
      command.exitOverride();
      for (const child of command.commands) override(child);
    };
    override(program);
    try {
      await program
        .parseAsync(['local', `--foo=${secret}`], { from: 'user' })
        .catch((error: unknown) => {
          if (!(error instanceof CommanderError)) throw error;
        });
      const text = `${written.join('')}${captured.text().out}${captured.text().err}`;
      expect(text).not.toContain(secret);
      expect(text).toContain('unknown option');
    } finally {
      process.stderr.write = write;
    }
  });

  it('refuses a forbidden environment variable when -- precedes the command', async () => {
    const paths = await layout();
    try {
      const result = await run(['--', 'capabilities'], {
        env: { ...paths.env, STENDAR_PASSPHRASE: 'present' },
        stdin: new ExplodingInput(),
      });
      expect(result.code).toBe(2);
      expect(result.err).toContain(forbiddenSecretText);
      expect(result.err).not.toContain('present');
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('refuses an inline secret flag when -- precedes the command', async () => {
    const paths = await layout();
    try {
      const result = await run(['--', '--password=supersecret-value', 'capabilities'], {
        env: paths.env,
        stdin: new ExplodingInput(),
      });
      expect(result.code).toBe(2);
      expect(result.out).not.toContain('supersecret-value');
      expect(result.err).not.toContain('supersecret-value');
      expect(result.err).toContain(forbiddenSecretText);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('zeros a credential that exceeds the read cap', async () => {
    const owned = Buffer.alloc(secretReadLimit + 1, 0x61);
    const captured = streams();
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new ExplodingInput(),
        stderr: captured.stderr,
        stdinIsTTY: false,
        secretFd: 3,
        login: false,
        readFileDescriptor: () => owned,
        readLimit: secretReadLimit,
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    expect(read.kind).toBe('rejected');
    expect(owned.every((byte) => byte === 0)).toBe(true);
    expect(captured.text().err).not.toContain('a'.repeat(8));
  });

  it.each([
    {
      channel: 'descriptor',
      bytes: [0x61, 0xff, 0x62, 0x0a],
      stdinIsTTY: false,
      secretFd: 3,
      stdin: (): SecretInputStream => new ExplodingInput(),
    },
    {
      channel: 'stdin',
      bytes: [0x61, 0xed, 0xa0, 0x80, 0x0a],
      stdinIsTTY: false,
      secretFd: undefined,
      stdin: (bytes: readonly number[]): SecretInputStream =>
        Readable.from([Buffer.from(bytes)]) as SecretInputStream,
    },
    {
      channel: 'terminal',
      bytes: [0x61, 0xe2, 0x82, 0x0a],
      stdinIsTTY: true,
      secretFd: undefined,
      stdin: (bytes: readonly number[]): SecretInputStream =>
        new ScriptedTerminal([Buffer.from(bytes)]),
    },
  ])(
    'refuses a new passphrase from the $channel that is not well-formed UTF-8 with invalid-unicode',
    async ({ bytes, stdinIsTTY, secretFd, stdin }) => {
      const captured = streams();
      const read = await Effect.runPromise(
        readCommandSecret({
          stdin: stdin(bytes),
          stderr: captured.stderr,
          stdinIsTTY,
          secretFd,
          login: true,
          newPassphrase: true,
          readFileDescriptor: () => Buffer.from(bytes),
          readLimit: secretReadLimit,
          typedAhead: typedAheadRuling('keep'),
        }),
      );
      expect(read).toEqual({ kind: 'rejected', message: 'invalid-secret: invalid-unicode' });
    },
  );

  it('zeros the descriptor bytes of a refused new passphrase', async () => {
    const owned = Buffer.from([0x61, 0xff, 0x62]);
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new ExplodingInput(),
        stderr: streams().stderr,
        stdinIsTTY: false,
        secretFd: 3,
        login: true,
        newPassphrase: true,
        readFileDescriptor: () => owned,
        readLimit: secretReadLimit,
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    expect(read.kind).toBe('rejected');
    expect(owned.every((byte) => byte === 0)).toBe(true);
  });

  it('keeps a leading byte order mark and multibyte UTF-8 in a new passphrase', async () => {
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new ExplodingInput(),
        stderr: streams().stderr,
        stdinIsTTY: false,
        secretFd: 3,
        login: true,
        newPassphrase: true,
        readFileDescriptor: () => Buffer.from([0xef, 0xbb, 0xbf, 0x70, 0xc3, 0xa9, 0x0a]),
        readLimit: secretReadLimit,
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    if (read.kind !== 'secret') throw new Error('the new passphrase was refused');
    expect(read.revealBytes((bytes) => Buffer.from(bytes))).toEqual(
      Buffer.from([0xef, 0xbb, 0xbf, 0x70, 0xc3, 0xa9]),
    );
  });

  it('says the socket is unavailable when trust is valid and the runtime is not listening', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    try {
      const result = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${token}\n`),
      });
      expect(result.code).toBe(4);
      expect(result.err).toContain('ENOENT');
      expect(result.err).toContain('The runtime socket is unavailable.');
      expect(result.err).not.toContain('Repair the installation trust record');
      expect(result.out).not.toContain(token);
    } finally {
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('turns terminal echo off while reading a secret and restores it afterward', async () => {
    const paths = await layout();
    const terminal = new FakeTerminal();
    const local = await run(['capabilities'], {
      env: paths.env,
      stdin: terminal,
      stdinIsTTY: true,
    });
    expect(local.code).toBe(4);
    expect(terminal.sawRawRead).toBe(true);
    expect(terminal.isRaw).toBe(false);
    expect(local.err.startsWith('Credential: ')).toBe(true);
    expect(local.err).not.toContain(token);
    await rm(paths.root, { recursive: true, force: true });
  });

  it('with a client marker set and stderr not a terminal, refuses the credential prompt before it reads the terminal', async () => {
    const paths = await layout();
    const terminal = new FakeTerminal();
    const local = await run(['capabilities'], {
      env: { ...paths.env, CLAUDECODE: '1' },
      stdin: terminal,
      stdinIsTTY: true,
    });
    expect(local.code).toBe(2);
    expect(terminal.sawRawRead).toBe(false);
    expect(local.err).toContain(outputNotTerminalText);
    expect(local.err).not.toContain('Credential: ');
    await rm(paths.root, { recursive: true, force: true });
  });

  it('omits a TTY backspace from the accepted secret instead of keeping the control byte', async () => {
    const captured = streams();
    const read = await Effect.runPromise(
      readLoginPassphrase({
        source: {
          stdin: new ScriptedTerminal([Buffer.from('ab\x08c\n')]),
          stderr: captured.stderr,
          stdinIsTTY: true,
          readFileDescriptor: () => {
            throw new Error('descriptor was read');
          },
          env: {},
          platform: 'linux',
        },
        purpose: 'login',
        readLimit: secretReadLimit,
        automation: false,
      }),
    );
    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe('ac');
    if (read.kind === 'secret') read.wipe();
    expect(captured.text().err).toBe('Login passphrase: \n');
  });

  it('removes the last UTF-8 character from a TTY secret when backspace is pressed', async () => {
    const captured = streams();
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new ScriptedTerminal([Buffer.from('a\u00e9\x08\n')]),
        stderr: captured.stderr,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        readFileDescriptor: () => {
          throw new Error('descriptor was read');
        },
        readLimit: secretReadLimit,
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe('a');
    if (read.kind === 'secret') read.wipe();
  });

  const protectedLines = async (input: {
    readonly typed: string;
    readonly limit: number;
    readonly reads: number;
  }) => {
    const stream = new PassThrough();
    stream.end(Buffer.from(input.typed));
    const lines: unknown[] = [];
    for (let read = 0; read < input.reads; read += 1) {
      const line = await readProtectedLine(stream, input.limit, new AbortController().signal);
      lines.push(
        line.kind === 'line'
          ? line.bytes.toString('utf8')
          : line.kind === 'cancelled'
            ? { kind: line.kind }
            : { kind: line.kind, nothingUnread: line.nothingUnread.reason },
      );
    }
    return lines;
  };

  it('a claimed descriptor reader returns the descriptor bytes up to its limit across several reads and closes the descriptor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stendar-fd-'));
    try {
      const path = join(directory, 'input');
      const content = Buffer.from(Array.from({ length: 10_000 }, (_, index) => index % 251));
      await writeFile(path, content);
      const fd = openSync(path, 'r');

      const read = claimCallerDescriptors()({ fd, limit: 9_001 });

      expect(read.equals(content.subarray(0, 9_001))).toBe(true);
      expect(() => fstatSync(fd)).toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('a claimed descriptor reader returns every byte of a descriptor shorter than its limit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stendar-fd-'));
    try {
      const path = join(directory, 'input');
      await writeFile(path, 'short secret\n');
      const fd = openSync(path, 'r');
      expect(claimCallerDescriptors()({ fd, limit: 8_193 }).toString('utf8')).toBe(
        'short secret\n',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('a document file read closes the descriptor it opened when the descriptor cannot carry input', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stendar-fd-'));
    try {
      const fd = openSync(directory, 'r');
      expect(() => readOpenedFile({ fd, limit: 16 })).toThrow(
        'The secret input descriptor must name a file, pipe, or socket',
      );
      expect(() => fstatSync(fd)).toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('a claimed descriptor reader throws for a descriptor it cannot read', () => {
    expect(() => claimCallerDescriptors()({ fd: 987_654, limit: 16 })).toThrow();
  });

  it('a claimed descriptor reader rejects a descriptor that cannot carry secret input without closing it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stendar-fd-'));
    const fd = openSync(directory, 'r');
    let closeFailure: unknown;
    try {
      expect(() => claimCallerDescriptors()({ fd, limit: 16 })).toThrow();
      expect(fstatSync(fd).isDirectory()).toBe(true);
    } finally {
      try {
        closeSync(fd);
      } catch (cause) {
        closeFailure = cause;
      }
      await rm(directory, { recursive: true, force: true });
    }
    expect(closeFailure).toBeUndefined();
  });

  it('readProtectedLine ends a line at CR or LF and carries the rest to the next read', async () => {
    expect(
      await protectedLines({ typed: 'one\rtwo\nthree\r\nfour\n', limit: 64, reads: 5 }),
    ).toEqual(['one', 'two', 'three', '', 'four']);
  });

  it('readProtectedLine reports an unterminated line at end of input as ended with nothing left unread, and returns none of its bytes', async () => {
    expect(await protectedLines({ typed: 'tail', limit: 64, reads: 2 })).toEqual([
      { kind: 'ended', nothingUnread: 'drained-by-the-read' },
      { kind: 'ended', nothingUnread: 'drained-by-the-read' },
    ]);
  });

  it('readProtectedLine reports a line that reaches its limit without its bytes and discards the rest of it through its line end, leaving none of it for the next read', async () => {
    expect(await protectedLines({ typed: 'abcdef\nghi\n', limit: 4, reads: 2 })).toEqual([
      { kind: 'limit', nothingUnread: 'drained-by-the-read' },
      { kind: 'ended', nothingUnread: 'drained-by-the-read' },
    ]);
  });

  it('readProtectedLine drops the last character on backspace', async () => {
    expect(await protectedLines({ typed: 'ab\u007fc\n', limit: 64, reads: 1 })).toEqual(['ac']);
  });

  it('readProtectedLine reports cancellation on an interrupt without a witness that nothing is unread, and discards the rest of that chunk', async () => {
    expect(await protectedLines({ typed: 'ab\u0003cd\n', limit: 64, reads: 2 })).toEqual([
      { kind: 'cancelled' },
      { kind: 'ended', nothingUnread: 'drained-by-the-read' },
    ]);
  });

  it('reads consecutive terminal prompts from one stdin and carries bytes after a newline to the next prompt', async () => {
    const captured = streams();
    const stdin = new ChunkPerPromptTerminal([
      Buffer.from('create\npass'),
      Buffer.from('phrase\n'),
    ]);
    const prompt = (text: string) =>
      Effect.runPromise(
        readCommandSecret({
          stdin,
          stderr: captured.stderr,
          stdinIsTTY: true,
          secretFd: undefined,
          login: true,
          prompt: text,
          readFileDescriptor: () => {
            throw new Error('descriptor was read');
          },
          readLimit: secretReadLimit,
          typedAhead: typedAheadRuling('keep'),
        }),
      );
    const first = await prompt('Choice: ');
    const second = await prompt('Login passphrase: ');
    expect(first.kind === 'secret' && first.reveal((text) => text)).toBe('create');
    expect(second.kind === 'secret' && second.reveal((text) => text)).toBe('passphrase');
    expect(stdin.destroyed).toBe(false);
    expect(stdin.isRaw).toBe(false);
    expect(captured.text().err).toBe('Choice: \nLogin passphrase: \n');
  });

  it('rejects a TTY secret prompt cancelled with interrupt instead of authenticating the typed bytes', async () => {
    const captured = streams();
    const typed = 'mistyped-secret';
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new ScriptedTerminal([Buffer.from(`${typed}\x03`)]),
        stderr: captured.stderr,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        readFileDescriptor: () => {
          throw new Error('descriptor was read');
        },
        readLimit: secretReadLimit,
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    expect(read.kind).toBe('rejected');
    expect(read).toEqual({
      kind: 'rejected',
      message: cancelledSecretText,
    });
    expect(captured.text().err).not.toContain(typed);
  });

  it('does not echo a passphrase typed on a pseudo-terminal', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const listener = await fixtureListener({
      ...listenerOptions({
        ceremony: async (request) =>
          request.method === 'identity.authentication.begin'
            ? {
                kind: 'ceremony-result' as const,
                method: request.method,
                payload: {
                  kind: 'challenge',
                  challengeId: `hch_${'ab'.repeat(16)}`,
                  challenge: Buffer.alloc(32).toString('base64url'),
                  humanId: 'human_test',
                  admissionEpoch: 1,
                  runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
                },
              }
            : {
                kind: 'ceremony-result' as const,
                method: request.method,
                payload: { kind: 'rejected' },
              },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const passphrase = 'pty-secret-value';
    try {
      const captured = await capturePtyPassphrase({
        argv: [process.execPath, tsxCli, harness],
        passphrase,
        env: childEnv(paths, ['capabilities', '--login', '--automation']),
      });
      expect({ exitCode: captured.exitCode, errorOutput: captured.errorOutput }).toEqual({
        exitCode: 0,
        errorOutput: '',
      });
      expect(captured.text).toContain('Login passphrase:');
      expect(captured.text).not.toContain(passphrase);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  }, 90_000);

  it('types the passphrase only once the command waits for it, so a stall after the prompt loses nothing', async () => {
    const captured = await capturePtyPassphrase({
      argv: ['python3', '-I', '-c', stallsAfterItsPrompt('Login passphrase: ')],
      passphrase: 'pty-secret-value',
    });
    expect({ innerExitCode: captured.innerExitCode, errorOutput: captured.errorOutput }).toEqual({
      innerExitCode: 0,
      errorOutput: '',
    });
    expect(captured.text).toContain('got pty-secret-value');
  }, 30_000);

  it('waits through six seconds of pseudo-terminal silence before delivering the typed passphrase', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-pty-silence-'));
    const delayed = join(root, 'delayed-prompt.mjs');
    const passphrase = 'pty-secret-value';
    await writeFile(
      delayed,
      [
        'await new Promise((resolve) => setTimeout(resolve, 6000));',
        "process.stderr.write('Login passphrase: ');",
        'let received = Buffer.alloc(0);',
        'for await (const chunk of process.stdin) {',
        '  received = Buffer.concat([received, chunk]);',
        '  if (received.includes(13) || received.includes(10)) break;',
        '}',
        `process.exitCode = received.includes(Buffer.from(${JSON.stringify(passphrase)})) ? 0 : 2;`,
      ].join('\n'),
    );
    try {
      const captured = await capturePtyPassphrase({
        argv: [process.execPath, delayed],
        passphrase,
      });
      expect({
        exitCode: captured.exitCode,
        innerExitCode: captured.innerExitCode,
        errorOutput: captured.errorOutput,
      }).toEqual({
        exitCode: 0,
        innerExitCode: 0,
        errorOutput: '',
      });
      expect(captured.text).toContain('Login passphrase:');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('prints a rejected invocation without a stack and uses the rejection exit code', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions({
        invoke: async (request) => ({
          revision: 'invocation-rejected.v1',
          kind: 'invocation-rejected',
          code: 'FIELD_INVALID',
          retryable: false,
          fieldIssues: [
            {
              revision: 'field-issue.v1',
              kind: 'field-issue',
              path: ['amount'],
              code: 'TOO_SMALL',
              message: 'amount is below the minimum',
            },
          ],
          nextActions: [],
          trace: TraceCorrelationSchema.parse({
            revision: 'trace-correlation.v1',
            kind: 'trace-correlation',
            traceId: 'trace_fixture',
            requestId: request.requestId ?? 'req_missing',
          }),
        }),
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(
        [
          'invoke',
          'fixture.account.read',
          '--input',
          '{"amount":0}',
          '--contract-version',
          '1',
          '--input-digest',
          digest,
          '--output-digest',
          digest,
          '--contract-digest',
          digest,
          '--idempotency-key',
          'idem_fixture',
          '--request-id',
          'req_rejected',
        ],
        { env: paths.env, stdin: secretStdin(`${token}\n`) },
      );
      expect(result.code).toBe(2);
      expect(integrationExitCodes.rejection).toBe(2);
      const envelope = JSON.parse(result.out) as {
        requestId: string;
        idempotencyKey: string;
        result: { code: string; fieldIssues: unknown[]; trace: { requestId: string } };
      };
      expect(envelope.requestId).toBe('req_rejected');
      expect(envelope.idempotencyKey).toBe('idem_fixture');
      expect(envelope.result.code).toBe('FIELD_INVALID');
      expect(envelope.result.fieldIssues).toHaveLength(1);
      expect(envelope.result.trace.requestId).toBe('req_rejected');
      expect(result.err).not.toMatch(/\n\s+at /u);
      expect(result.out).not.toContain('Error');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('hides a rejected credential from stdout and stderr', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const listener = await fixtureListener({
      ...listenerOptions(),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const secret = 'wrong-credential-value';
    try {
      const result = await run(['capabilities'], {
        env: paths.env,
        stdin: secretStdin(`${secret}\n`),
      });
      expect(result.code).toBe(3);
      expect(integrationExitCodes.protocolError).toBe(3);
      expect(result.err).toContain('AUTHENTICATION_REJECTED');
      expect(result.out).not.toContain(secret);
      expect(result.err).not.toContain(secret);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('ends its acknowledged human session exactly once and leaves no key file after a successful command', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const human = humanSessionFixture();
    const listener = await fixtureListener({
      ...listenerOptions(human.options),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(['capabilities', '--login', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(result.code).toBe(0);
      expect(printedField(result.out, 'result', 'kind')).toBe('capabilities');
      expect(human.publicKeys).toHaveLength(1);
      expect(human.endedSessions).toEqual([`hse_${'ef'.repeat(16)}`]);
      expect(human.sessions.size).toBe(0);
      expect(await scanNeedles(paths.root, human.publicKeys)).toBe(false);
      expect(result.out).not.toContain('human-passphrase');
      expect(result.err).not.toContain('human-passphrase');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('ends the acknowledged human session after a curated audit command', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const human = humanSessionFixture();
    const listener = await fixtureListener({
      ...listenerOptions({
        ...human.options,
        invoke: async () => ({
          kind: 'normalized-result',
          revision: 'normalized-invocation-result.v1',
          output: { kind: 'verified', ok: true, checkedRecords: 0 },
          trace: TraceCorrelationSchema.parse({
            revision: 'trace-correlation.v1',
            kind: 'trace-correlation',
            traceId: 'trace_fixture',
            requestId: 'curated-audit',
          }),
        }),
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(['audit', 'verify', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ kind: 'verified', ok: true });
      expect(human.endedSessions).toEqual([`hse_${'ef'.repeat(16)}`]);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('keeps a curated audit command at exit code 0 with its result and one redacted warning when session end fails', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const human = humanSessionFixture(async () => {
      throw new Error('human-passphrase cleanup-secret');
    });
    let invocations = 0;
    const listener = await fixtureListener({
      ...listenerOptions({
        ...human.options,
        invoke: async () => {
          invocations += 1;
          return {
            kind: 'normalized-result',
            revision: 'normalized-invocation-result.v1',
            output: { kind: 'verified', ok: true, checkedRecords: 0 },
            trace: TraceCorrelationSchema.parse({
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace_fixture',
              requestId: 'curated-audit',
            }),
          };
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(['audit', 'verify', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(result.code).toBe(integrationExitCodes.success);
      expect(JSON.parse(result.out)).toMatchObject({ kind: 'verified', ok: true });
      expect(invocations).toBe(1);
      expect(human.endedSessions).toEqual([`hse_${'ef'.repeat(16)}`]);
      expect(result.err.match(/Warning: human session cleanup was not confirmed/gu)).toHaveLength(
        1,
      );
      expect(result.err).not.toContain('cleanup-secret');
      expect(result.err).not.toContain('human-passphrase');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('preserves a completed business result without replay when session end fails, warns once without secrets, and clears only its local key', async () => {
    const businessResult = { kind: 'financial-operation-completed', receipt: 'fixture-receipt' };
    let executions = 0;
    const observed = await exerciseOwnedHumanCommand({
      endSession: async () => {
        throw new Error('human-passphrase cleanup-secret');
      },
      use: () =>
        Effect.sync(() => {
          executions += 1;
          return businessResult;
        }),
    });
    expect(observed.exit).toEqual(Exit.succeed(businessResult));
    expect(executions).toBe(1);
    expect(observed.err).toBe(
      'Warning: human session cleanup was not confirmed; server expiry remains the backstop.\n',
    );
    expect(observed.cleared).toBe(true);
    expect(observed.ended).toHaveLength(1);
    expect(observed.borrowedValid).toBe(true);
    expect(observed.remaining).toBe(2);
  });

  it('preserves the original command failure when the session-end request also fails', async () => {
    const failure = new Error('original command failure');
    const observed = await exerciseOwnedHumanCommand({
      endSession: async () => {
        throw new Error('cleanup failed');
      },
      use: () => Effect.fail(failure),
    });
    expect(observed.exit).toEqual(Exit.fail(failure));
    assert(Exit.isFailure(observed.exit));
    expect(Cause.squash(observed.exit.cause)).toBe(failure);
    expect(observed.cleared).toBe(true);
    expect(observed.ended).toHaveLength(1);
  });

  it('finalizes an acquired session once with a fresh signal after Effect interruption and preserves the interruption', async () => {
    const controller = new AbortController();
    const observed = await exerciseOwnedHumanCommand({
      signal: controller.signal,
      use: () => Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
    });
    expect(Exit.isFailure(observed.exit) && Cause.hasInterruptsOnly(observed.exit.cause)).toBe(
      true,
    );
    expect(observed.err).toBe('');
    expect(observed.ended).toHaveLength(1);
    expect(observed.remaining).toBe(1);
    expect(observed.borrowedValid).toBe(true);
    expect(observed.cleared).toBe(true);
  });

  it('bounds total session cleanup to five seconds after interruption even when the server never answers', async () => {
    const controller = new AbortController();
    let releaseEnd: (() => void) | undefined;
    let cleanupStarted = 0;
    try {
      const observed = await exerciseOwnedHumanCommand({
        signal: controller.signal,
        endSession: () => {
          cleanupStarted = Date.now();
          return new Promise<void>((resolve) => {
            releaseEnd = resolve;
          });
        },
        use: () => Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
      });
      const elapsed = Date.now() - cleanupStarted;
      expect(elapsed).toBeGreaterThanOrEqual(4_800);
      expect(elapsed).toBeLessThan(5_500);
      expect(Exit.isFailure(observed.exit) && Cause.hasInterruptsOnly(observed.exit.cause)).toBe(
        true,
      );
      expect(observed.ended).toHaveLength(1);
      expect(observed.cleared).toBe(true);
      expect(observed.remaining).toBe(2);
      expect(observed.err).toBe(
        'Warning: human session cleanup was not confirmed; server expiry remains the backstop.\n',
      );
    } finally {
      releaseEnd?.();
    }
  }, 10_000);

  it('clears its key and preserves business success when cleanup warning delivery fails', async () => {
    const stderr = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('stderr unavailable'));
      },
    });
    const observed = await exerciseOwnedHumanCommand({
      endSession: async () => {
        throw new Error('cleanup failed');
      },
      stderr,
      use: () => Effect.succeed('completed'),
    });
    expect(observed.exit).toEqual(Exit.succeed('completed'));
    expect(observed.cleared).toBe(true);
  });

  it('clears the local key without ending any session or executing the command when authentication is rejected', async () => {
    let executions = 0;
    const observed = await exerciseOwnedHumanCommand({
      passphrase: 'wrong-passphrase',
      use: () =>
        Effect.sync(() => {
          executions += 1;
        }),
    });
    expect(Exit.isFailure(observed.exit)).toBe(true);
    expect(executions).toBe(0);
    expect(observed.ended).toEqual([]);
    expect(observed.remaining).toBe(1);
    expect(observed.borrowedValid).toBe(true);
    expect(observed.cleared).toBe(true);
  });

  it('signs and sends only the protocol proof fields when ending a session whose acquired value carries other data', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    const human = humanSessionFixture();
    const listener = await fixtureListener({
      ...listenerOptions(human.options),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const captured = streams();
    try {
      const endpoint = locateInstallationEndpoint({ platform: 'linux', env: paths.env });
      if (endpoint.kind !== 'located') throw new Error('the fixture endpoint was not located');
      await Effect.runPromise(
        withProcessSessionKey((key) =>
          Effect.scoped(
            Effect.gen(function* () {
              const challenge = yield* beginHumanAuthentication({
                endpoint,
                key,
                humanId: 'human_test',
              });
              yield* acquireOwnedHumanSession({
                endpoint,
                key,
                stderr: captured.stderr,
                authenticate: completeHumanAuthentication({
                  endpoint,
                  key,
                  passphrase: 'human-passphrase',
                  challenge,
                }).pipe(Effect.map((session) => ({ ...session, passphrase: 'human-passphrase' }))),
              });
            }),
          ),
        ),
      );
      expect(human.endedSessions).toEqual([`hse_${'ef'.repeat(16)}`]);
      expect(human.endProofs).toHaveLength(1);
      expect(Object.keys(human.endProofs[0] ?? {}).sort()).toEqual([
        'clientTimestamp',
        'methodId',
        'payloadDigest',
        'requestId',
        'runtimeInstanceId',
        'sessionId',
        'signature',
      ]);
      expect(JSON.stringify(human.endProofs)).not.toContain('human-passphrase');
      expect(captured.text().err).toBe('');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('a connections command leaves no unread login bytes for a later read when authentication is refused after the passphrase is read', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const invoked: string[] = [];
    const listener = await fixtureListener({
      ...listenerOptions({
        ...humanSessionFixture().options,
        invoke: async (request) => {
          invoked.push(request.operation.operationId);
          throw new Error('a refused login must not invoke anything');
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const terminal = new ScriptedTerminal([
      Buffer.from('wrong-passphrase\rLEFTOVER-AFTER-LOGIN\n'),
    ]);
    try {
      const refused = await run(['connections', 'requests'], {
        env: paths.env,
        stdin: terminal,
        stdinIsTTY: true,
      });

      expect(refused.code).toBe(3);
      expect(refused.err).toContain('AUTHENTICATION_REJECTED');
      expect(invoked).toEqual([]);
      const later = await readProtectedLine(terminal, 64, new AbortController().signal);
      expect(later.kind).toBe('ended');
      expect(refused.out).not.toContain('LEFTOVER-AFTER-LOGIN');
      expect(refused.err).not.toContain('LEFTOVER-AFTER-LOGIN');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('a curated command reports the discovery result for an operation the daemon does not serve and never invokes it', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const blocker = {
      revision: 'blocker.v1' as const,
      kind: 'blocker' as const,
      code: 'CAPABILITY_UNAVAILABLE',
      retryable: false,
      message: 'capability family actions is unavailable until M3',
    };
    const invoked: string[] = [];
    const listener = await fixtureListener({
      ...listenerOptions({
        ...humanSessionFixture().options,
        describe: (operationId) =>
          operationId === 'action.read'
            ? {
                ...publishedOperation('action.read'),
                availability: 'unavailable',
                restoringUnit: 'M3',
                blocker,
              }
            : undefined,
        invoke: async (request) => {
          invoked.push(request.operation.operationId);
          throw new Error('an unavailable operation must not be invoked');
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const hidden = await run(['actions', 'list', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(hidden.code).toBe(2);
      expect(JSON.parse(hidden.out)).toEqual({
        requestId: matching.stringMatching(/^describe-[0-9a-f]{24}$/u),
        result: { kind: 'operation-unavailable', operationId: 'action.list' },
      });

      const unavailable = await run(['actions', 'show', `act_${'7'.repeat(32)}`, '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(unavailable.code).toBe(2);
      expect(JSON.parse(unavailable.out)).toEqual({
        requestId: matching.stringMatching(/^describe-[0-9a-f]{24}$/u),
        result: {
          kind: 'operation-unavailable',
          operationId: 'action.read',
          restoringUnit: 'M3',
          blocker,
        },
      });
      expect(invoked).toEqual([]);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('signs a proposal decision over the bytes of the hex challenge the runtime issued, and declines --approve --automation before listing', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const human = humanSessionFixture();
    const actionId = `act_${'7'.repeat(32)}`;
    const challengeId = `hch_${'12'.repeat(16)}`;
    const challengeBytes = randomBytes(32);
    const proposal = {
      actionId,
      actionVersion: 1,
      planDigest: 'b'.repeat(64),
      materialDigest: 'c'.repeat(64),
      assignmentVersion: 1,
      decisionEpoch: 1,
      humanAuthorityEpoch: 1,
    };
    const decideInputs: unknown[] = [];
    const invoked: string[] = [];
    const outputs: Record<string, () => unknown> = {
      'authority.proposal-assignments.list': () => ({
        kind: 'listed',
        proposals: [proposal],
        nextCursor: null,
      }),
      'authority.proposal-decision.begin': () => ({
        kind: 'begun',
        challengeId,
        challenge: challengeBytes.toString('hex'),
        expiresAt: '2026-10-12T00:02:00.000Z',
        prompt: {},
        expected: { actionVersion: 1, planDigest: proposal.planDigest, assignmentVersion: 1 },
      }),
      'authority.proposal-decision.decline': () => ({
        kind: 'decided',
        outcome: 'rejected',
        actionId,
        version: 2,
        state: 'rejected',
      }),
    };
    const listener = await fixtureListener({
      ...listenerOptions({
        ...human.options,
        invoke: async (request) => {
          const operationId = request.operation.operationId;
          invoked.push(operationId);
          if (operationId === 'authority.proposal-decision.decline') {
            decideInputs.push(request.input);
          }
          return {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: outputs[operationId]?.(),
            trace: TraceCorrelationSchema.parse({
              revision: 'trace-correlation.v1',
              kind: 'trace-correlation',
              traceId: 'trace_fixture',
              requestId: request.requestId ?? 'req_missing',
            }),
          };
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const result = await run(['proposals', 'decide', actionId, '--reject', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(result.code).toBe(0);
      expect(decideInputs).toHaveLength(1);
      const [decided] = decideInputs as { challenge: string; signature: string }[];
      const [publicKey] = human.publicKeys;
      if (decided === undefined || publicKey === undefined) throw new Error('expected a decide');
      expect(decided.challenge).toBe(challengeBytes.toString('hex'));
      expect(
        verify(
          null,
          Buffer.from(
            decisionChallengeSigningBytes({
              challengeId,
              challenge: new Uint8Array(challengeBytes),
              operation: PROPOSAL_DECISION_DECIDE_OPERATION,
              materialVersions: proposalDecisionChallengeMaterial(proposal),
              humanId: 'human_test',
              admissionEpoch: 3,
              runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
            }),
          ),
          publicKeyObject(publicKey),
          Buffer.from(decided.signature, 'base64url'),
        ),
      ).toBe(true);
      const before = invoked.length;
      const approving = await run(['proposals', 'decide', actionId, '--approve', '--automation'], {
        env: paths.env,
        stdin: secretStdin('human-passphrase\n'),
      });
      expect(approving.code).toBe(2);
      expect(approving.err).toContain('refuses a passphrase from --secret-fd or a pipe');
      expect(invoked.slice(before).filter((id) => id.startsWith('authority.'))).toEqual([]);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('uses a different in-memory key for each concurrent login', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const publicKeys: Buffer[] = [];
    const listener = await fixtureListener({
      ...listenerOptions({
        authenticate: (credential) =>
          credential.kind === 'human-session-proof' && credential.sessionId === 'pending'
            ? principal
            : undefined,
        ceremony: async (request) => {
          const payload = request.payload as { clientPublicKey?: string };
          if (
            request.method === 'identity.authentication.begin' &&
            payload.clientPublicKey !== undefined
          ) {
            publicKeys.push(Buffer.from(payload.clientPublicKey, 'base64url'));
          }
          return {
            kind: 'ceremony-result' as const,
            method: request.method,
            payload: { kind: 'rejected' },
          };
        },
      }),
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const [first, second] = await Promise.all([
        run(['capabilities', '--login', '--automation'], {
          env: paths.env,
          stdin: secretStdin('one\n'),
        }),
        run(['capabilities', '--login', '--automation'], {
          env: paths.env,
          stdin: secretStdin('two\n'),
        }),
      ]);
      expect(first.code).toBe(3);
      expect(second.code).toBe(3);
      expect(new Set(publicKeys.map((key) => key.toString('hex'))).size).toBe(2);
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  });

  it('clears session key material after the effect scope releases it', async () => {
    let captured:
      | {
          readonly sign: (message: Uint8Array) => Uint8Array;
          readonly privateMaterialCleared: () => boolean;
        }
      | undefined;
    await Effect.runPromise(
      withProcessSessionKey((key) =>
        Effect.sync(() => {
          captured = key;
          expect(key.privateMaterialCleared()).toBe(false);
          expect(key.sign(Buffer.from('steady'))).toHaveLength(64);
        }),
      ),
    );
    expect(captured?.privateMaterialCleared()).toBe(true);
    expect(() => captured?.sign(Buffer.from('after'))).toThrow(/session key released/u);
  });

  it('clears session key material when the effect scope fails', async () => {
    let failed:
      | {
          readonly sign: (message: Uint8Array) => Uint8Array;
          readonly privateMaterialCleared: () => boolean;
        }
      | undefined;
    await Effect.runPromise(
      withProcessSessionKey((key) =>
        Effect.gen(function* () {
          failed = key;
          yield* Effect.fail('boom');
        }),
      ),
    ).catch(() => undefined);
    expect(failed?.privateMaterialCleared()).toBe(true);
    expect(() => failed?.sign(Buffer.from('after-failure'))).toThrow(/session key released/u);
  });

  it('leaves no key file when the process is killed after authentication begins', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    await mkdir(join(paths.state, 'ipc'), { recursive: true, mode: 0o700 });
    const received: Buffer[] = [];
    const connectionsClosed: Promise<void>[] = [];
    const server = createTlsServer(
      {
        cert: identity.certificatePem,
        key: identity.privateKeyPem,
        ALPNProtocols: ['stendar-client-protocol/1'],
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
      },
      (socket) => {
        connectionsClosed.push(
          new Promise<void>((resolve) => {
            socket.once('close', () => resolve());
          }),
        );
        socket.on('data', (chunk: Buffer) => {
          received.push(Buffer.from(chunk));
        });
      },
    );
    await new Promise<void>((resolve) => {
      server.listen(paths.socketPath, resolve);
    });
    const child = spawn(process.execPath, ['--import', tsxLoader, harness], {
      env: childEnv(paths, ['capabilities', '--login', '--automation']),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => {
      child.once('exit', (_code, signal) => resolve(signal));
    });
    let errorOutput = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      errorOutput += chunk.toString('utf8');
    });
    child.stdin?.write('kill-passphrase\n');
    child.stdin?.end();
    const killAfterBegin = async (): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        const watchForBegin = () => {
          if (Buffer.concat(received).toString('utf8').includes('identity.authentication.begin')) {
            resolve();
            return;
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            reject(new Error(`login exited before authentication began: ${errorOutput}`));
            return;
          }
          setTimeout(watchForBegin, 20);
        };
        watchForBegin();
      });
      child.kill('SIGKILL');
      expect(await exited).toBe('SIGKILL');
      await Promise.all(connectionsClosed);
    };
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        killAfterBegin(),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => {
            reject(new Error(`killed login did not finish within 25 s: ${errorOutput}`));
          }, 25_000);
        }),
      ]);
      const body = Buffer.concat(received).toString('utf8');
      const encoded = /"clientPublicKey":"([A-Za-z0-9_-]+)"/u.exec(body)?.[1];
      expect(encoded).toBeDefined();
      const publicKey = Buffer.from(encoded ?? '', 'base64url');
      expect(await scanNeedles(paths.root, [publicKey])).toBe(false);
    } finally {
      clearTimeout(deadline);
      server.close();
      child.kill('SIGKILL');
      await rm(paths.root, { recursive: true, force: true });
    }
  }, 30_000);

  it('locates installation trust and socket paths in the dev folders of the platform contract when run from the source tree', async () => {
    expect(
      locateInstallationEndpoint({
        platform: 'linux',
        env: { HOME: '/home/ada', XDG_CONFIG_HOME: '/cfg', XDG_STATE_HOME: '/var/state' },
      }),
    ).toEqual({
      kind: 'located',
      trustRecordPath: '/cfg/stendar-dev/installation-trust.json',
      socketPath: '/var/state/stendar-dev/ipc/runtime.sock',
    });
    expect(locateInstallationEndpoint({ platform: 'darwin', env: { HOME: '/Users/ada' } })).toEqual(
      {
        kind: 'located',
        trustRecordPath:
          '/Users/ada/Library/Application Support/Stendar Dev/installation-trust.json',
        socketPath: '/Users/ada/Library/Application Support/Stendar Dev/ipc/runtime.sock',
      },
    );
    expect(
      locateInstallationEndpoint({
        platform: 'linux',
        env: { HOME: '/home/ada', STENDAR_LOCAL_RUNTIME_CONFIG_DIR: 'relative' },
      }).kind,
    ).toBe('invalid-override');
    expect(
      locateInstallationEndpoint({
        platform: 'linux',
        env: { HOME: '/home/ada', XDG_CONFIG_HOME: 'relative-config' },
      }).kind,
    ).toBe('invalid-override');
    const unsetHome = locateInstallationEndpoint({ platform: 'linux', env: {} });
    if (unsetHome.kind === 'located') {
      expect(unsetHome.trustRecordPath.startsWith('/')).toBe(true);
      expect(unsetHome.socketPath.includes('~')).toBe(false);
    } else {
      expect(unsetHome.kind).toBe('invalid-override');
    }
  });

  it('returns a described operation as JSON', async () => {
    const described = await runAgainstFixture(['describe', 'fixture.account.read']);
    expect(described.code).toBe(0);
    expect(printedField(described.out, 'result', 'kind')).toBe('operation-described');
  });

  it('returns a query result as JSON', async () => {
    const queried = await runAgainstFixture([
      'query',
      'fixture.account.read',
      '--contract-version',
      '1',
      '--contract-digest',
      digest,
      '--arguments',
      '{"limit":1}',
    ]);
    expect(queried.code).toBe(0);
    expect(printedField(queried.out, 'result', 'kind')).toBe('normalized-result');
  });

  const fulfillOperationId = 'connections.enrollment-request.fulfill';
  const secretRefusal = 'This operation takes a secret. Use stendar connections fulfill.';
  const noLogin: readonly string[] = [];
  const principals = [
    ['a non-human credential', noLogin, `${token}\n`],
    ['a human session', ['--login', '--automation'], 'human-passphrase\n'],
  ] as const;

  const syntheticKeyInput = () => {
    const privateKeyPem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'sec1', format: 'pem' })
      .toString();
    return {
      text: JSON.stringify({ keyName: 'organizations/o/apiKeys/k', privateKeyPem }),
      bodyLines: privateKeyPem
        .split('\n')
        .filter((line) => line.length > 0 && !line.startsWith('-----')),
    };
  };

  const operationReference = (operationId: string) =>
    OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId,
      contractVersion: 1,
      inputDigest: digest,
      outputDigest: digest,
      contractDigest: digest,
    });

  const invokeArgv = ({
    operationId,
    inputText,
    extra = [],
  }: {
    readonly operationId: string;
    readonly inputText: string;
    readonly extra?: readonly string[];
  }) => [
    'invoke',
    operationId,
    ...extra,
    '--input',
    inputText,
    '--contract-version',
    '1',
    '--input-digest',
    digest,
    '--output-digest',
    digest,
    '--contract-digest',
    digest,
  ];

  const runAgainstRecordingFixture = async (input: {
    readonly argv: readonly string[];
    readonly secret: string;
    readonly human: boolean;
    readonly overrides: Partial<ClientProtocolListenerOptions>;
    readonly endSession?: () => Promise<void>;
    readonly enrolledHuman?: EnrolledHuman;
  }) => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    if (input.human) await writeEnrollmentRecord(paths.config, input.enrolledHuman);
    const human = humanSessionFixture(input.endSession);
    const described: unknown[] = [];
    const invoked: unknown[] = [];
    const queried: unknown[] = [];
    const base = listenerOptions({ ...(input.human ? human.options : {}), ...input.overrides });
    const listener = await fixtureListener({
      ...base,
      describe: (...args) => {
        described.push(args);
        return base.describe(...args);
      },
      invoke: async (request, ...rest) => {
        invoked.push(request);
        return base.invoke(request, ...rest);
      },
      query: async (request, ...rest) => {
        queried.push(request);
        return base.query(request, ...rest);
      },
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    try {
      const stdin = secretStdin(input.secret);
      const result = await run(input.argv, { env: paths.env, stdin });
      return { ...result, described, invoked, queried, stdinRead: stdin.readableDidRead };
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  };

  const invocationEnvelope = (text: string) => {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('requestId' in parsed) ||
      typeof parsed.requestId !== 'string' ||
      !('idempotencyKey' in parsed) ||
      typeof parsed.idempotencyKey !== 'string' ||
      !('result' in parsed) ||
      Object.keys(parsed).length !== 3
    ) {
      throw new Error('the invocation envelope is not requestId, idempotencyKey, and result');
    }
    return {
      requestId: parsed.requestId,
      idempotencyKey: parsed.idempotencyKey,
      result: InvocationRejectedSchema.parse(parsed.result),
    };
  };

  const runGenericCommandWithFailingCleanup = (overrides: Partial<ClientProtocolListenerOptions>) =>
    runAgainstRecordingFixture({
      argv: invokeArgv({
        operationId: 'fixture.account.read',
        inputText: '{}',
        extra: ['--login', '--automation'],
      }),
      secret: 'human-passphrase\n',
      human: true,
      endSession: async () => {
        throw new Error('cleanup-secret');
      },
      overrides,
    });

  it('keeps a successful generic command at exit code 0 with its result, one invocation, and one redacted warning when session cleanup fails', async () => {
    const result = await runGenericCommandWithFailingCleanup({});
    expect(result.code).toBe(integrationExitCodes.success);
    expect(result.invoked).toHaveLength(1);
    expect(result.err.match(/Warning: human session cleanup/gu)).toHaveLength(1);
    expect(result.err).not.toContain('cleanup-secret');
    expect(JSON.parse(result.out)).toMatchObject({
      result: { kind: 'normalized-result', output: { accepted: true } },
    });
  });

  it('keeps a failing generic invoke of an operation that names no read state effect at outcome-unknown exit 6 with one invocation and one redacted warning when session cleanup also fails', async () => {
    const result = await runGenericCommandWithFailingCleanup({
      invoke: async () => {
        throw new Error('fixture command failure');
      },
    });
    expect(result.code).toBe(integrationExitCodes.outcomeUnknown);
    expect(result.err).toContain('may still complete');
    expect(result.invoked).toHaveLength(1);
    expect(result.err.match(/Warning: human session cleanup/gu)).toHaveLength(1);
    expect(result.err).not.toContain('cleanup-secret');
    expect(result.err).toContain('MALFORMED_RESPONSE');
  });

  it.each([
    ['names operation-recover when the daemon offers recovery', ['describe', 'invoke', 'recover']],
    ['names no operation-recover when the daemon offers none', ['describe', 'invoke']],
  ] as const)(
    'a generic invoke whose answer is lost %s, and exits 6 after one invocation',
    async (_name, facilities) => {
      const offered = facilities.some((facility) => facility === 'recover');
      const result = await runAgainstRecordingFixture({
        argv: invokeArgv({
          operationId: 'action.cancel',
          inputText: '{}',
          extra: ['--idempotency-key', 'idem_cancel'],
        }),
        secret: `${token}\n`,
        human: false,
        overrides: {
          facilities,
          describe: (operationId) => publishedOperation(operationId),
          invoke: async () => {
            throw new Error('fixture command failure');
          },
        },
      });

      expect(result.code, result.err).toBe(6);
      expect(result.invoked).toHaveLength(1);
      expect(result.err.includes('stendar operation-recover action.cancel idem_cancel')).toBe(
        offered,
      );
    },
  );

  const stopOperation = 'authority.emergency.stop';
  const stopList =
    'Check with stendar query authority.emergency.list --contract-version <version> --contract-digest <contract-digest>, with the values that stendar describe authority.emergency.list prints, or log in with stendar emergency list.';
  const mayBeInForce = `Stendar does not know whether it recorded this stop, so it may be in force. ${stopList} If that fails too, run stendar daemon stop, then stendar daemon start, and check again. If the scopeKey of the stop is not listed, send the stop again with the same idempotency key. Approved work can start before that.\n`;
  const recordedStop = {
    kind: 'stopped',
    restrictionId: `emr_${'7'.repeat(32)}`,
    scopeKey: 'global',
    cancelledActionIds: [],
    coversUnlistedActions: false,
    replayed: false,
  };

  const invokeStop = (answer: () => Promise<unknown>) =>
    runAgainstRecordingFixture({
      argv: invokeArgv({
        operationId: stopOperation,
        inputText: '{}',
        extra: ['--idempotency-key', 'idem_stop'],
      }),
      secret: `${token}\n`,
      human: false,
      overrides: { invoke: answer as ClientProtocolListenerOptions['invoke'] },
    });

  it.each([
    ['a recorded stop', normalizedResult(recordedStop), 0, 'Accepted normalized-result.\n'],
    [
      'a stop that could not be recorded',
      normalizedResult({ kind: 'nothing_recorded', scopeKey: 'global' }),
      2,
      `Stendar could not record this stop, so this call stopped nothing. A stop that was already in force still holds, and an earlier call with the same idempotency key can have recorded one. ${stopList} Try again with the same idempotency key. If it keeps failing, run stendar daemon stop to keep everything from starting, and cancel open orders at the exchange.\n`,
    ],
    [
      'a stop that is not allowed',
      normalizedResult({ kind: 'forbidden' }),
      2,
      'Refused forbidden. This call stopped nothing.\n',
    ],
    [
      'a stop that was resumed since',
      normalizedResult({ kind: 'needs_new_stop', scopeKey: 'global' }),
      2,
      'Refused needs_new_stop. This call stopped nothing. Send the stop with a new idempotency key.\n',
    ],
    [
      'a rejected call',
      invocationRejected('INPUT_INVALID'),
      2,
      'Rejected INPUT_INVALID. This call stopped nothing.\n',
    ],
    [
      'an answer that was refused on its way out',
      invocationRejected('OUTPUT_INVALID'),
      6,
      `Rejected OUTPUT_INVALID.\n${mayBeInForce}`,
    ],
    [
      'a failure after the stop may have been recorded',
      disclosureFailure,
      6,
      `Disclosure failed. Run: stendar diagnostics show diagnostic-1\n${mayBeInForce}`,
    ],
    ['an answer that does not fit a stop', normalizedResult({ kind: 'stopped' }), 6, mayBeInForce],
  ])('invoke of a stop answered with %s', async (_case, answer, code, said) => {
    const result = await invokeStop(async () => answer);

    expect(result.err).toBe(said);
    expect(result.code).toBe(code);
    expect(result.invoked).toHaveLength(1);
    expect(printedField(result.out, 'result')).toEqual(answer);
  });

  it('invoke of a stop whose answer is lost says that it may be in force and how to check, and exits 6', async () => {
    const result = await invokeStop(async () => {
      throw new Error('fixture command failure');
    });

    expect(result.err).toBe(
      `The daemon answered MALFORMED_RESPONSE after it may have started authority.emergency.stop, so the change may still complete. ${mayBeInForce}`,
    );
    expect(result.code).toBe(6);
  });

  interface StopAnswering {
    readonly invoke?: () => Promise<unknown>;
    readonly describe?: () => undefined;
  }

  const stopRoutes = {
    'stendar invoke': (answer: StopAnswering) =>
      runAgainstRecordingFixture({
        argv: invokeArgv({
          operationId: stopOperation,
          inputText: '{}',
          extra: ['--idempotency-key', 'idem_stop'],
        }),
        secret: `${token}\n`,
        human: false,
        overrides: answer as Partial<ClientProtocolListenerOptions>,
      }),
    'stendar emergency stop': (answer: StopAnswering) =>
      runAgainstRecordingFixture({
        argv: ['emergency', 'stop', '--scope', 'global', '--automation'],
        secret: 'human-passphrase\n',
        human: true,
        overrides: answer as Partial<ClientProtocolListenerOptions>,
      }),
  };

  const unavailableStop = { kind: 'operation-unavailable', operationId: stopOperation } as const;

  describe.each(Object.entries(stopRoutes))('%s', (_route, stopThrough) => {
    it.each([
      ['a rejection', invocationRejected('INPUT_INVALID')],
      ['an unavailable operation', unavailableStop],
      ['a failure after the stop may have been recorded', disclosureFailure],
      ['a stop without the facts of a stop', { kind: 'stopped' }],
    ])(
      'says that the stop may be in force when the operation ran and its output looks like %s, and exits 6',
      async (_case, output) => {
        const result = await stopThrough({ invoke: async () => normalizedResult(output) });

        expect(result.invoked).toHaveLength(1);
        expect(result.err).toContain('so it may be in force');
        expect(result.code).toBe(6);
      },
    );

    it.each(['INPUT_INVALID', 'DURABLE_IDENTITY_REQUIRED', 'OPERATION_CONTRACT_MISMATCH'])(
      'says that the stop stopped nothing when the daemon rejects it with %s before it runs, and exits 2',
      async (code) => {
        const result = await stopThrough({ invoke: async () => invocationRejected(code) });

        expect(result.invoked).toHaveLength(1);
        expect(result.err).toContain(code);
        expect(result.err).toContain('stopped nothing');
        expect(result.err).not.toContain('may be in force');
        expect(result.code).toBe(2);
      },
    );

    it.each(['OUTPUT_TOO_LARGE', 'A_CODE_OF_A_NEWER_DAEMON'])(
      'says that the stop may be in force when the daemon rejects it with %s, and exits 6',
      async (code) => {
        const result = await stopThrough({ invoke: async () => invocationRejected(code) });

        expect(result.err).toContain('so it may be in force');
        expect(result.code).toBe(6);
      },
    );

    it('sends nothing, says that the stop stopped nothing and exits 2 when the daemon does not offer the stop', async () => {
      const result = await stopThrough({ describe: () => undefined });

      expect(result.invoked).toHaveLength(0);
      expect(result.err).toContain('stopped nothing');
      expect(result.err).not.toContain('may be in force');
      expect(result.code).toBe(2);
    });
  });

  it('keeps a generic invoke of a change that the listener refuses as too large before any handler runs at protocol-error exit 3, never outcome-unknown', async () => {
    const result = await runAgainstRecordingFixture({
      argv: invokeArgv({
        operationId: 'fixture.account.change',
        inputText: JSON.stringify({ note: 'x'.repeat(6000) }),
        extra: ['--login', '--automation'],
      }),
      secret: 'human-passphrase\n',
      human: true,
      overrides: { requestBytes: 4096 },
    });

    expect(result.code, result.err).toBe(integrationExitCodes.protocolError);
    expect(result.invoked).toHaveLength(0);
    expect(result.out).not.toContain('outcome-unknown');
    expect(result.err).not.toContain('may still complete');
  });

  const lostAfterSending = (cause: unknown) =>
    Effect.runPromise(
      exitingOnTermination(
        Effect.sync(() => {
          const sent = beginChange({ operationId: 'fixture.account.change' }, () => undefined);
          try {
            return sent.lostAfter(cause);
          } finally {
            sent.answered();
          }
        }),
      ),
    );

  it.each([
    { status: 429, code: 'RATE_LIMITED' },
    { status: 413, code: 'REQUEST_BODY_TOO_LARGE' },
  ] as const)(
    'classifies a $status $code sent before any handler ran as refused before the change, never as an unknown outcome',
    async ({ status, code }) => {
      const refusal = new ClientProtocolError({ status, code, message: 'refused before handling' });

      expect(await lostAfterSending(refusal)).toBe(undefined);
      expect(classifyClientProtocolFailure(refusal)).toBe('refused');
    },
  );

  it.each([
    { status: 500, code: 'MALFORMED_RESPONSE' },
    { status: 503, code: 'REQUEST_TIMEOUT' },
  ] as const)(
    'never classifies a $status $code as refused before the change, even before a connection wraps it',
    async ({ status, code }) => {
      const answer = new ClientProtocolError({
        status,
        code,
        message: 'answered after handling',
        origin: 'daemon',
      });

      expect(classifyClientProtocolFailure(answer)).toBe('uncertain');
      expect(await lostAfterSending(answer)).toBeInstanceOf(InvocationOutcomeUnknown);
    },
  );

  const loginRefusalCommands = [
    ['capabilities', ['capabilities', '--login', '--automation']],
    ['describe', ['describe', 'fixture.account.read', '--login', '--automation']],
    [
      'invoke',
      invokeArgv({
        operationId: 'fixture.account.read',
        inputText: '{}',
        extra: ['--login', '--automation'],
      }),
    ],
    [
      'query',
      [
        'query',
        'fixture.account.read',
        '--login',
        '--automation',
        '--contract-version',
        '1',
        '--contract-digest',
        digest,
        '--arguments',
        '{"limit":1}',
      ],
    ],
    [
      'operation-recover',
      ['operation-recover', 'fixture.account.read', 'idem_recover', '--login', '--automation'],
    ],
    ['wait', ['wait', 'account:acct_1', '--after', '4', '--for', '2s', '--login', '--automation']],
  ] as const;

  const controlRejectedHumanIds = [
    ['a control character', 'human\u0007x'],
    ['129 characters', `human_${'x'.repeat(123)}`],
  ] as const;

  it.each([
    ...loginRefusalCommands.map(
      ([command, argv]) => [command, 'holds no human ID', argv, 'without-human-id'] as const,
    ),
    ...loginRefusalCommands.flatMap(([command, argv]) =>
      controlRejectedHumanIds.map(
        ([shape, humanId]) =>
          [command, `holds a human ID with ${shape}`, argv, { humanId }] as const,
      ),
    ),
  ])(
    '%s --login refuses with exit 2 and enrolled human unavailable, before authentication begins or any passphrase read, when the enrollment record %s',
    async (_command, _record, argv, enrolledHuman) => {
      const ceremonies: string[] = [];
      const result = await runAgainstRecordingFixture({
        argv,
        secret: 'human-passphrase\n',
        human: true,
        enrolledHuman,
        overrides: {
          ceremony: async (request) => {
            ceremonies.push(request.method);
            throw new Error(`unexpected ceremony ${request.method}`);
          },
        },
      });
      expect(result.code, `${result.out}${result.err}`).toBe(integrationExitCodes.rejection);
      expect(result.err).toContain('enrolled human unavailable');
      expect(ceremonies).toEqual([]);
      expect(result.stdinRead).toBe(false);
      expect(result.described).toEqual([]);
      expect(result.invoked).toEqual([]);
      expect(result.queried).toEqual([]);
    },
  );

  const runLoginAgainstAuthenticationBegin = (payload: unknown) =>
    runAgainstRecordingFixture({
      argv: invokeArgv({
        operationId: 'fixture.account.read',
        inputText: '{}',
        extra: ['--login', '--automation'],
      }),
      secret: 'human-passphrase\n',
      human: true,
      overrides: {
        ceremony: async (request) => {
          if (request.method !== 'identity.authentication.begin') {
            throw new Error(`unexpected ceremony ${request.method}`);
          }
          return { kind: 'ceremony-result' as const, method: request.method, payload };
        },
      },
    });

  it('reports a daemon still confirming its clock after a restart as a typed CLOCK_UNCERTAIN refusal with the retry time, not MALFORMED_RESPONSE', async () => {
    const result = await runLoginAgainstAuthenticationBegin({
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 54_143 },
    });
    expect(result.code).toBe(integrationExitCodes.rejection);
    expect(result.invoked).toHaveLength(0);
    expect(JSON.parse(result.out)).toMatchObject({
      result: {
        kind: 'command-failed',
        code: 'CLOCK_UNCERTAIN',
        message:
          'CLOCK_UNCERTAIN\nThe daemon is still confirming its clock after it started, so it cannot authenticate yet. Retry in 55 seconds.',
      },
    });
    expect(result.err).not.toContain('MALFORMED_RESPONSE');
    expect(result.err).not.toContain('human-passphrase');
  });

  it('reports a system clock behind the last trusted time as a typed CLOCK_UNCERTAIN refusal that names the clock', async () => {
    const result = await runLoginAgainstAuthenticationBegin({
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 1 },
    });
    expect(result.code).toBe(integrationExitCodes.rejection);
    expect(JSON.parse(result.out)).toMatchObject({
      result: {
        kind: 'command-failed',
        code: 'CLOCK_UNCERTAIN',
        message:
          'CLOCK_UNCERTAIN\nThe system clock reads earlier than the last time the daemon trusted it, so it cannot authenticate. Check the system clock. Retry in 1 second.',
      },
    });
  });

  it('still reports MALFORMED_RESPONSE when a clock-uncertain refusal carries no usable retry time', async () => {
    for (const clock of [
      undefined,
      { state: 'stabilizing', retryAfterMilliseconds: -1 },
      { state: 'stabilizing', retryAfterMilliseconds: 1.5 },
      { state: 'drifting', retryAfterMilliseconds: 10 },
    ]) {
      const result = await runLoginAgainstAuthenticationBegin({
        kind: 'rejected',
        reason: 'clock-uncertain',
        ...(clock === undefined ? {} : { clock }),
      });
      expect(result.code).toBe(integrationExitCodes.protocolError);
      expect(result.err).toContain('MALFORMED_RESPONSE');
    }
  });

  const expectNoKeyLines = (
    channels: { readonly out: string; readonly err: string },
    lines: readonly string[],
  ) => {
    for (const line of lines) {
      expect(channels.out).not.toContain(line);
      expect(channels.err).not.toContain(line);
    }
  };

  it.each(principals)(
    'invoke with %s refuses an operation whose discovery entry marks an input property writeOnly, exits 2 pointing to connections fulfill, and sends no invocation',
    async (_principal, login, secret) => {
      const key = syntheticKeyInput();
      const refused = await runAgainstRecordingFixture({
        argv: invokeArgv({ operationId: fulfillOperationId, inputText: key.text, extra: login }),
        secret,
        human: login.length > 0,
        overrides: { describe: () => publishedOperation(fulfillOperationId) },
      });

      expect(refused.code).toBe(2);
      expect(refused.invoked).toEqual([]);
      expect(printedField(refused.out, 'result')).toMatchObject({
        kind: 'command-failed',
        code: 'REJECTED',
        message: secretRefusal,
      });
      expect(refused.err).toBe(`${secretRefusal}\n`);
      expectNoKeyLines(refused, key.bodyLines);
    },
  );

  it.each(principals)(
    'query with %s refuses a kind whose discovery entry marks an argument property writeOnly, exits 2 pointing to connections fulfill, and sends no query',
    async (_principal, login, secret) => {
      const key = syntheticKeyInput();
      const refused = await runAgainstRecordingFixture({
        argv: [
          'query',
          fulfillOperationId,
          ...login,
          '--contract-version',
          '1',
          '--contract-digest',
          digest,
          '--arguments',
          key.text,
        ],
        secret,
        human: login.length > 0,
        overrides: { describe: () => publishedOperation(fulfillOperationId) },
      });

      expect(refused.code).toBe(2);
      expect(refused.queried).toEqual([]);
      expect(printedField(refused.out, 'result')).toMatchObject({
        kind: 'command-failed',
        code: 'REJECTED',
        message: secretRefusal,
      });
      expect(refused.err).toBe(`${secretRefusal}\n`);
      expectNoKeyLines(refused, key.bodyLines);
    },
  );

  it('invoke with a non-human credential answers a hidden operation and a nonexistent one with the same OPERATION_UNKNOWN rejection, sends no invocation, and gives discovery none of the input', async () => {
    const outcomes = [];
    for (const operationId of [fulfillOperationId, 'fixture.never.registered']) {
      const key = syntheticKeyInput();
      const outcome = await runAgainstRecordingFixture({
        argv: invokeArgv({
          operationId,
          inputText: key.text,
          extra: ['--request-id', 'req_unknown', '--idempotency-key', 'idem_unknown'],
        }),
        secret: `${token}\n`,
        human: false,
        overrides: { describe: () => undefined },
      });

      expect(outcome.code).toBe(2);
      expect(outcome.invoked).toEqual([]);
      expect(outcome.described).toHaveLength(1);
      for (const line of key.bodyLines) {
        expect(JSON.stringify(outcome.described)).not.toContain(line);
      }
      expect(outcome.err).toBe('Rejected OPERATION_UNKNOWN.\n');
      expectNoKeyLines(outcome, key.bodyLines);
      const envelope = invocationEnvelope(outcome.out);
      expect(envelope.requestId).toBe('req_unknown');
      expect(envelope.idempotencyKey).toBe('idem_unknown');
      outcomes.push(envelope.result);
    }

    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[0]).toEqual({
      revision: 'invocation-rejected.v1',
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
      retryable: false,
      fieldIssues: [
        {
          revision: 'field-issue.v1',
          kind: 'field-issue',
          path: ['operation'],
          code: 'OPERATION_UNKNOWN',
          message: 'operation is not available',
        },
      ],
      nextActions: [],
      trace: {
        revision: 'trace-correlation.v1',
        kind: 'trace-correlation',
        traceId: matching.stringMatching(/^trace_[0-9a-f]{64}$/u),
        requestId: 'req_unknown',
      },
    });
  });

  it('invoke with a human session still sends the invocation when discovery reports the operation unavailable', async () => {
    const sent = await runAgainstRecordingFixture({
      argv: invokeArgv({
        operationId: 'fixture.account.read',
        inputText: '{}',
        extra: ['--login', '--automation'],
      }),
      secret: 'human-passphrase\n',
      human: true,
      overrides: { describe: () => undefined },
    });

    expect(sent.code).toBe(0);
    expect(sent.invoked).toHaveLength(1);
    expect(printedField(sent.out, 'result', 'kind')).toBe('normalized-result');
  });

  it('invoke with a non-human credential still sends the invocation when discovery describes the operation with unavailable availability', async () => {
    const sent = await runAgainstRecordingFixture({
      argv: invokeArgv({ operationId: 'fixture.account.read', inputText: '{}' }),
      secret: `${token}\n`,
      human: false,
      overrides: {
        describe: () => ({
          contract: operationReference('fixture.account.read'),
          artifact: { name: 'fixture' },
          availability: 'unavailable',
        }),
      },
    });

    expect(sent.code).toBe(0);
    expect(sent.invoked).toHaveLength(1);
    expect(printedField(sent.out, 'result', 'kind')).toBe('normalized-result');
  });

  it.each([
    [
      'invoke',
      [
        'invoke',
        'fixture.account.read',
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
        '--request-id',
        'req_disclosure',
      ],
    ],
    [
      'query',
      [
        'query',
        'fixture.account.read',
        '--contract-version',
        '1',
        '--contract-digest',
        digest,
        '--request-id',
        'req_disclosure',
      ],
    ],
  ])(
    'exits with the rejection code and points to the diagnostics lookup when %s returns DISCLOSURE_FAILED',
    async (_facility, argv) => {
      const failure = (requestId: string | undefined) => ({
        revision: 'disclosure-failure.v1' as const,
        kind: 'disclosure-failure' as const,
        code: 'DISCLOSURE_FAILED' as const,
        diagnosticReference: DiagnosticReferenceSchema.parse(`diagnostic_${'0f'.repeat(16)}`),
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace_fixture',
          requestId: requestId ?? 'req_missing',
        }),
      });
      const failed = await runAgainstFixture(argv, {
        invoke: async (request) => failure(request.requestId),
        query: async (request) => failure(request.requestId),
      });

      expect(failed.code).toBe(2);
      expect(printedField(failed.out, 'result')).toEqual(failure('req_disclosure'));
      expect(failed.err).toContain(
        `Disclosure failed. Run: stendar diagnostics show diagnostic_${'0f'.repeat(16)}`,
      );
      expect(failed.err).not.toContain('Accepted');
    },
  );

  it('returns the idempotency key when recovering an invocation', async () => {
    const recovered = await runAgainstFixture([
      'operation-recover',
      'fixture.account.read',
      'idem_recover',
    ]);
    expect(recovered.code).toBe(0);
    expect(printedField(recovered.out, 'idempotencyKey')).toBe('idem_recover');
  });

  it('waits for the requested duration and returns the unchanged record', async () => {
    let waited = 0;
    const waiting = await runAgainstFixture(
      ['wait', 'account:acct_1', '--after', '4', '--for', '2s'],
      {
        wait: async (request) => {
          waited = request.durationMs;
          return {
            kind: 'record-unchanged',
            record: request.record,
            version: request.lastObservedVersion,
            continuationAfterMs: request.durationMs,
          };
        },
      },
    );
    expect(waiting.code).toBe(0);
    expect(waited).toBe(2000);
    expect(printedField(waiting.out, 'result', 'kind')).toBe('record-unchanged');
  });

  it('prints retired local command help without the client-protocol secret refusal when a secret variable is set', async () => {
    const captured = streams();
    const program = createCli({
      integrationCommand: {
        runtime: {
          stdout: captured.stdout,
          stderr: captured.stderr,
          env: { STENDAR_SECRET: 'legacy-should-continue' },
        },
      },
    });
    const local = program.commands.find((command) => command.name() === 'local');
    for (const command of [program, local]) {
      command?.exitOverride();
      command?.configureOutput({
        writeOut: (text) => {
          captured.stdout.write(text);
        },
        writeErr: (text) => {
          captured.stderr.write(text);
        },
      });
    }
    await program.parseAsync(['local', '--help'], { from: 'user' }).catch((error: unknown) => {
      if (!(error instanceof CommanderError) || error.exitCode !== 0) throw error;
    });
    const text = `${captured.text().out}${captured.text().err}`;
    expect(text).toContain('Retired local runtime commands');
    expect(text).not.toContain(forbiddenSecretText);
  });
});

const faultingProxy = async (socketPath: string, upstreamPath: string) => {
  const sockets = new Set<Socket>();
  let latest: { readonly client: Socket; readonly upstream: Socket } | undefined;
  let resetNextConnection = false;
  const server = createNetServer((client) => {
    sockets.add(client);
    client.on('error', () => undefined);
    if (resetNextConnection) {
      resetNextConnection = false;
      client.destroy();
      return;
    }
    const upstream = connectNet(upstreamPath);
    sockets.add(upstream);
    upstream.on('error', () => undefined);
    client.pipe(upstream);
    upstream.pipe(client);
    latest = { client, upstream };
  });
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  return {
    resetNextConnection: () => {
      resetNextConnection = true;
    },
    breakLatest: (how: 'broken-record' | 'clean-close') => {
      assert(latest !== undefined, 'no connection reached the daemon through the proxy');
      latest.upstream.unpipe(latest.client);
      if (how === 'broken-record')
        latest.client.end(Buffer.from('these bytes are not a TLS record'));
      else latest.client.end();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
};

type FaultingProxy = Awaited<ReturnType<typeof faultingProxy>>;

const runAgainstFixture = async (
  argv: readonly string[],
  overrides: Partial<ClientProtocolListenerOptions> = {},
) => {
  const identity = await tlsIdentity();
  const paths = await layout();
  await writeTrust(paths.config, identity);
  const listener = await fixtureListener({
    ...listenerOptions(overrides),
    socketPath: paths.socketPath,
    secureContext: identity.secureContext,
  });
  try {
    return await run(argv, { env: paths.env, stdin: secretStdin(`${token}\n`) });
  } finally {
    await listener.close();
    await rm(paths.root, { recursive: true, force: true });
  }
};

const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));

const runBuiltCli = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [builtCli, ...argv], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 20_000);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });

describe('a secret descriptor number the caller did not open', () => {
  it('is refused on status and capabilities --login with a typed exit-2 refusal, never read as the passphrase', async () => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeFile(
      join(paths.config, 'enrollment-receipt.json'),
      JSON.stringify({
        version: 'enrollment-client.v1',
        attemptId: 'attempt_fixture',
        humanId: 'human_test',
      }),
    );
    const human = humanSessionFixture();
    const methods: string[] = [];
    const base = listenerOptions(human.options);
    const listener = await fixtureListener({
      ...base,
      ceremonyMethods: [...base.ceremonyMethods, 'identity.enrollment.begin'],
      ceremony: async (request, ...rest) => {
        methods.push(request.method);
        return request.method === 'identity.enrollment.begin'
          ? {
              kind: 'ceremony-result' as const,
              method: request.method,
              payload: { kind: 'initialized' },
            }
          : base.ceremony(request, ...rest);
      },
      socketPath: paths.socketPath,
      secureContext: identity.secureContext,
    });
    const env = {
      PATH: process.env.PATH,
      HOME: paths.env.HOME,
      TMPDIR: paths.env.TMPDIR,
      NODE_COMPILE_CACHE: join(paths.root, 'cli-compile-cache'),
      XDG_CONFIG_HOME: paths.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: paths.env.XDG_STATE_HOME,
      XDG_CACHE_HOME: paths.env.XDG_CACHE_HOME,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: paths.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: paths.env.STENDAR_LOCAL_RUNTIME_STATE_DIR,
    };
    const descriptors = Array.from({ length: 28 }, (_, index) => index + 3);
    try {
      for (const command of [['status'], ['capabilities', '--login']]) {
        const outcomes = await mapWithAtMost(descriptors, builtCliProcessesAtOnce, async (fd) => ({
          fd,
          result: await runBuiltCli([...command, '--secret-fd', String(fd), '--automation'], env),
        }));
        for (const { fd, result } of outcomes) {
          const outcome = `${command.join(' ')} --secret-fd ${String(fd)}: ${result.stdout}${result.stderr}`;
          expect(result.signal, outcome).toBeNull();
          expect(result.code, outcome).toBe(2);
          expect(result.stderr, outcome).toContain('The secret descriptor could not be read.');
        }
      }
      expect(methods).toContain('identity.authentication.begin');
      expect(methods).not.toContain('identity.authentication.complete');
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('curated invocations whose answer fails after the handler may have run', () => {
  const fixtureOperation = 'fixture.account.operation';
  const describedWith = (artifact: Readonly<Record<string, unknown>>) => () => ({
    contract: OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: fixtureOperation,
      contractVersion: 1,
      inputDigest: digest,
      outputDigest: digest,
      contractDigest: digest,
    }),
    artifact,
  });
  const postHandlerFailures = [
    {
      failure: 'a handler throw',
      status: 500,
      code: 'MALFORMED_RESPONSE',
      listener: {
        invoke: async () => {
          throw new Error('fixture handler failed after it ran');
        },
      },
    },
    {
      failure: 'a passed handler deadline',
      status: 503,
      code: 'REQUEST_TIMEOUT',
      listener: {
        requestTimeoutMs: 200,
        maximumWaitMs: 100,
        handlerDeadlineMs: 400,
        invoke: async () => {
          await new Promise((resolve) => {
            setTimeout(resolve, 1200);
          });
          throw new Error('fixture handler finished after its deadline');
        },
      },
    },
  ] as const;
  const fixtureIdentity = {
    idempotencyKey: 'fixture-idempotency-key',
    callerRequestId: 'cli-fixture-request',
  };
  const invokeFixture = (connection: CuratedConnection) =>
    exitingOnTermination(
      Effect.tryPromise({
        try: () => connection.invoke(fixtureOperation, {}, fixtureIdentity),
        catch: (cause) => cause,
      }),
    );
  const recoverable = lifecycle({
    kind: 'idempotency-binding',
    binding: 'principal-operation-key',
    mismatch: 'reject',
  });

  it.each(
    postHandlerFailures.flatMap((row) => [
      {
        ...row,
        operation: 'a mutation operation with idempotency-binding recovery',
        artifact: { name: 'fixture', stateEffect: { kind: 'mutation' }, lifecycle: recoverable },
        recoverable: true,
      },
      {
        ...row,
        listener: { ...row.listener, facilities: ['describe', 'invoke', 'ceremony'] as const },
        operation:
          'a mutation operation with idempotency-binding recovery that the daemon does not offer',
        artifact: { name: 'fixture', stateEffect: { kind: 'mutation' }, lifecycle: recoverable },
        recoverable: false,
      },
      {
        ...row,
        operation: 'a mutation operation with no recovery',
        artifact: {
          name: 'fixture',
          stateEffect: { kind: 'mutation' },
          lifecycle: lifecycle({ kind: 'not-applicable' }),
        },
        recoverable: false,
      },
      {
        ...row,
        operation: 'an operation with no state effect or lifecycle',
        artifact: { name: 'fixture' },
        recoverable: false,
      },
    ]),
  )(
    'reports $failure on $operation as an outcome-unknown invocation naming the operation and whether operation-recover can check it',
    async ({ status, code, listener, artifact, recoverable: canRecover }) => {
      const observed = await exerciseOwnedHumanCommand({
        listener: { ...listener, describe: describedWith(artifact) },
        use: invokeFixture,
      });

      assert(Exit.isFailure(observed.exit));
      const failure = Cause.squash(observed.exit.cause);
      expect(failure).toBeInstanceOf(InvocationOutcomeUnknown);
      expect(failure).toMatchObject({
        cause: matching.objectContaining({ status, code }),
        code,
        operationId: fixtureOperation,
        idempotencyKey: fixtureIdentity.idempotencyKey,
        recoverable: canRecover,
      });
    },
  );

  it('keeps a 413 REQUEST_BODY_TOO_LARGE that the listener sends before the handler runs on a mutation operation as the protocol error it was', async () => {
    let handlerRuns = 0;
    const observed = await exerciseOwnedHumanCommand({
      listener: {
        describe: describedWith({
          name: 'fixture',
          stateEffect: { kind: 'mutation' },
          lifecycle: recoverable,
        }),
        invoke: async () => {
          handlerRuns += 1;
          throw new Error('fixture handler must not run for a refused request');
        },
      },
      use: (connection) =>
        exitingOnTermination(
          Effect.tryPromise({
            try: () =>
              connection.invoke(fixtureOperation, { padding: 'x'.repeat(16_384) }, fixtureIdentity),
            catch: (cause) => cause,
          }),
        ),
    });

    assert(Exit.isFailure(observed.exit));
    const failure = Cause.squash(observed.exit.cause);
    expect(handlerRuns).toBe(0);
    expect(failure).toBeInstanceOf(ClientProtocolError);
    expect(failure).not.toBeInstanceOf(InvocationOutcomeUnknown);
    expect(failure).toMatchObject({ status: 413, code: 'REQUEST_BODY_TOO_LARGE' });
  });

  it.each(postHandlerFailures)(
    'keeps $failure on a read operation as the protocol error it was',
    async ({ status, code, listener }) => {
      const observed = await exerciseOwnedHumanCommand({
        listener: {
          ...listener,
          describe: describedWith({ name: 'fixture', stateEffect: { kind: 'read' } }),
        },
        use: invokeFixture,
      });

      assert(Exit.isFailure(observed.exit));
      const failure = Cause.squash(observed.exit.cause);
      expect(failure).toBeInstanceOf(ClientProtocolError);
      expect(failure).not.toBeInstanceOf(InvocationOutcomeUnknown);
      expect(failure).toMatchObject({ status, code });
    },
  );
});

describe('a create-and-accept command whose accept answer is lost while the accept still runs', () => {
  const standingDocument = {
    subject: { principalKind: 'agent', principalId: 'agent-7' },
    workspaceId: 'ws-main',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['acct-1'] },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount: '250' },
    rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
    rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
    expiry: { kind: 'at', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  };
  const commands = [
    {
      command: 'emergency authority',
      argv: async () => ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
      also: undefined,
    },
    {
      command: 'standing-authorizations request',
      argv: async (root: string) => {
        const file = join(root, 'grant.json');
        await writeFile(file, JSON.stringify(standingDocument));
        return ['standing-authorizations', 'request', '--file', file];
      },
      also: undefined,
    },
    {
      command: 'credential issue',
      argv: async (root: string, opened: number[]) => {
        const descriptor = openSync(join(root, 'issued-secret'), 'w', 0o600);
        opened.push(descriptor);
        return [
          'credential',
          'issue',
          '--kind',
          'agent',
          '--name',
          'worker',
          '--scope',
          'account:read',
          '--output-fd',
          String(descriptor),
        ];
      },
      also: credentialReceiptCheck,
    },
  ] as const;

  it.each(commands)(
    '$command names the request it created and how to decide it, never a rerun, and the request reads pending and then accepted, so the late accept makes one change, which the receipt names only for a credential request',
    async ({ argv, also }) => {
      const identity = await tlsIdentity();
      const paths = await layout();
      await writeTrust(paths.config, identity);
      await writeEnrollmentRecord(paths.config);
      const human = humanSessionFixture();
      const opened: number[] = [];
      const requests: string[] = [];
      const proposals = new Map<string, unknown>();
      const committed: string[] = [];
      let releaseAccept: () => void = () => undefined;
      const acceptReleased = new Promise<void>((resolve) => {
        releaseAccept = resolve;
      });
      let lateAccept: Promise<void> | undefined;
      const normalized = (requestId: string | undefined, output: unknown) => ({
        revision: 'normalized-invocation-result.v1' as const,
        kind: 'normalized-result' as const,
        output,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace_fixture',
          requestId: requestId ?? 'req_missing',
        }),
      });
      const requestRecord = (id: string) => ({
        id,
        state: committed.includes(id) ? 'accepted' : 'pending',
        recordVersion: committed.includes(id) ? 2 : 1,
        revisionDigest: digest,
        decisionEpoch: 1,
        requester: requestedByAgent,
        proposal: proposals.get(id),
        assignment: { version: 1, assignedHumanId: 'human_test', humanAuthorityEpoch: 1 },
      });
      const listener = await fixtureListener({
        ...listenerOptions({
          ...human.options,
          requestTimeoutMs: 200,
          maximumWaitMs: 100,
          handlerDeadlineMs: 400,
          invoke: async (request) => {
            const operationId = request.operation.operationId;
            const input = request.input as { readonly requestId?: unknown };
            switch (operationId) {
              case CONTROL_CHANGE_SAME_TERMS_OPERATION:
                return normalized(request.requestId, { kind: 'previewed', sameTerms: null });
              case 'authority.control-change.create': {
                const id = `ccr_${String(requests.length + 1).repeat(32)}`;
                requests.push(id);
                proposals.set(id, (request.input as { readonly proposal: unknown }).proposal);
                return normalized(request.requestId, {
                  kind: 'accepted',
                  sameTerms: null,
                  request: requestRecord(id),
                });
              }
              case 'authority.decision.begin':
                return normalized(request.requestId, {
                  kind: 'begun',
                  challengeId: `hch_${'12'.repeat(16)}`,
                  challenge: randomBytes(32).toString('base64url'),
                  prompt: {
                    requestVersion: 1,
                    revisionDigest: digest,
                    route: { assignmentVersion: 1 },
                  },
                });
              case 'authority.decision.accept': {
                const id = String(input.requestId);
                lateAccept = acceptReleased.then(() => {
                  committed.push(id);
                });
                await lateAccept;
                return normalized(request.requestId, {
                  kind: 'decided',
                  credentialId: `ncr_${'7'.repeat(32)}`,
                });
              }
              case 'authority.control-change.read':
                return normalized(request.requestId, {
                  kind: 'visible',
                  request: requestRecord(String(input.requestId)),
                  prompt: null,
                  sameTerms: null,
                });
              case 'authority.control-change.credential-receipt': {
                const id = String(input.requestId);
                const issues =
                  (proposals.get(id) as { readonly kind?: unknown } | undefined)?.kind ===
                  'issue_credential';
                return normalized(
                  request.requestId,
                  !committed.includes(id)
                    ? { kind: 'pending' }
                    : issues
                      ? { kind: 'issued', credentialId: `ncr_${'7'.repeat(32)}` }
                      : { kind: 'not-issued', state: 'accepted' },
                );
              }
              default:
                return normalized(request.requestId, { kind: 'unknown' });
            }
          },
        }),
        socketPath: paths.socketPath,
        secureContext: identity.secureContext,
      });
      const login = () => ({ env: paths.env, stdin: secretStdin('human-passphrase\n') });
      try {
        const lost = await run([...(await argv(paths.root, opened)), '--automation'], login());
        const [created] = requests;
        assert(created !== undefined);
        const whilePending = await run(['requests', 'show', created, '--automation'], login());
        const receiptWhilePending = await run(
          ['requests', 'receipt', created, '--automation'],
          login(),
        );
        releaseAccept();
        await lateAccept;
        const afterCommit = await run(['requests', 'show', created, '--automation'], login());
        const receiptAfterCommit = await run(
          ['requests', 'receipt', created, '--automation'],
          login(),
        );

        expect(lost.code).toBe(6);
        expect(JSON.parse(lost.out)).toMatchObject({
          result: {
            kind: 'outcome-unknown',
            code: 'REQUEST_TIMEOUT',
            operationId: 'authority.decision.accept',
            idempotencyKey: null,
            requestId: created,
          },
        });
        expect(lost.err).toContain(
          `This command created request ${created}. Do not run the command again: that creates a second request, and accepting both makes the change twice. The change can still complete for up to 2 minutes, while the decision challenge for this request lives. Check the request with: stendar requests show ${created}. If it is still pending, accept it with: stendar requests decide ${created} --accept. A request is accepted at most once.`,
        );
        if (also === undefined) {
          expect(lost.err).not.toContain('stendar requests receipt');
        } else {
          expect(lost.err).toContain(also(created));
          expect(lost.err).not.toContain('stendar credential list');
        }
        expect(repeatAdvice(lost.err)).toEqual([]);
        expect(whilePending.code).toBe(0);
        expect(JSON.parse(whilePending.out)).toMatchObject({
          kind: 'visible',
          request: { id: created, state: 'pending' },
        });
        expect(afterCommit.code).toBe(0);
        expect(JSON.parse(afterCommit.out)).toMatchObject({
          kind: 'visible',
          request: { id: created, state: 'accepted' },
        });
        expect(receiptWhilePending.code).toBe(0);
        expect(JSON.parse(receiptWhilePending.out)).toEqual({ kind: 'pending' });
        expect(receiptAfterCommit.code).toBe(0);
        expect(JSON.parse(receiptAfterCommit.out)).toEqual(
          also === undefined
            ? { kind: 'not-issued', state: 'accepted' }
            : { kind: 'issued', credentialId: `ncr_${'7'.repeat(32)}` },
        );
        expect(requests).toEqual([created]);
        expect(committed).toEqual([created]);
      } finally {
        for (const descriptor of opened) closeSync(descriptor);
        releaseAccept();
        await lateAccept;
        await listener.close();
        await rm(paths.root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe('mcp setup and messaging telegram commands whose answer fails after the handler may have run', () => {
  const failures = [
    {
      failure: 'a handler throw',
      code: 'MALFORMED_RESPONSE',
      fail: async (): Promise<never> => {
        throw new Error('fixture handler failed after it ran');
      },
    },
    {
      failure: 'a passed handler deadline',
      code: 'REQUEST_TIMEOUT',
      fail: async (): Promise<never> => {
        await new Promise((resolve) => {
          setTimeout(resolve, 1200);
        });
        throw new Error('fixture handler finished after its deadline');
      },
    },
  ] as const;
  const channelId = `mch_${'c'.repeat(32)}`;
  const platformUserId = 4_200_001;
  const createdRequest = `ccr_${'7'.repeat(32)}`;
  const issuedCredential = `ncr_${'7'.repeat(32)}`;
  const channel = (state: string, version: number) => ({
    channelId,
    channelKind: 'telegram',
    state,
    version,
    lastSuccessfulPollAt: new Date().toISOString(),
    decisionSettings: { kind: 'notify' },
    pendingAccount:
      state === 'awaiting_confirmation' ? { platformUserId, displayName: 'Ada Lovelace' } : null,
    credentialReplaceRequestId: null,
  });
  const answers = (operationId: string): unknown => {
    switch (operationId) {
      case CONTROL_CHANGE_SAME_TERMS_OPERATION:
        return { kind: 'previewed', sameTerms: null };
      case 'authority.control-change.create':
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: createdRequest,
            recordVersion: 1,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            proposal: {
              kind: 'issue_credential',
              principalKind: 'agent',
              displayName: 'claude-code',
              scopes: ['account:read'],
              expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            },
            assignment: { version: 1, assignedHumanId: 'human_test', humanAuthorityEpoch: 1 },
          },
        };
      case 'authority.decision.begin':
        return {
          kind: 'begun',
          challengeId: `hch_${'12'.repeat(16)}`,
          challenge: randomBytes(32).toString('base64url'),
          prompt: { requestVersion: 1, revisionDigest: digest, route: { assignmentVersion: 1 } },
        };
      case 'authority.decision.accept':
        return { kind: 'decided', outcome: 'accepted', credentialId: issuedCredential };
      case 'messaging.channel.connect':
        return {
          kind: 'started',
          channelId,
          version: 1,
          botUsername: 'stendar_test_bot',
          startCode: 'AbCdEfGhIjKlMnOpQrStUv',
          startCodeExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        };
      case 'messaging.channels.read':
        return { kind: 'channels', channels: [channel('awaiting_confirmation', 2)] };
      default:
        return { kind: 'unknown' };
    }
  };
  const openedTokenFiles: number[] = [];
  const botTokenFile = async (root: string) => {
    const path = join(root, 'bot-token');
    await writeFile(
      path,
      `${String(7_000_000 + (randomBytes(2).readUInt16BE() % 1000))}:AAH${randomBytes(24).toString('base64url')}\n`,
      { mode: 0o600 },
    );
    const descriptor = openSync(path, 'r');
    openedTokenFiles.push(descriptor);
    return descriptor;
  };
  const commands = [
    {
      command: 'mcp setup claude-code',
      write: 'authority.decision.accept',
      argv: async () => ['mcp', 'setup', 'claude-code', '--print-only'],
      readFor: undefined,
      requestId: createdRequest,
      check: `Check the request with: stendar requests show ${createdRequest}. If it is still pending, reject it with: stendar requests decide ${createdRequest} --reject. If it was accepted, it issued an agent credential whose secret this command did not write. ${credentialReceiptSteps(createdRequest)}`,
    },
    {
      command: 'messaging telegram connect, at its connect step',
      write: 'messaging.channel.connect',
      argv: async (root: string) => [
        'messaging',
        'telegram',
        'connect',
        '--bot-token-fd',
        String(await botTokenFile(root)),
        '--confirm-account',
        String(platformUserId),
      ],
      readFor: undefined,
      requestId: undefined,
      check: 'Check whether it took effect with: stendar messaging status.',
    },
    {
      command: 'messaging telegram connect, at its confirm step',
      write: 'messaging.channel.confirm',
      argv: async (root: string) => [
        'messaging',
        'telegram',
        'connect',
        '--bot-token-fd',
        String(await botTokenFile(root)),
        '--confirm-account',
        String(platformUserId),
      ],
      readFor: undefined,
      requestId: undefined,
      check: 'Check whether it took effect with: stendar messaging status.',
    },
    {
      command: 'messaging telegram decisions',
      write: 'messaging.channel.decision-settings.change',
      argv: async () => [
        'messaging',
        'telegram',
        'decisions',
        '--mode',
        'approve-and-reject',
        '--cap',
        '1000',
        '--accept-weakness',
      ],
      readFor: { kind: 'channels', channels: [channel('active', 4)] },
      requestId: undefined,
      check: 'Check whether it took effect with: stendar messaging status.',
    },
  ] as const;

  it.each(commands.flatMap((command) => failures.map((failure) => ({ ...command, ...failure }))))(
    '$command reports $failure on $write as outcome-unknown that may still complete, with its check, and exits 6',
    async ({ argv, write, readFor, requestId, check, code, fail }) => {
      const identity = await tlsIdentity();
      const paths = await layout();
      await writeTrust(paths.config, identity);
      await writeEnrollmentRecord(paths.config);
      const human = humanSessionFixture();
      const invoked: string[] = [];
      const normalized = (traceRequestId: string | undefined, output: unknown) => ({
        revision: 'normalized-invocation-result.v1' as const,
        kind: 'normalized-result' as const,
        output,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace_fixture',
          requestId: traceRequestId ?? 'req_missing',
        }),
      });
      const listener = await fixtureListener({
        ...listenerOptions({
          ...human.options,
          ceremonyMethods: [
            'identity.authentication.begin',
            'identity.authentication.complete',
            'identity.session.end',
            'authority.decision-challenge.begin',
          ],
          ceremony: async (request, ...rest) =>
            request.method === 'authority.decision-challenge.begin'
              ? {
                  kind: 'ceremony-result' as const,
                  method: request.method,
                  payload: {
                    kind: 'challenge',
                    challengeId: `hch_${'34'.repeat(16)}`,
                    challenge: randomBytes(32).toString('base64url'),
                  },
                }
              : human.options.ceremony(request, ...rest),
          requestTimeoutMs: 200,
          maximumWaitMs: 100,
          handlerDeadlineMs: 400,
          wait: async (request) => ({
            kind: 'record-changed',
            record: request.record,
            version: {
              ...request.lastObservedVersion,
              value: request.lastObservedVersion.value + 1,
            },
            value: null,
          }),
          invoke: async (request) => {
            const operationId = request.operation.operationId;
            invoked.push(operationId);
            if (operationId === write) return fail();
            if (operationId === 'messaging.channels.read' && readFor !== undefined) {
              return normalized(request.requestId, readFor);
            }
            return normalized(request.requestId, answers(operationId));
          },
        }),
        socketPath: paths.socketPath,
        secureContext: identity.secureContext,
      });
      try {
        const observed = await run([...(await argv(paths.root)), '--automation'], {
          env: { ...paths.env, WSL_DISTRO_NAME: 'Ubuntu' },
          stdin: secretStdin('human-passphrase\n'),
        });
        const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

        expect(observed.code).toBe(6);
        expect(JSON.parse(last)).toMatchObject({
          result: {
            kind: 'outcome-unknown',
            code,
            operationId: write,
            idempotencyKey: null,
            ...(requestId === undefined ? {} : { requestId }),
          },
        });
        expect(observed.err).toContain(
          `The daemon answered ${code} after it may have started ${write}, so the change may still complete.`,
        );
        expect(observed.err).toContain(check);
        expect(invoked).not.toContain('authority.issuance-secret.reveal');
      } finally {
        for (const descriptor of openedTokenFiles.splice(0)) closeSync(descriptor);
        await listener.close();
        await rm(paths.root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe('every CLI command in the command registry, classified by what a lost answer can leave behind', () => {
  type Classified =
    | { readonly kind: 'retired' | 'local' | 'read' }
    | {
        readonly kind: 'change';
        readonly argv: (root: string, opened: number[]) => Promise<readonly string[]>;
        readonly requestId?: string;
        readonly rerunByDesign?: string;
        readonly told?: string;
      }
    | {
        readonly kind: 'change';
        readonly provedBy:
          | { readonly file: string; readonly title: string }
          | { readonly file: string; readonly row: string; readonly because: string };
      };
  const retired = { kind: 'retired' } as const;
  const local = { kind: 'local' } as const;
  const read = { kind: 'read' } as const;
  const fixed = (...argv: string[]) => ({ kind: 'change', argv: async () => argv }) as const;
  const opened = (root: string, descriptors: number[], name: string, contents: string): string => {
    const path = join(root, name);
    writeFileSync(path, contents, { mode: 0o600 });
    const descriptor = openSync(path, 'r');
    descriptors.push(descriptor);
    return String(descriptor);
  };
  const writable = (root: string, descriptors: number[], name: string): string => {
    const descriptor = openSync(join(root, name), 'w', 0o600);
    descriptors.push(descriptor);
    return String(descriptor);
  };
  const document = (root: string, name: string, value: unknown): string => {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const botToken = () =>
    `${String(7_000_000 + (randomBytes(2).readUInt16BE() % 1000))}:AAH${randomBytes(24).toString('base64url')}\n`;
  const decidedRequest = `ccr_${'e'.repeat(32)}`;
  const pinnedRecoveryCodeSet = `rcs_${'c'.repeat(32)}`;
  const actionId = `act_${'7'.repeat(32)}`;
  const pairedPhone = `mch_${'d'.repeat(32)}`;
  const bindingId = `con_${'b'.repeat(32)}`;
  const connectionId = `con_${'c'.repeat(32)}`;
  const enrollmentRequest = `cer_${'f'.repeat(32)}`;
  const coinbaseKeyName = 'organizations/org-1/apiKeys/key-1';
  const coinbaseKey = (): string =>
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'sec1', format: 'pem' })
      .toString();
  const stillOpen = (descriptor: number): boolean => {
    try {
      fstatSync(descriptor);
      return true;
    } catch {
      return false;
    }
  };
  const invoked = publishedOperation('authority.capability-controls.narrow').contract;
  const registry: Readonly<Record<string, Classified>> = {
    quote: retired,
    balance: retired,
    positions: retired,
    init: retired,
    'migrate-strategy': retired,
    'connector scaffold': retired,
    ...Object.fromEntries(
      [
        'audit',
        'capabilities',
        'health',
        'readiness',
        'connector',
        'setup',
        'action',
        'policy',
        'standing-authorization',
        'standing-live',
        'trust',
        'wallet',
        'backtests',
        'broker',
        'commerce',
        'config',
        'financial',
        'market-data',
        'schedule',
        'trading',
        'workflow',
        'workspace',
        'byo',
        'mcp',
        'agent',
        'agents',
        'module',
        'package',
        'remote-mcp',
        'sandbox',
        'tool',
        'activity-ledger',
      ].map((name) => [`local ${name}`, retired]),
    ),
    'evidence verify': local,
    'credential issue': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'credential',
        'issue',
        '--kind',
        'agent',
        '--name',
        'worker',
        '--scope',
        'account:read',
        '--output-fd',
        writable(root, descriptors, 'issued-secret'),
      ],
    },
    'credential list': read,
    'credential revoke': fixed('credential', 'revoke', `ncr_${'a'.repeat(32)}`),
    'credential card-approvals': fixed(
      'credential',
      'card-approvals',
      `ncr_${'a'.repeat(32)}`,
      '--off',
    ),
    'requests list': read,
    'requests show': read,
    'requests receipt': read,
    'requests decide': {
      kind: 'change',
      argv: async () => ['requests', 'decide', decidedRequest, '--reject'],
      requestId: decidedRequest,
    },
    'routes list': read,
    'routes set global': fixed('routes', 'set', 'global', '--primary', 'self'),
    'routes history': read,
    'recovery-codes replace': {
      ...fixed('recovery-codes', 'replace'),
      rerunByDesign:
        'A set that this replace stored cannot be shown again, so run stendar recovery-codes replace again to get a set you have seen.',
    },
    'recovery-codes show': read,
    'recovery-codes invalidate': {
      ...fixed('recovery-codes', 'invalidate'),
      told: `stendar recovery-codes invalidate --set ${pinnedRecoveryCodeSet}`,
    },
    recover: {
      kind: 'change',
      rerunByDesign:
        'If it does not, run the same stendar recover command with the same recovery code: a recovery code is used up by the first recovery, so it cannot recover twice.',
      argv: async (root, descriptors) => [
        'recover',
        '--code-fd',
        opened(root, descriptors, 'recovery-code', 'ABCD-EFGH-JKMN-PQRS-TVWX\n'),
        '--replacement-fd',
        opened(root, descriptors, 'replacement', 'replacement-login-passphrase\n'),
      ],
    },
    'owner select': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'owner',
        'select',
        '--code-fd',
        opened(root, descriptors, 'owner-code', 'ABCD-EFGH-JKMN-PQRS-TVWX\n'),
      ],
    },
    'audit read': read,
    'audit verify': read,
    'audit export': {
      ...fixed('audit', 'export'),
      rerunByDesign:
        'Run stendar audit export again. Another export writes another file and changes no authority.',
    },
    doctor: read,
    'support-bundle': read,
    'daemon start': local,
    'daemon stop': local,
    'daemon status': local,
    'daemon unlock': local,
    'diagnostics show': local,
    'diagnostics clear': local,
    'actions list': read,
    'actions show': read,
    'actions cancel': fixed('actions', 'cancel', actionId),
    'restart-hold show': read,
    'restart-hold set': fixed('restart-hold', 'set', '--on'),
    'proposals list': read,
    'proposals decide': fixed('proposals', 'decide', actionId, '--reject'),
    'proposals review': {
      kind: 'change',
      provedBy: {
        file: 'curated-proposals.test.ts',
        row: 'proposals review',
        because:
          'A person answers each proposal at a terminal before a decision is sent, and this listener run has no terminal.',
      },
    },
    'proposals retry-routing': fixed('proposals', 'retry-routing', actionId),
    'emergency list': read,
    'emergency stop': {
      ...fixed('emergency', 'stop', '--scope', 'global'),
      rerunByDesign:
        'If that fails too, run stendar daemon stop, then stendar daemon start, and check again. If the stop is not listed, send the stop again.',
    },
    'emergency resume': fixed('emergency', 'resume', '--scope', 'global'),
    'emergency authority': fixed(
      'emergency',
      'authority',
      '--capability',
      'stop',
      '--scope',
      'global',
    ),
    'emergency revoke-authority': {
      ...fixed('emergency', 'revoke-authority', '--capability', 'resume', '--scope', 'global'),
      rerunByDesign: 'Run the same stendar emergency revoke-authority command again.',
    },
    'emergency self-stop': {
      ...fixed(
        'emergency',
        'self-stop',
        '--principal-kind',
        'automation',
        '--principal-id',
        'automation-1',
        '--enable',
      ),
      rerunByDesign:
        'Run the same stendar emergency self-stop command again, because stendar emergency list does not show this setting to a human.',
    },
    'approval-settings show': read,
    'approval-settings set': fixed(
      'approval-settings',
      'set',
      '--key',
      'effect_type:exchange',
      '--validity',
      '1h',
    ),
    'approval-settings card-cap show': read,
    'approval-settings card-cap set': fixed('approval-settings', 'card-cap', 'set', '--max', '100'),
    'owner associations list': read,
    'owner associations add': fixed(
      'owner',
      'associations',
      'add',
      '--credential',
      'ncr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '--scopes',
      'audit:read',
      '--expires',
      '2030-01-01T00:00:00Z',
    ),
    'owner associations restrict': fixed(
      'owner',
      'associations',
      'restrict',
      '--association',
      'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '--scopes',
      'audit:read',
    ),
    'owner associations revoke': fixed(
      'owner',
      'associations',
      'revoke',
      '--association',
      'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ),
    'owner associations offers list': read,
    'owner associations offers show': read,
    'owner associations offers withdraw': fixed(
      'owner',
      'associations',
      'offers',
      'withdraw',
      '--offer',
      'cao_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ),
    'messaging telegram connect': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'messaging',
        'telegram',
        'connect',
        '--bot-token-fd',
        opened(root, descriptors, 'bot-token', botToken()),
        '--confirm-account',
        '4200001',
      ],
    },
    'messaging telegram decisions': fixed(
      'messaging',
      'telegram',
      'decisions',
      '--mode',
      'approve-and-reject',
      '--cap',
      '1000',
      '--accept-weakness',
    ),
    'messaging telegram token replace': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'messaging',
        'telegram',
        'token',
        'replace',
        '--bot-token-fd',
        opened(root, descriptors, 'bot-token', botToken()),
      ],
    },
    'messaging telegram disconnect': fixed('messaging', 'telegram', 'disconnect'),
    'messaging status': read,
    'relay enable': fixed('relay', 'enable', '--url', 'wss://relay.example.test'),
    'relay disable': fixed('relay', 'disable'),
    'relay status': read,
    'relay check-page': read,
    'relay pair': {
      kind: 'change',
      provedBy: {
        file: 'curated-relay.test.ts',
        title:
          'reports a lost answer to relay.pairing.start as outcome-unknown that may still complete, names stendar relay status as the check, and exits 6',
      },
    },
    'relay devices list': read,
    'relay devices rename': fixed('relay', 'devices', 'rename', pairedPhone, 'Kitchen phone'),
    'relay devices revoke': fixed('relay', 'devices', 'revoke', pairedPhone),
    'relay devices decisions': fixed(
      'relay',
      'devices',
      'decisions',
      pairedPhone,
      '--mode',
      'approve-and-reject',
      '--cap',
      '1000',
      '--accept-weakness',
    ),
    'standing-authorizations list': read,
    'standing-authorizations request': {
      kind: 'change',
      argv: async (root) => [
        'standing-authorizations',
        'request',
        '--file',
        document(root, 'grant.json', {
          subject: { principalKind: 'agent', principalId: 'agent-7' },
          workspaceId: 'ws-main',
          effectType: 'exchange',
          accounts: { kind: 'list', values: ['acct-1'] },
          instruments: { kind: 'any' },
          sides: { kind: 'any' },
          executionPostures: { kind: 'any' },
          executionBindings: { kind: 'any' },
          perActionNotional: { kind: 'bounded', amount: '250' },
          rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
          rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
          expiry: { kind: 'at', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
          composition: { kind: 'standalone_only' },
          uncertainty: { kind: 'none' },
        }),
      ],
    },
    'standing-authorizations revoke': fixed(
      'standing-authorizations',
      'revoke',
      `sta_${'b'.repeat(32)}`,
    ),
    'policy show': read,
    'policy request': {
      kind: 'change',
      argv: async (root) => [
        'policy',
        'request',
        '--file',
        document(root, 'policy.json', {
          defaultDecision: 'approval_required',
          rules: [
            {
              kind: 'velocity',
              name: 'ten-per-hour',
              windowMilliseconds: 3_600_000,
              maximumCount: 10,
              onExceed: 'deny',
            },
          ],
        }),
      ],
    },
    ...Object.fromEntries(
      ['orders', 'fills', 'acquisitions', 'fees', 'observations', 'balances'].map((name) => [
        `books ${name}`,
        read,
      ]),
    ),
    'exchange plan': fixed(
      'exchange',
      'plan',
      '--binding',
      bindingId,
      '--account',
      'coinbase:portfolio-1',
      '--side',
      'buy',
      '--base',
      'BTC',
      '--quote',
      'USD',
      '--order-type',
      'market',
      '--worst-price',
      '101',
      '--time-in-force',
      'immediate_or_cancel',
      '--quote-notional',
      '100',
      '--posture',
      'live_rail',
    ),
    'exchange propose': fixed(
      'exchange',
      'propose',
      `pln_${'1'.repeat(32)}`,
      '--digest',
      'd'.repeat(64),
    ),
    'capability-controls show': read,
    'capability-controls enable-live': {
      kind: 'change',
      provedBy: {
        file: 'curated-capability-controls.test.ts',
        row: 'capability-controls enable-live',
        because:
          'A person types enable at a terminal before the change is sent, and this listener run has no terminal.',
      },
    },
    'capability-controls request': {
      kind: 'change',
      argv: async (root) => [
        'capability-controls',
        'request',
        bindingId,
        '--document',
        document(root, 'controls.json', {
          liveExecutionEnabled: true,
          allowLiveTrading: true,
          liveOrderTypes: ['market'],
          instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
          limits: {
            perOrderNotional: { kind: 'value', notional: '250' },
            rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
            rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 3_600_000 },
          },
          weakRecovery: 'accepted',
        }),
      ],
    },
    'capability-controls narrow': {
      kind: 'change',
      argv: async (root) => [
        'capability-controls',
        'narrow',
        bindingId,
        '--document',
        document(root, 'narrowed.json', {
          liveExecutionEnabled: false,
          allowLiveTrading: false,
          liveOrderTypes: [],
          instruments: { kind: 'list', instrumentIds: [] },
          limits: {
            perOrderNotional: { kind: 'unset' },
            rollingNotional: { kind: 'unset' },
            rollingOrderCount: { kind: 'unset' },
          },
          weakRecovery: 'refused',
        }),
      ],
    },
    'capability-controls disable': fixed('capability-controls', 'disable', bindingId),
    'valuation show': read,
    'valuation parity off': fixed('valuation', 'parity', 'off'),
    'valuation parity request-on': fixed('valuation', 'parity', 'request-on'),
    'connections add coinbase': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        coinbaseKeyName,
        '--key-fd',
        opened(root, descriptors, 'coinbase-key.pem', coinbaseKey()),
      ],
    },
    'connections requests': read,
    'connections fulfill': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'connections',
        'fulfill',
        enrollmentRequest,
        '--key-name',
        coinbaseKeyName,
        '--key-fd',
        opened(root, descriptors, 'coinbase-key.pem', coinbaseKey()),
      ],
      requestId: enrollmentRequest,
    },
    'connections decline': {
      ...fixed('connections', 'decline', enrollmentRequest),
      requestId: enrollmentRequest,
    },
    'connections list': read,
    'connections show': read,
    'connections refresh': fixed('connections', 'refresh', connectionId),
    'connections disconnect': fixed('connections', 'disconnect', connectionId),
    'mcp setup': fixed('mcp', 'setup', 'claude-code', '--print-only'),
    'mcp remote add': {
      kind: 'change',
      argv: async (root, descriptors) => [
        'mcp',
        'remote',
        'add',
        'grok-bot',
        '--output-fd',
        writable(root, descriptors, 'remote-token'),
      ],
    },
    'mcp remote rotate': read,
    'mcp remote revoke': {
      kind: 'change',
      provedBy: {
        file: 'mcp-remote.test.ts',
        title:
          'removes the token, reports the revoke as one that may still complete, names the credential check, and exits 6 when the revoke answer is a $status $code',
      },
    },
    'mcp remote list': read,
    install: local,
    uninstall: local,
    capabilities: read,
    describe: read,
    invoke: {
      ...fixed(
        'invoke',
        invoked.operationId,
        '--input',
        '{}',
        '--contract-version',
        String(invoked.contractVersion),
        '--input-digest',
        invoked.inputDigest,
        '--output-digest',
        invoked.outputDigest,
        '--contract-digest',
        invoked.contractDigest,
        '--idempotency-key',
        'idem_invoke_fixture',
        '--request-id',
        'req_invoke_fixture',
        '--login',
      ),
      told: `Do not invoke ${invoked.operationId} again to find out: if it took effect, a second invoke can make the change twice. Read the state that ${invoked.operationId} changes, for example with an operation that stendar capabilities lists.`,
    },
    query: read,
    'operation-recover': read,
    wait: read,
    setup: {
      kind: 'change',
      provedBy: {
        file: 'setup-ceremony.test.ts',
        title:
          'reports a lost enrollment completion that left no receipt as outcome-unknown that may still complete, names stendar setup as the check$also, and exits 6',
      },
    },
    status: read,
  };
  const telegramChannel = `mch_${'c'.repeat(32)}`;
  const activePairedPhone = {
    kind: 'channels',
    channels: [
      {
        channelId: pairedPhone,
        channelKind: 'paired-phone',
        state: 'active',
        name: 'Kitchen phone',
        version: 4,
        decisionSettings: { kind: 'notify' },
        passkeyRegistered: true,
      },
    ],
  };
  const activeTelegram = {
    kind: 'channels',
    channels: [
      {
        channelId: telegramChannel,
        channelKind: 'telegram',
        state: 'active',
        version: 4,
        lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z',
        decisionSettings: { kind: 'notify' },
        pendingAccount: null,
        credentialReplaceRequestId: null,
      },
    ],
  };
  const controls = (enabled: boolean, version: number) => ({
    kind: 'controls',
    controls: [
      {
        kind: 'controls',
        bindingId,
        version,
        document: {
          liveExecutionEnabled: enabled,
          allowLiveTrading: enabled,
          liveOrderTypes: enabled ? ['market'] : [],
          instruments: { kind: 'list', instrumentIds: enabled ? ['BTC-USD'] : [] },
          limits: enabled
            ? {
                perOrderNotional: { kind: 'value', notional: '250' },
                rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
                rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 3_600_000 },
              }
            : {
                perOrderNotional: { kind: 'unset' },
                rollingNotional: { kind: 'unset' },
                rollingOrderCount: { kind: 'unset' },
              },
          weakRecovery: enabled ? 'accepted' : 'refused',
          worstPriceMargin: '0.01',
        },
      },
    ],
  });
  const parity = (enabled: boolean, version: number) => ({
    kind: 'setting',
    setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled, version },
  });
  const visibleRequest = {
    kind: 'visible',
    request: {
      id: decidedRequest,
      recordVersion: 3,
      revisionDigest: 'e'.repeat(64),
      decisionEpoch: 1,
      requester: requestedByAgent,
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: 'worker',
        scopes: ['audit:read'],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      assignment: { version: 1, assignedHumanId: 'human_test', humanAuthorityEpoch: 2 },
    },
    prompt: null,
    sameTerms: null,
  };
  const assignedProposal = {
    kind: 'listed',
    proposals: [
      {
        actionId,
        actionVersion: 3,
        assignmentVersion: 2,
        decisionEpoch: 4,
        humanAuthorityEpoch: 5,
        planDigest: '1f'.repeat(32),
        materialDigest: 'c4'.repeat(32),
        material: {
          revision: 'decision-material.v1',
          effectType: 'exchange_order',
          title: 'Buy 0.1 BTC',
          lines: [
            { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
            { label: 'Amount', value: '0.1 BTC', disclosureClass: 'terms' },
          ],
          consequences: 'Debits the venue account.',
          feeExplanation: 'Venue fee applies.',
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        },
        assignedAt: new Date().toISOString(),
      },
    ],
    nextCursor: null,
  };
  const pendingEnrollment = enrollmentRequestVisible(enrollmentRequest);
  const firstChange: Readonly<
    Record<string, { readonly change: string; readonly reads?: Readonly<Record<string, unknown>> }>
  > = {
    'credential issue': { change: 'authority.control-change.create' },
    'credential revoke': { change: 'identity.credential.revoke' },
    'credential card-approvals': {
      change: 'authority.agent-card-approvals.set',
      reads: { 'authority.agent-card-approvals.list': { kind: 'listed', agents: [], expired: [] } },
    },
    'requests decide': {
      change: 'authority.decision.decline',
      reads: {
        'authority.control-change.read': visibleRequest,
        'authority.decision.begin': {
          kind: 'begun',
          challengeId: 'challenge-assigned',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 3, assignmentVersion: 1 },
          prompt: {
            requestVersion: 3,
            revisionDigest: 'e'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        },
      },
    },
    'routes set global': {
      change: 'authority.routes.replace',
      reads: { 'authority.routes.list': { kind: 'listed', routes: [] } },
    },
    'recovery-codes replace': {
      change: 'identity.recovery-codes.replace',
      reads: { 'identity.self.read': { kind: 'self', recoveryCodeSet: null } },
    },
    'recovery-codes invalidate': {
      change: 'identity.recovery-codes.invalidate',
      reads: {
        'identity.self.read': {
          kind: 'self',
          recoveryCodeSet: { setId: pinnedRecoveryCodeSet, version: 2, remainingCodeCount: 8 },
        },
      },
    },
    recover: { change: 'identity.authenticator.recover' },
    'owner select': { change: 'identity.owner.select' },
    'audit export': { change: 'audit.export' },
    'actions cancel': { change: 'action.cancel' },
    'restart-hold set': {
      change: 'action.restart-hold.set',
      reads: {
        'action.restart-hold.read': {
          kind: 'hold',
          held: false,
          version: 3,
          setByHumanId: null,
          recordedAt: null,
        },
      },
    },
    'proposals decide': {
      change: 'authority.proposal-decision.decline',
      reads: {
        'authority.proposal-assignments.list': assignedProposal,
        'authority.proposal-decision.begin': {
          kind: 'begun',
          challengeId: 'challenge-7',
          challenge: 'Q0hBTExFTkdFLUJZVEVTLUZPUi1QUk9QT1NBTA',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          prompt: { kind: 'decision-prompt', requestId: actionId },
          expected: { actionVersion: 6, planDigest: '9e'.repeat(32), assignmentVersion: 8 },
        },
      },
    },
    'proposals retry-routing': {
      change: 'authority.proposal-routing.retry',
      reads: {
        'action.read': {
          kind: 'visible',
          action: { id: actionId, version: 2, state: 'awaiting_approval' },
        },
      },
    },
    'emergency stop': { change: 'authority.emergency.stop' },
    'emergency resume': { change: 'authority.emergency.resume' },
    'emergency authority': { change: 'authority.control-change.create' },
    'emergency revoke-authority': { change: 'authority.emergency.grant.revoke' },
    'emergency self-stop': { change: 'authority.emergency.self-stop.enable' },
    'approval-settings set': {
      change: 'authority.approval-settings.set',
      reads: {
        'authority.approval-settings.read': {
          kind: 'settings',
          settings: [
            { settingKey: 'global', value: { kind: 'no_expiry' }, version: 3 },
            {
              settingKey: 'effect_type:exchange',
              value: { kind: 'milliseconds', milliseconds: 600_000 },
              version: 1,
            },
          ],
          defaultMilliseconds: 900_000,
        },
      },
    },
    'owner associations add': { change: 'identity.owner.association.create' },
    'owner associations offers withdraw': { change: 'identity.owner.association.offer.withdraw' },
    'owner associations restrict': {
      change: 'identity.owner.association.restrict',
      reads: {
        'identity.owner.associations.list': {
          kind: 'listed',
          associations: [
            {
              associationId: 'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              credentialId: 'ncr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              agentId: 'agent-1',
              access: 'limited',
              scopes: ['audit:read'],
              effectiveScopes: ['audit:read'],
              expiresAt: '2030-01-01T00:00:00.000Z',
              effectiveExpiresAt: '2030-01-01T00:00:00.000Z',
              state: 'active',
              sharedAccess: ['audit.read'],
              revocationRoute: 'stendar owner associations revoke',
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revokedAt: null,
            },
          ],
        },
      },
    },
    'owner associations revoke': {
      change: 'identity.owner.association.revoke',
      reads: {
        'identity.owner.associations.list': {
          kind: 'listed',
          associations: [
            {
              associationId: 'cra_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              credentialId: 'ncr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              agentId: 'agent-1',
              access: 'limited',
              scopes: ['audit:read'],
              effectiveScopes: ['audit:read'],
              expiresAt: '2030-01-01T00:00:00.000Z',
              effectiveExpiresAt: '2030-01-01T00:00:00.000Z',
              state: 'active',
              sharedAccess: ['audit.read'],
              revocationRoute: 'stendar owner associations revoke',
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revokedAt: null,
            },
          ],
        },
      },
    },
    'approval-settings card-cap set': {
      change: 'authority.card-approval-cap.set',
      reads: {
        'authority.card-approval-cap.read': { kind: 'cap', setting: { kind: 'unset', version: 0 } },
      },
    },
    'messaging telegram connect': { change: 'messaging.channel.connect' },
    'messaging telegram decisions': {
      change: 'messaging.channel.decision-settings.change',
      reads: { 'messaging.channels.read': activeTelegram },
    },
    'messaging telegram token replace': {
      change: 'messaging.channel.credential.replace',
      reads: { 'messaging.channels.read': activeTelegram },
    },
    'messaging telegram disconnect': {
      change: 'messaging.channel.disconnect',
      reads: { 'messaging.channels.read': activeTelegram },
    },
    'relay enable': { change: 'relay.enable' },
    'relay disable': { change: 'relay.disable' },
    'relay devices rename': { change: 'relay.device.rename' },
    'relay devices revoke': { change: 'relay.device.revoke' },
    'relay devices decisions': {
      change: 'messaging.channel.decision-settings.change',
      reads: { 'messaging.channels.read': activePairedPhone },
    },
    'standing-authorizations request': { change: 'authority.control-change.create' },
    'standing-authorizations revoke': {
      change: 'authority.standing-authorization.revoke',
      reads: {
        'authority.standing-authorization.list': {
          kind: 'listed',
          grants: [
            {
              id: `sta_${'b'.repeat(32)}`,
              version: 3,
              status: 'active',
              document: {},
              remaining: { notional: { currency: 'USD', amount: '250.00' }, count: 4 },
              reservations: [],
            },
          ],
          nextCursor: null,
        },
      },
    },
    'policy request': {
      change: 'authority.control-change.create',
      reads: {
        'authority.policy.read': {
          kind: 'policy',
          revision: 1,
          active: true,
          document: { defaultDecision: 'approval_required', rules: [] },
        },
      },
    },
    'exchange plan': { change: 'exchange.plan' },
    'exchange propose': { change: 'action.propose' },
    'capability-controls request': {
      change: 'authority.control-change.create',
      reads: { 'authority.capability-controls.read': controls(false, 2) },
    },
    'capability-controls narrow': {
      change: 'authority.capability-controls.narrow',
      reads: { 'authority.capability-controls.read': controls(true, 5) },
    },
    'capability-controls disable': {
      change: 'authority.capability-controls.narrow',
      reads: { 'authority.capability-controls.read': controls(true, 5) },
    },
    'valuation parity off': {
      change: 'authority.valuation-settings.disable-parity',
      reads: { 'authority.valuation-settings.read': parity(true, 4) },
    },
    'valuation parity request-on': {
      change: 'authority.control-change.create',
      reads: { 'authority.valuation-settings.read': parity(false, 5) },
    },
    'connections add coinbase': { change: 'connections.enrollment-request.create' },
    'connections fulfill': {
      change: 'connections.enrollment-request.claim',
      reads: { 'connections.enrollment-request.read': pendingEnrollment },
    },
    'connections decline': { change: 'connections.enrollment-request.decline' },
    'connections refresh': { change: 'connections.observe' },
    'connections disconnect': { change: 'connections.disconnect' },
    'mcp setup': { change: 'authority.control-change.create' },
    'mcp remote add': { change: 'authority.control-change.create' },
    invoke: { change: invoked.operationId },
  };
  const leaves = (command: Command, prefix: readonly string[] = []): string[] =>
    command.commands.flatMap((child) => {
      const path = [...prefix, child.name()];
      return child.commands.length === 0 ? [path.join(' ')] : leaves(child, path);
    });
  const registered = leaves(createCli());
  const changes = Object.entries(registry).flatMap(([command, classified]) =>
    classified.kind === 'change' && 'argv' in classified
      ? [{ command, ...classified, reads: {}, ...firstChange[command] }]
      : [],
  );
  const daemonAnswered = (code: string) => (operationId: string) =>
    `The daemon answered ${code} after it may have started ${operationId}, so the change may still complete.`;
  const connectionLost = (operationId: string) =>
    `The connection to the daemon was lost after Stendar sent ${operationId}, so the change may still complete.`;
  const incompleteAnswer = (operationId: string) =>
    `Stendar did not get a valid answer to ${operationId}, so the change may still complete.`;
  const handlerThrew = async (): Promise<never> => {
    throw new Error('fixture handler failed after it ran');
  };
  const handlerPassedDeadline = async (): Promise<never> => {
    await new Promise((resolve) => {
      setTimeout(resolve, 1200);
    });
    throw new Error('fixture handler finished after its deadline');
  };
  const brokeAfterHandler =
    (how: 'broken-record' | 'clean-close') =>
    async (proxy: FaultingProxy): Promise<never> => {
      proxy.breakLatest(how);
      throw new Error('fixture handler ran, and its connection then broke');
    };
  const failures = [
    {
      code: 'MALFORMED_RESPONSE',
      statement: daemonAnswered('MALFORMED_RESPONSE'),
      fail: handlerThrew,
    },
    {
      code: 'REQUEST_TIMEOUT',
      statement: daemonAnswered('REQUEST_TIMEOUT'),
      fail: handlerPassedDeadline,
    },
    {
      code: 'CONNECTION_LOST',
      statement: connectionLost,
      fail: brokeAfterHandler('broken-record'),
    },
  ] as const;
  const recoveryCeremonies = [
    'identity.authenticator.recovery.begin',
    'identity.authenticator.recover',
  ] as const;
  const namedCommands = (stderr: string): string[] =>
    [...stderr.matchAll(/\bstendar ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*)*)/gu)].map(
      (match) => match[1] ?? '',
    );
  const isRegistered = (named: string): boolean =>
    registered.some((leaf) => named === leaf || named.startsWith(`${leaf} `));

  it('classifies every registered command, and names no command that is not registered', () => {
    expect(registered.filter((command) => registry[command] === undefined)).toEqual([]);
    expect(Object.keys(registry).filter((command) => !registered.includes(command))).toEqual([]);
  });

  it('reports an outcome-unknown error that reaches the shared transport report as outcome-unknown, names stendar --help as where to find the check, and exits 6', () => {
    const captured = streams();
    let recorded: number | undefined;
    const exitCode = reportTransportError({
      runtime: {
        stdout: captured.stdout,
        stderr: captured.stderr,
        setExitCode: (next: number) => {
          recorded = next;
        },
      } as unknown as IntegrationRuntime,
      cause: new InvocationOutcomeUnknown({
        answer: new ClientProtocolError({
          status: 503,
          code: 'REQUEST_TIMEOUT',
          message: 'the handler passed its deadline',
          origin: 'daemon',
        }),
        operationId: 'fixture.account.change',
        idempotencyKey: undefined,
        recoverable: false,
      }),
      secret: undefined,
      requestId: `req_${'9'.repeat(32)}`,
      idempotencyKey: undefined,
    });
    const { out, err } = captured.text();

    expect([exitCode, recorded]).toEqual([6, 6]);
    expect(JSON.parse(out)).toEqual({
      requestId: `req_${'9'.repeat(32)}`,
      result: {
        kind: 'outcome-unknown',
        code: 'REQUEST_TIMEOUT',
        operationId: 'fixture.account.change',
        idempotencyKey: null,
      },
    });
    expect(err).toBe(
      'The daemon answered REQUEST_TIMEOUT after it may have started fixture.account.change, so the change may still complete. Check the state this command changes with the list or show command that stendar --help names for it. Do not run the command again while this one may still complete: if it took effect, a second run can make the change twice.\n',
    );
  });

  it.each([
    {
      failure: 'a failed lookup',
      cause: () =>
        new LookupFailed(
          new ClientProtocolError({
            status: 429,
            code: 'RATE_LIMITED',
            message: 'the lookup was refused',
            origin: 'daemon',
          }),
        ),
    },
    {
      failure: 'a request that was never sent',
      cause: () =>
        new ClientProtocolTransportNotSent({
          reason: 'connect',
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        }),
    },
  ])(
    'reports $failure after an answered change of the same command as a step that changed nothing, never as a command that changed nothing',
    async ({ cause }) => {
      const captured = streams();
      await recordingChanges(() =>
        Effect.runPromise(
          exitingOnTermination(
            Effect.sync(() => {
              beginChange({ operationId: 'fixture.account.change' }, () => undefined).answered();
            }),
          ),
        ),
      );
      const reported = await recordingChanges(() =>
        Effect.runPromise(
          exitingOnTermination(
            Effect.sync(() => {
              beginChange({ operationId: 'fixture.account.change' }, () => undefined).answered();
              return reportTransportError({
                runtime: {
                  stdout: captured.stdout,
                  stderr: captured.stderr,
                  setExitCode: () => undefined,
                } as unknown as IntegrationRuntime,
                cause: cause(),
                secret: undefined,
                requestId: `req_${'9'.repeat(32)}`,
                idempotencyKey: undefined,
              });
            }),
          ),
        ),
      );
      const { err } = captured.text();

      expect(reported).toBeGreaterThan(0);
      expect(err).toContain('this step changed nothing');
      expect(err).not.toContain('it changed nothing');
    },
  );

  it('counts a change toward the command that began it, so a change answered while a later command runs leaves that command saying it changed nothing', async () => {
    const captured = streams();
    const begun = await recordingChanges(() =>
      Effect.runPromise(
        exitingOnTermination(
          Effect.sync(() =>
            beginChange({ operationId: 'fixture.account.change' }, () => undefined),
          ),
        ),
      ),
    );
    await recordingChanges(async () => {
      begun.answered();
      reportTransportError({
        runtime: {
          stdout: captured.stdout,
          stderr: captured.stderr,
          setExitCode: () => undefined,
        } as unknown as IntegrationRuntime,
        cause: new ClientProtocolTransportNotSent({
          reason: 'connect',
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        }),
        secret: undefined,
        requestId: `req_${'9'.repeat(32)}`,
        idempotencyKey: undefined,
      });
    });

    expect(captured.text().err).toContain('The request was not sent, so it changed nothing.');
  });

  it('reports a request that was never sent as a command that changed nothing when no earlier change of the same command was answered', async () => {
    const captured = streams();
    await recordingChanges(() =>
      Effect.runPromise(
        exitingOnTermination(
          Effect.sync(() => {
            beginChange({ operationId: 'fixture.account.change' }, () => undefined).answered();
          }),
        ),
      ),
    );
    await recordingChanges(async () => {
      reportTransportError({
        runtime: {
          stdout: captured.stdout,
          stderr: captured.stderr,
          setExitCode: () => undefined,
        } as unknown as IntegrationRuntime,
        cause: new ClientProtocolTransportNotSent({
          reason: 'connect',
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        }),
        secret: undefined,
        requestId: `req_${'9'.repeat(32)}`,
        idempotencyKey: undefined,
      });
    });

    expect(captured.text().err).toContain('The request was not sent, so it changed nothing.');
  });

  it('names the first daemon change of every state-changing command that the registry runs', () => {
    expect(
      changes.filter((row) => firstChange[row.command] === undefined).map((row) => row.command),
    ).toEqual([]);
    expect(
      Object.keys(firstChange).filter((command) => !changes.some((row) => row.command === command)),
    ).toEqual([]);
  });

  it('names an existing behavior test or outcome-unknown row for each state-changing command proved in another file', async () => {
    for (const classified of Object.values(registry)) {
      if (classified.kind !== 'change' || !('provedBy' in classified)) continue;
      const source = await readFile(
        fileURLToPath(new URL(`./${classified.provedBy.file}`, import.meta.url)),
        'utf8',
      );
      expect(source).toContain(
        'title' in classified.provedBy
          ? `'${classified.provedBy.title}'`
          : `command: '${classified.provedBy.row}',`,
      );
    }
  });

  const commandsThatBeginADecisionFirst: readonly string[] = [
    'requests decide',
    'proposals decide',
  ];
  const runFirstChange = async (input: {
    readonly argv: (root: string, opened: number[]) => Promise<readonly string[]>;
    readonly reads: Readonly<Record<string, unknown>>;
    readonly answerChange?: (operationId: string) => unknown;
    readonly check?: (stderr: string) => readonly string[];
    readonly followUp?: (stderr: string) => readonly string[];
    readonly onDescribe?: (operationId: string, proxy: FaultingProxy) => void;
    readonly onRecoveryBegin?: (proxy: FaultingProxy) => void;
    readonly onChange: (operationId: string, proxy: FaultingProxy) => Promise<unknown>;
    readonly readFor?: (
      operationId: string,
      changed: readonly string[],
      proxy: FaultingProxy,
    ) => unknown;
  }) => {
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const human = humanSessionFixture();
    const reads: Readonly<Record<string, unknown>> = {
      [CONTROL_CHANGE_SAME_TERMS_OPERATION]: { kind: 'previewed', sameTerms: null },
      ...input.reads,
    };
    const descriptors: number[] = [];
    const changed: string[] = [];
    const upstreamPath = join(paths.state, 'ipc', 'upstream.sock');
    const listening: { proxy?: FaultingProxy } = {};
    const proxied = (): FaultingProxy => {
      assert(listening.proxy !== undefined, 'the fault proxy is not listening');
      return listening.proxy;
    };
    const listener = await fixtureListener({
      ...listenerOptions({
        ...human.options,
        ceremonyMethods: [
          'identity.authentication.begin',
          'identity.authentication.complete',
          'identity.session.end',
          'authority.decision-challenge.begin',
          ...recoveryCeremonies,
          'identity.owner.select',
        ],
        ceremony: async (request, ...rest) => {
          if (request.method === 'identity.authenticator.recovery.begin') {
            input.onRecoveryBegin?.(proxied());
            return {
              kind: 'ceremony-result' as const,
              method: request.method,
              payload: {
                kind: 'challenge',
                challengeId: `hch_${'56'.repeat(16)}`,
                challenge: randomBytes(32).toString('base64url'),
                credentialVersion: 1,
                revocationVersion: 1,
              },
            };
          }
          if (request.method === 'authority.decision-challenge.begin') {
            return {
              kind: 'ceremony-result' as const,
              method: request.method,
              payload: {
                kind: 'challenge',
                challengeId: `hch_${'34'.repeat(16)}`,
                challenge: randomBytes(32).toString('base64url'),
              },
            };
          }
          if (
            request.method === 'identity.authenticator.recover' ||
            request.method === 'identity.owner.select'
          ) {
            changed.push(request.method);
            return input.onChange(request.method, proxied()) as never;
          }
          return human.options.ceremony(request, ...rest);
        },
        requestTimeoutMs: 200,
        maximumWaitMs: 100,
        handlerDeadlineMs: 400,
        describe: (operationId) => {
          if (!(operationId in reads)) input.onDescribe?.(operationId, proxied());
          return publishedOperation(operationId);
        },
        invoke: async (request) => {
          const operationId = request.operation.operationId;
          if (operationId in reads) {
            return {
              revision: 'normalized-invocation-result.v1',
              kind: 'normalized-result',
              output: input.readFor?.(operationId, changed, proxied()) ?? reads[operationId],
              trace: TraceCorrelationSchema.parse({
                revision: 'trace-correlation.v1',
                kind: 'trace-correlation',
                traceId: 'trace_fixture',
                requestId: request.requestId ?? 'req_missing',
              }),
            };
          }
          changed.push(operationId);
          const answer = input.answerChange?.(operationId);
          if (answer !== undefined) {
            return {
              revision: 'normalized-invocation-result.v1',
              kind: 'normalized-result',
              output: answer,
              trace: TraceCorrelationSchema.parse({
                revision: 'trace-correlation.v1',
                kind: 'trace-correlation',
                traceId: 'trace_fixture',
                requestId: request.requestId ?? 'req_missing',
              }),
            };
          }
          return input.onChange(operationId, proxied()) as never;
        },
      }),
      socketPath: upstreamPath,
      secureContext: identity.secureContext,
    });
    const proxy = await faultingProxy(paths.socketPath, upstreamPath);
    listening.proxy = proxy;
    try {
      const observed = await run([...(await input.argv(paths.root, descriptors)), '--automation'], {
        env: { ...paths.env, WSL_DISTRO_NAME: 'Ubuntu' },
        stdin: secretStdin('human-passphrase\n'),
      });
      const checked =
        input.check === undefined
          ? undefined
          : await run([...input.check(observed.err), '--automation'], {
              env: paths.env,
              stdin: secretStdin('human-passphrase\n'),
            });
      const followed =
        input.followUp === undefined
          ? undefined
          : await run([...input.followUp(observed.err), '--automation'], {
              env: paths.env,
              stdin: secretStdin('human-passphrase\n'),
            });
      return { ...observed, changed, checked, followed };
    } finally {
      for (const descriptor of descriptors.filter(stillOpen)) closeSync(descriptor);
      await proxy.close();
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
  };
  const expectNoRerunAdvice = (stderr: string, rerunByDesign: string | undefined) => {
    expect(namedCommands(stderr).filter((named) => !isRegistered(named))).toEqual([]);
    expect(
      repeatAdvice(stderr).filter(
        (sentence) => rerunByDesign === undefined || !rerunByDesign.includes(sentence),
      ),
    ).toEqual([]);
  };

  const connectionLostOnly = failures.filter((failure) => failure.code === 'CONNECTION_LOST');

  it.each(
    changes.flatMap((row, index) =>
      (index === 0 ? failures : connectionLostOnly).map((failure) => ({ ...row, ...failure })),
    ),
  )(
    '$command reports a $code on $change, its first daemon change after the reads it needs, through the shared outcome-unknown report with no advice to repeat a change outside the repeats made by design, and exits 6',
    async ({
      command,
      argv,
      requestId,
      rerunByDesign,
      told,
      change,
      reads,
      code,
      statement,
      fail,
    }) => {
      const observed = await runFirstChange({
        argv,
        reads,
        onChange: (_operationId, proxy) => fail(proxy),
      });
      const [first] = observed.changed;
      assert(first !== undefined, `${command} sent no change to the daemon:\n${observed.err}`);
      expect(first, observed.err).toBe(change);
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.code, observed.err).toBe(6);
      const reported = JSON.parse(last) as { readonly result: { readonly kind: string } };
      expect(reported.result.kind).toMatch(/^(?:outcome-unknown|[a-z]+-unconfirmed)$/u);
      expect(reported).toMatchObject({
        result: {
          code,
          operationId: first,
          ...(requestId === undefined ? {} : { requestId }),
        },
      });
      expect(observed.err).toContain(statement(first));
      if (requestId !== undefined) expect(observed.err).toContain(requestId);
      if (told !== undefined) expect(observed.err).toContain(told);
      expectNoRerunAdvice(observed.err, rerunByDesign);
    },
    60_000,
  );

  const registryRow = (command: string) => {
    const row = changes.find((change) => change.command === command);
    assert(row !== undefined, `${command} is not a state-changing command the registry runs`);
    return row;
  };

  it('credential issue reports a lost create with a recovery record under its key, and neither that report nor operation-recover answering record-unknown advises running it again, and exits 6', async () => {
    const { argv, reads } = registryRow('credential issue');
    const observed = await runFirstChange({
      argv,
      reads,
      onChange: (_operationId, proxy) => brokeAfterHandler('broken-record')(proxy),
      followUp: (stderr) => {
        const named = /stendar (operation-recover \S+ \S+ --login)/u.exec(stderr)?.[1];
        assert(named !== undefined, `the report names no operation-recover check:\n${stderr}`);
        return adviceWords(named);
      },
    });
    const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

    expect(observed.code, observed.err).toBe(6);
    expect(JSON.parse(last)).toMatchObject({
      result: {
        kind: 'outcome-unknown',
        code: 'CONNECTION_LOST',
        operationId: 'authority.control-change.create',
      },
    });
    expect(observed.err).toContain(
      'Do not run the command again while this one may still complete: that creates a second request, and accepting both makes the change twice.',
    );
    expect(observed.err).toContain('An answer of record-unknown does not show that it failed.');
    expect(repeatAdvice(observed.err)).toEqual([]);
    assert(observed.followed !== undefined, 'operation-recover did not run');
    expect(observed.followed.out).toContain('record-unknown');
    expect(repeatAdvice(observed.followed.err)).toEqual([]);
  }, 60_000);

  it.each([
    {
      gap: 'a replace that made another set active',
      after: { setId: `rcs_${'d'.repeat(32)}`, version: 3, remainingCodeCount: 8 },
      told: `Set rcs_${'d'.repeat(32)} is active.`,
    },
    {
      gap: 'nothing left active',
      after: null,
      told: 'No recovery-code set is active.',
    },
  ])(
    'recovery-codes invalidate, run through the source command parser over the TLS fixture, reports a lost answer with the set it pinned; after $gap, the status check it names shows the active set without a write, and the pinned follow-up invalidates nothing, says the pinned set is already invalid, and exits 2',
    async ({ after, told }) => {
      const { argv } = registryRow('recovery-codes invalidate');
      const pinned = { setId: pinnedRecoveryCodeSet, version: 2, remainingCodeCount: 8 };
      const observed = await runFirstChange({
        argv,
        reads: { 'identity.self.read': { kind: 'self', recoveryCodeSet: pinned } },
        readFor: (_operationId, changed) => ({
          kind: 'self',
          recoveryCodeSet: changed.includes('identity.recovery-codes.invalidate') ? after : pinned,
        }),
        onChange: (_operationId, proxy) => brokeAfterHandler('broken-record')(proxy),
        check: (stderr) => {
          const named = /Check it with: stendar (recovery-codes show)\./u.exec(stderr)?.[1];
          assert(named !== undefined, `the report names no status check:\n${stderr}`);
          return adviceWords(named);
        },
        followUp: (stderr) => {
          const named = /stendar (recovery-codes invalidate --set \S+),/u.exec(stderr)?.[1];
          assert(named !== undefined, `the report names no pinned invalidate:\n${stderr}`);
          return adviceWords(named);
        },
      });
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.code, observed.err).toBe(6);
      expect(JSON.parse(last)).toMatchObject({
        result: { kind: 'outcome-unknown', operationId: 'identity.recovery-codes.invalidate' },
      });
      expect(observed.err).toContain('Check it with: stendar recovery-codes show.');
      expect(observed.err).toContain(
        'Do not run stendar recovery-codes invalidate without --set to find out',
      );
      expect(repeatAdvice(observed.err)).toEqual([]);
      assert(observed.checked !== undefined, 'the status check did not run');
      expect(observed.checked.code, observed.checked.err).toBe(0);
      expect(JSON.parse(observed.checked.out.trimEnd().split('\n').at(-1) ?? '')).toEqual({
        kind: 'recovery-code-set',
        active: after,
      });
      expect(observed.checked.err).toBe(after === null ? 'No recovery-code set is active.\n' : '');
      assert(observed.followed !== undefined, 'the pinned invalidate did not run');
      expect(observed.changed).toEqual(['identity.recovery-codes.invalidate']);
      expect(observed.followed.code, observed.followed.err).toBe(2);
      expect(JSON.parse(observed.followed.out.trimEnd().split('\n').at(-1) ?? '')).toMatchObject({
        result: {
          kind: 'not-active',
          setId: pinnedRecoveryCodeSet,
          activeSetId: after?.setId ?? null,
        },
      });
      expect(observed.followed.err).toContain(
        `Recovery-code set ${pinnedRecoveryCodeSet} is not active, so it is already invalid and nothing changed. ${told}`,
      );
    },
    60_000,
  );

  const enrollmentCreated = enrollmentRequestCreated(enrollmentRequest);
  const enrollmentClaimed = enrollmentRequestClaimed(enrollmentRequest, `ccl_${'a'.repeat(32)}`);

  it.each([
    {
      step: 'claim',
      lost: 'connections.enrollment-request.claim',
      answers: { 'connections.enrollment-request.create': enrollmentCreated },
    },
    {
      step: 'fulfill',
      lost: 'connections.enrollment-request.fulfill',
      answers: {
        'connections.enrollment-request.create': enrollmentCreated,
        'connections.enrollment-request.claim': enrollmentClaimed,
      },
    },
  ] as const)(
    'connections add reports a lost $step answer as outcome-unknown with the enrollment request it created, names stendar connections requests and fulfill for that request, advises no second add, and exits 6',
    async ({ lost, answers }) => {
      const { argv, reads } = registryRow('connections add coinbase');
      const observed = await runFirstChange({
        argv,
        reads,
        answerChange: (operationId) =>
          operationId in answers ? answers[operationId as keyof typeof answers] : undefined,
        onChange: (_operationId, proxy) => brokeAfterHandler('broken-record')(proxy),
      });
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.changed.at(-1), observed.err).toBe(lost);
      expect(observed.code, observed.err).toBe(6);
      expect(JSON.parse(last)).toMatchObject({
        result: {
          kind: 'outcome-unknown',
          code: 'CONNECTION_LOST',
          operationId: lost,
          requestId: enrollmentRequest,
        },
      });
      expect(observed.err).toContain(
        `This command created enrollment request ${enrollmentRequest}. Do not run stendar connections add coinbase again: that creates a second enrollment request. Check the request with: stendar connections requests. If request ${enrollmentRequest} still waits for its key, finish it with: stendar connections fulfill ${enrollmentRequest}. A request is fulfilled at most once.`,
      );
      expectNoRerunAdvice(observed.err, undefined);
    },
    60_000,
  );

  const disconnectedTelegram = {
    kind: 'channels',
    channels: activeTelegram.channels.map((channel) => ({
      ...channel,
      state: 'disconnected',
      version: channel.version + 1,
      end: { kind: 'disconnected' },
    })),
  };
  const faultCallers = [
    'invoke',
    'credential revoke',
    'mcp setup',
    'connections decline',
    'messaging telegram disconnect',
  ] as const;
  const sentFaults = [
    {
      fault: 'a connection that breaks after the handler ran',
      code: 'CONNECTION_LOST',
      statement: connectionLost,
      fail: brokeAfterHandler('broken-record'),
    },
    {
      fault: 'a connection the daemon closes after the handler ran, before a complete answer',
      code: 'MALFORMED_RESPONSE',
      statement: incompleteAnswer,
      fail: brokeAfterHandler('clean-close'),
    },
    {
      fault: 'a malformed answer after the handler threw',
      code: 'MALFORMED_RESPONSE',
      statement: daemonAnswered('MALFORMED_RESPONSE'),
      fail: handlerThrew,
    },
    {
      fault: 'a timeout after the handler passed its deadline',
      code: 'REQUEST_TIMEOUT',
      statement: daemonAnswered('REQUEST_TIMEOUT'),
      fail: handlerPassedDeadline,
    },
  ] as const;
  const callerRow = (command: string) => {
    const row = changes.find((change) => change.command === command);
    assert(row !== undefined, `${command} is not a state-changing command the registry runs`);
    const { change } = row;
    assert(change !== undefined, `${command} names no first daemon change`);
    return { ...row, change };
  };

  it.each(faultCallers)(
    '%s reports a connection reset before its first change was sent as a connection failure that changed nothing, and exits 4',
    async (command) => {
      const { argv, change, reads } = callerRow(command);
      const observed = await runFirstChange({
        argv,
        reads,
        onDescribe: (operationId, proxy) => {
          if (operationId === change) proxy.resetNextConnection();
        },
        onChange: handlerThrew,
      });
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.code, observed.err).toBe(4);
      expect(observed.changed).not.toContain(change);
      expect(JSON.parse(last)).toMatchObject({
        result: { kind: 'command-failed', code: 'ECONNRESET' },
      });
      expect(observed.err).toContain('The request was not sent, so it changed nothing.');
      expect(observed.err).not.toContain('may still complete');
    },
    60_000,
  );

  it.each(faultCallers)(
    '%s reports a lookup of its first change whose connection broke before the daemon answered as a connection failure that sent no request and changed nothing, and exits 4',
    async (command) => {
      const { argv, change, reads } = callerRow(command);
      const observed = await runFirstChange({
        argv,
        reads,
        onDescribe: (operationId, proxy) => {
          if (operationId === change) proxy.breakLatest('broken-record');
        },
        onChange: handlerThrew,
      });

      expect(observed.code, observed.err).toBe(4);
      expect(observed.changed).not.toContain(change);
      expect(observed.out).not.toContain('outcome-unknown');
      expect(observed.err).toContain(
        'Stendar could not look up this step before sending it, so the request was not sent, and it changed nothing.',
      );
    },
    60_000,
  );

  it('recover reports a connection reset before its recover request was sent as a connection failure that changed nothing, and exits 4', async () => {
    const { argv, change, reads } = callerRow('recover');
    const observed = await runFirstChange({
      argv,
      reads,
      onRecoveryBegin: (proxy) => {
        proxy.resetNextConnection();
      },
      onChange: handlerThrew,
    });
    const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

    expect(observed.code, observed.err).toBe(4);
    expect(observed.changed).not.toContain(change);
    expect(JSON.parse(last)).toMatchObject({
      result: { kind: 'command-failed', code: 'ECONNRESET' },
    });
    expect(observed.err).toContain('The request was not sent, so it changed nothing.');
    expect(observed.err).not.toContain('outcome-unknown');
  }, 60_000);

  it.each(
    changes.filter(
      (row) =>
        row.change !== undefined &&
        ![...recoveryCeremonies, 'identity.owner.select'].some(
          (ceremony) => ceremony === row.change,
        ),
    ),
  )(
    '$command reports a failed lookup of its first change before sending it as a failure that changed nothing, never as an outcome-unknown change',
    async ({ command, argv, change, reads }) => {
      const observed = await runFirstChange({
        argv,
        reads,
        onDescribe: (operationId) => {
          if (operationId === change) throw new Error('fixture describe failed');
        },
        onChange: handlerThrew,
      });
      const changedEarlier = commandsThatBeginADecisionFirst.includes(command);

      expect(observed.changed).not.toContain(change);
      expect(observed.code, observed.err).toBe(3);
      expect(observed.err).toContain(
        `Stendar could not look up this step before sending it, so the request was not sent, and ${changedEarlier ? 'this step changed nothing' : 'it changed nothing'}.`,
      );
      expect(observed.out).not.toContain('outcome-unknown');
      expect(observed.err).not.toContain('may still complete');
    },
    60_000,
  );

  const controlChangeCreated = {
    kind: 'accepted',
    sameTerms: null,
    request: visibleRequest.request,
  };
  const afterFirstChange: Readonly<
    Record<string, { readonly answers: Readonly<Record<string, unknown>>; readonly made: string }>
  > = {
    'credential issue': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'emergency authority': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'standing-authorizations request': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'policy request': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'valuation parity request-on': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'mcp setup': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'mcp remote add': {
      answers: { 'authority.control-change.create': controlChangeCreated },
      made: decidedRequest,
    },
    'connections add coinbase': {
      answers: { 'connections.enrollment-request.create': enrollmentCreated },
      made: enrollmentRequest,
    },
    'connections fulfill': {
      answers: { 'connections.enrollment-request.claim': enrollmentClaimed },
      made: enrollmentRequest,
    },
  };
  const laterChangeFaults = [
    {
      fault: 'a failed lookup',
      fail: (): void => {
        throw new Error('fixture describe failed');
      },
    },
    {
      fault: 'a connection reset before it was sent',
      fail: (proxy: FaultingProxy): void => {
        proxy.resetNextConnection();
      },
    },
  ] as const;

  const createsOnly: readonly string[] = ['capability-controls request'];

  it('names the record that the first change makes for every command that creates a request and then sends another change', () => {
    expect(
      changes
        .filter((row) => row.change === 'authority.control-change.create')
        .map((row) => row.command)
        .filter(
          (command) => afterFirstChange[command] === undefined && !createsOnly.includes(command),
        ),
    ).toEqual([]);
  });

  it.each(
    Object.entries(afterFirstChange).flatMap(([command, later]) =>
      laterChangeFaults.map((fault) => ({ command, ...later, ...fault })),
    ),
  )(
    '$command reports $fault of the change after its answered first change by naming $made, never as a command that changed nothing or an outcome-unknown change',
    async ({ command, answers, made, fail }) => {
      const { argv, reads, change } = registryRow(command);
      let answered = false;
      const observed = await runFirstChange({
        argv,
        reads,
        answerChange: (operationId) => {
          const answer = answers[operationId];
          if (answer !== undefined) answered = true;
          return answer;
        },
        onDescribe: (_operationId, proxy) => {
          if (answered) fail(proxy);
        },
        onChange: handlerThrew,
      });

      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.changed, observed.err).toEqual([change]);
      expect(observed.code, observed.err).toBeGreaterThan(0);
      expect(observed.code, observed.err).not.toBe(6);
      expect(observed.out).not.toContain('outcome-unknown');
      expect(JSON.parse(last)).toMatchObject({
        result: { kind: 'command-failed', requestId: made },
      });
      expect(observed.err).toMatch(
        new RegExp(`stendar (requests show|connections fulfill) ${made}`, 'u'),
      );
      expect(observed.err).not.toContain('it changed nothing');
      expect(observed.err).not.toContain('sent no accept');
      expect(observed.err).not.toContain('curated command failed');
      expectNoRerunAdvice(observed.err, undefined);
    },
    60_000,
  );

  it.each(
    faultCallers
      .filter((command) => command !== 'messaging telegram disconnect')
      .flatMap((command) => sentFaults.map((fault) => ({ command, ...fault }))),
  )(
    '$command reports $fault on its first change as outcome-unknown that may still complete, with no rerun advice, and exits 6',
    async ({ command, code, statement, fail }) => {
      const { argv, change, reads, requestId, rerunByDesign, told } = callerRow(command);
      const observed = await runFirstChange({
        argv,
        reads,
        onChange: (_operationId, proxy) => fail(proxy),
      });
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.changed[0], observed.err).toBe(change);
      expect(observed.code, observed.err).toBe(6);
      expect(JSON.parse(last)).toMatchObject({
        result: {
          kind: 'outcome-unknown',
          code,
          operationId: change,
          ...(requestId === undefined ? {} : { requestId }),
        },
      });
      expect(observed.err).toContain(statement(change));
      if (told !== undefined) expect(observed.err).toContain(told);
      expectNoRerunAdvice(observed.err, rerunByDesign);
    },
    60_000,
  );

  it('invoke of a read reports a connection that breaks after the read ran as a lost connection with no outcome-unknown, and exits 4', async () => {
    const read = publishedOperation('authority.policy.read').contract;
    const observed = await runFirstChange({
      argv: async () => [
        'invoke',
        read.operationId,
        '--input',
        '{}',
        '--contract-version',
        String(read.contractVersion),
        '--input-digest',
        read.inputDigest,
        '--output-digest',
        read.outputDigest,
        '--contract-digest',
        read.contractDigest,
        '--login',
      ],
      reads: { [read.operationId]: {} },
      readFor: (operationId, _changed, proxy) => {
        if (operationId !== read.operationId) return undefined;
        proxy.breakLatest('broken-record');
        throw new Error('fixture read ran, and its connection then broke');
      },
      onChange: handlerThrew,
    });
    const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

    expect(observed.code, observed.err).toBe(4);
    expect(observed.changed).toEqual([]);
    expect(JSON.parse(last)).toMatchObject({
      result: { kind: 'command-failed', code: matching.stringMatching(/^ERR_SSL_/u) },
    });
    expect(observed.err).toContain('The connection to the daemon was lost before it answered.');
    expect(observed.err).not.toContain('may still complete');
  }, 60_000);

  it.each(sentFaults)(
    'messaging telegram disconnect follows the channel after $fault and reports the disconnect that took effect, and exits 0',
    async ({ fail }) => {
      const { argv, change, reads } = callerRow('messaging telegram disconnect');
      const observed = await runFirstChange({
        argv,
        reads,
        readFor: (operationId, changed) =>
          operationId === 'messaging.channels.read' && changed.includes(change)
            ? disconnectedTelegram
            : undefined,
        onChange: (_operationId, proxy) => fail(proxy),
      });
      const last = observed.out.trimEnd().split('\n').at(-1) ?? '';

      expect(observed.changed).toEqual([change]);
      expect(observed.code, observed.err).toBe(0);
      expect(JSON.parse(last)).toMatchObject({ kind: 'disconnected' });
    },
    60_000,
  );
});
