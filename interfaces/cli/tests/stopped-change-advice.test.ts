import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { createTlsLocalIpcClientProtocolListener } from '../../../apps/local-runtime/src/adapters/client-protocol-listener.js';
import { runIntegrationArgv } from '../src/integration/index.js';
import {
  digest,
  humanSessionFixture,
  layout,
  lifecycle,
  listenerOptions,
  secretStdin,
  streams,
  tlsIdentity,
  writeEnrollmentRecord,
  writeTrust,
} from './owned-human-harness.js';
import { repeatAdvice } from '../../../scripts/lint/rerun-advice.ts';

const policyRead = {
  kind: 'policy',
  revision: 1,
  active: true,
  document: { defaultDecision: 'approval_required', rules: [] },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a registered command that a second stop signal cuts off after it sent its first change', () => {
  it("names the command's own check, stendar requests list for policy request, advises no second run, and exits 143", async () => {
    let exited: (code: number) => void = () => undefined;
    const exit = new Promise<number>((resolve) => {
      exited = resolve;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exited(typeof code === 'number' ? code : -1);
      return undefined as never;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const identity = await tlsIdentity();
    const paths = await layout();
    await writeTrust(paths.config, identity);
    await writeEnrollmentRecord(paths.config);
    const human = humanSessionFixture();
    const listener = await createTlsLocalIpcClientProtocolListener({
      ...listenerOptions({
        ...human.options,
        describe: (operationId) => ({
          contract: OperationReferenceSchema.parse({
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId,
            contractVersion: 1,
            inputDigest: digest,
            outputDigest: digest,
            contractDigest: digest,
          }),
          artifact: {
            name: operationId,
            stateEffect: { kind: operationId === 'authority.policy.read' ? 'read' : 'mutation' },
            lifecycle: lifecycle({ kind: 'not-applicable' }),
          },
        }),
        invoke: async (request) => {
          if (request.operation.operationId !== 'authority.policy.read') {
            process.emit('SIGTERM', 'SIGTERM');
            process.emit('SIGINT', 'SIGINT');
            await exit;
          }
          return {
            revision: 'normalized-invocation-result.v1',
            kind: 'normalized-result',
            output: policyRead,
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
    const policy = join(paths.root, 'policy.json');
    writeFileSync(policy, JSON.stringify({ defaultDecision: 'approval_required', rules: [] }), {
      mode: 0o600,
    });
    const captured = streams();
    try {
      await runIntegrationArgv(['policy', 'request', '--file', policy, '--automation'], {
        stdin: secretStdin('human-passphrase\n'),
        stdout: captured.stdout,
        stderr: captured.stderr,
        env: paths.env,
        platform: 'linux',
        stdinIsTTY: false,
        setExitCode: () => undefined,
      });
    } finally {
      await listener.close();
      await rm(paths.root, { recursive: true, force: true });
    }
    const { err } = captured.text();

    expect(await exit).toBe(143);
    expect(err).toContain('Check with: stendar requests list.');
    expect(repeatAdvice(err)).toEqual([]);
  });
});

const requestId = `ccr_${'1'.repeat(32)}`;
const enrollmentId = `cer_${'f'.repeat(32)}`;
const credentialId = `ncr_${'7'.repeat(32)}`;

const contractFor = (operationId: string) =>
  OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId,
    contractVersion: 1,
    inputDigest: digest,
    outputDigest: digest,
    contractDigest: digest,
  });

const answers: Readonly<Record<string, unknown>> = {
  'authority.control-change.create': {
    kind: 'accepted',
    request: {
      id: requestId,
      state: 'pending',
      recordVersion: 1,
      revisionDigest: digest,
      decisionEpoch: 1,
      proposal: { kind: 'issue_credential' },
      assignment: { version: 1, assignedHumanId: 'human_test', humanAuthorityEpoch: 1 },
    },
  },
  'authority.decision.begin': {
    kind: 'begun',
    challengeId: `hch_${'12'.repeat(16)}`,
    challenge: randomBytes(32).toString('base64url'),
    prompt: { requestVersion: 1, revisionDigest: digest, route: { assignmentVersion: 1 } },
  },
  'authority.decision.accept': { kind: 'decided', credentialId },
  'connections.enrollment-request.create': {
    kind: 'accepted',
    request: { requestId: enrollmentId },
  },
};

type Ending = 'stopped' | 'lost';

const runUntil = async (input: {
  readonly argv: (root: string, opened: number[]) => readonly string[];
  readonly step: string;
  readonly ending: Ending;
}) => {
  vi.resetModules();
  const { runIntegrationArgv: runArgv } = await import('../src/integration/index.js');
  let exited: (code: number) => void = () => undefined;
  const exit = new Promise<number>((resolve) => {
    exited = resolve;
  });
  const exits: number[] = [];
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    const status = typeof code === 'number' ? code : -1;
    exits.push(status);
    exited(status);
    return undefined as never;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const identity = await tlsIdentity();
  const paths = await layout();
  await writeTrust(paths.config, identity);
  await writeEnrollmentRecord(paths.config);
  const human = humanSessionFixture();
  const opened: number[] = [];
  const listener = await createTlsLocalIpcClientProtocolListener({
    ...listenerOptions({
      ...human.options,
      describe: (operationId) => ({
        contract: contractFor(operationId),
        artifact: {
          name: operationId,
          stateEffect: { kind: 'mutation' },
          lifecycle: lifecycle({ kind: 'not-applicable' }),
        },
      }),
      invoke: async (request) => {
        const operationId = request.operation.operationId;
        if (operationId === input.step) {
          if (input.ending === 'lost') throw new Error('fixture handler failed after it ran');
          process.emit('SIGTERM', 'SIGTERM');
          process.emit('SIGINT', 'SIGINT');
          await exit;
        }
        return {
          revision: 'normalized-invocation-result.v1',
          kind: 'normalized-result',
          output: answers[operationId] ?? { kind: 'unknown' },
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
  const captured = streams();
  let code: number | undefined;
  try {
    await runArgv([...input.argv(paths.root, opened), '--automation'], {
      stdin: secretStdin('human-passphrase\n'),
      stdout: captured.stdout,
      stderr: captured.stderr,
      env: paths.env,
      platform: 'linux',
      stdinIsTTY: false,
      setExitCode: (next) => {
        code = next;
      },
    });
  } finally {
    for (const descriptor of opened) closeSync(descriptor);
    await listener.close();
    await rm(paths.root, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
  return { ...captured.text(), code: input.ending === 'stopped' ? exits[0] : code };
};

const uncertainLead = /^.*?, so the change (?:may still complete|may have taken effect)\. /mu;

const adviceOf = (stderr: string): readonly string[] =>
  stderr
    .split('\n')
    .filter((line) => uncertainLead.test(line))
    .map((line) => line.replace(uncertainLead, ''));

const resultRequestIds = (stdout: string): readonly unknown[] =>
  stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line))
    .flatMap((line) =>
      typeof line === 'object' &&
      line !== null &&
      'result' in line &&
      typeof line.result === 'object' &&
      line.result !== null &&
      'kind' in line.result &&
      line.result.kind === 'outcome-unknown'
        ? ['requestId' in line.result ? line.result.requestId : undefined]
        : [],
    );

const credentialIssue = (root: string, opened: number[]) => {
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
};

const connectionsAdd = (root: string, opened: number[]) => {
  const key = join(root, 'coinbase-key.pem');
  writeFileSync(
    key,
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'sec1', format: 'pem' })
      .toString(),
    { mode: 0o600 },
  );
  const descriptor = openSync(key, 'r');
  opened.push(descriptor);
  return [
    'connections',
    'add',
    'coinbase',
    '--key-name',
    'organizations/org-1/apiKeys/key-1',
    '--key-fd',
    String(descriptor),
  ];
};

describe('a registered command that a second stop signal cuts off at a later change step', () => {
  it.each([
    {
      command: 'credential issue',
      argv: credentialIssue,
      step: 'authority.decision.accept',
      names: requestId,
    },
    {
      command: 'mcp setup',
      argv: () => ['mcp', 'setup', 'claude-code'],
      step: 'authority.decision.accept',
      names: requestId,
    },
    {
      command: 'connections add coinbase',
      argv: connectionsAdd,
      step: 'connections.enrollment-request.claim',
      names: enrollmentId,
    },
    {
      command: 'connections decline',
      argv: () => ['connections', 'decline', enrollmentId],
      step: 'connections.enrollment-request.decline',
      names: enrollmentId,
    },
  ])(
    '$command at $step gives, once, the same advice as a lost answer at that step, naming $names, and exits 143',
    async ({ argv, step, names }) => {
      const lost = await runUntil({ argv, step, ending: 'lost' });
      const stopped = await runUntil({ argv, step, ending: 'stopped' });

      expect(adviceOf(lost.err)).toHaveLength(1);
      expect(adviceOf(lost.err)[0]).toContain(names);
      expect({
        code: stopped.code,
        advice: adviceOf(stopped.err),
        requestId: resultRequestIds(stopped.out),
      }).toEqual({
        code: 143,
        advice: adviceOf(lost.err),
        requestId: resultRequestIds(lost.out),
      });
    },
  );

  it.each([
    { command: 'credential issue', argv: credentialIssue },
    { command: 'mcp setup', argv: () => ['mcp', 'setup', 'claude-code'] },
  ])(
    '$command stopped while it reveals the issued secret names that credential once, says its secret cannot be shown again, tells how to revoke it, and exits 143',
    async ({ argv }) => {
      const stopped = await runUntil({
        argv,
        step: 'authority.issuance-secret.reveal',
        ending: 'stopped',
      });

      expect({ code: stopped.code, advice: adviceOf(stopped.err) }).toEqual({
        code: 143,
        advice: [
          `This command was issued credential ${credentialId}, and it may have stopped before it delivered that credential's secret, which cannot be shown again. If the secret is not where this command delivers it, revoke the credential with: stendar credential revoke ${credentialId}.`,
        ],
      });
    },
  );
});
