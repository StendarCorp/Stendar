import { writeFileSync } from 'node:fs';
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
