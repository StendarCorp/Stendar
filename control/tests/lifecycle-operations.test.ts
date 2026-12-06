import os from 'node:os';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import {
  LIFECYCLE_CAPABILITY_ACTIVATION,
  resolveInstallationLayout,
} from '@stendar/control/lifecycle';
import { makeLifecycleStatusOperation } from '@stendar/control/lifecycle/assembly';

const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: [],
});

const referenceFor = (
  registry: ReturnType<typeof makeOperationRegistry>,
  operationId: string,
): OperationReference => {
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
  if (operation === undefined) throw new Error(`missing operation ${operationId}`);
  return OperationReferenceSchema.parse({
    contractDigest: operation.contractDigest,
    contractVersion: operation.contractVersion,
    inputDigest: operation.inputDigest,
    kind: 'operation-reference',
    operationId: operation.operationId,
    outputDigest: operation.outputDigest,
    revision: 'operation-reference.v1',
  });
};

describe('lifecycle status', () => {
  it('reports the enrollment state the caller supplies', async () => {
    const registry = makeOperationRegistry([
      makeLifecycleStatusOperation({
        activations: LIFECYCLE_CAPABILITY_ACTIVATION,
        occupancyHeld: () => true,
        readClock: () => 'trusted',
        readEnrollment: () => 'recovery_required',
      }),
    ]);
    const result = await Effect.runPromise(
      makeOperationDispatcher({
        capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
        disclosureProfiles: { 'lifecycle.status.summary': (output) => output },
        registry,
      }).dispatch({
        input: {},
        operation: referenceFor(registry, 'lifecycle.status'),
        principal: humanPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_01',
          revision: 'trace-correlation.v1',
          traceId: 'trace_01',
        }),
      }),
    );
    expect(result).toMatchObject({
      kind: 'normalized-result',
      output: { enrollment: 'recovery_required' },
    });
  });

  it('reports initialized enrollment when status readers resolve asynchronously', async () => {
    const registry = makeOperationRegistry([
      makeLifecycleStatusOperation({
        activations: LIFECYCLE_CAPABILITY_ACTIVATION,
        occupancyHeld: () => true,
        readClock: async () => 'trusted' as const,
        readEnrollment: async () => 'initialized' as const,
      }),
    ]);
    const result = await Effect.runPromise(
      makeOperationDispatcher({
        capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
        disclosureProfiles: { 'lifecycle.status.summary': (output) => output },
        registry,
      }).dispatch({
        input: {},
        operation: referenceFor(registry, 'lifecycle.status'),
        principal: humanPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_async_01',
          revision: 'trace-correlation.v1',
          traceId: 'trace_async_01',
        }),
      }),
    );
    expect(result).toMatchObject({
      kind: 'normalized-result',
      output: { clock: 'trusted', enrollment: 'initialized' },
    });
  });

  it('reports activation facts without host identity, paths, or process identifiers', async () => {
    const sentinelPath = '/tmp/stendar-secret-state-directory';
    const sentinelHost = `stendar-host-${os.hostname()}`;
    const sentinelPid = `stendar-pid-${process.pid}`;
    const dependencies = {
      activations: LIFECYCLE_CAPABILITY_ACTIVATION,
      hostname: sentinelHost,
      occupancyHeld: () => true,
      pid: sentinelPid,
      readClock: () => 'clock_uncertain' as const,
      readEnrollment: () => 'uninitialized' as const,
      stateDirectory: sentinelPath,
    };
    const registry = makeOperationRegistry([makeLifecycleStatusOperation(dependencies)]);
    const result = await Effect.runPromise(
      makeOperationDispatcher({
        capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
        disclosureProfiles: { 'lifecycle.status.summary': (output) => output },
        registry,
      }).dispatch({
        input: {},
        operation: referenceFor(registry, 'lifecycle.status'),
        principal: humanPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_01',
          revision: 'trace-correlation.v1',
          traceId: 'trace_01',
        }),
      }),
    );
    expect(result).toMatchObject({
      kind: 'normalized-result',
      output: {
        clock: 'clock_uncertain',
        enrollment: 'uninitialized',
        occupancyHeld: true,
      },
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(sentinelPath);
    expect(encoded).not.toContain(sentinelHost);
    expect(encoded).not.toContain(sentinelPid);
    expect(encoded).not.toContain('stateDirectory');
    const families = (result as { output: { families: ReadonlyArray<{ family: string }> } }).output
      .families;
    expect(families.map((family) => family.family)).toContain('wallets');
    expect(families.map((family) => family.family)).not.toContain('hostname');
  });
});

describe('installation layout socket path', () => {
  const longState = `/home/${'u'.repeat(90)}/state`;
  const uid = String(process.getuid?.());
  const socketPathOf = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined => {
    const layout = resolveInstallationLayout({
      build: 'release',
      platform,
      env: { HOME: '/home/u', ...env },
      systemInstallation: () => false,
      profileRecord: () => ({ kind: 'absent' }),
    });
    return layout.kind === 'located' ? layout.socketPath : undefined;
  };

  it('keeps the socket in the state directory when the path fits', () => {
    expect(socketPathOf('linux', { STENDAR_LOCAL_RUNTIME_STATE_DIR: '/home/u/state' })).toBe(
      '/home/u/state/ipc/runtime.sock',
    );
  });

  it.each([
    { platform: 'linux' as const, limit: 107 },
    { platform: 'darwin' as const, limit: 103 },
  ])(
    'moves a $platform socket past $limit bytes to a per-user, per-installation path under /tmp whatever TMPDIR and XDG_RUNTIME_DIR say',
    ({ platform, limit }) => {
      const socketPath = socketPathOf(platform, { STENDAR_LOCAL_RUNTIME_STATE_DIR: longState });
      expect(socketPath).toMatch(new RegExp(`^/tmp/stendar-${uid}/[0-9a-f]{16}\\.sock$`));
      expect(Buffer.byteLength(socketPath ?? '')).toBeLessThanOrEqual(limit);
      expect(
        socketPathOf(platform, {
          STENDAR_LOCAL_RUNTIME_STATE_DIR: longState,
          TMPDIR: '/var/folders/ab/T/',
          XDG_RUNTIME_DIR: '/run/user/1000',
        }),
      ).toBe(socketPath);
    },
  );

  it('gives each state directory its own fallback socket and ignores a trailing separator', () => {
    const first = socketPathOf('linux', { STENDAR_LOCAL_RUNTIME_STATE_DIR: longState });
    expect(socketPathOf('linux', { STENDAR_LOCAL_RUNTIME_STATE_DIR: `${longState}/` })).toBe(first);
    expect(socketPathOf('linux', { STENDAR_LOCAL_RUNTIME_STATE_DIR: `${longState}2` })).not.toBe(
      first,
    );
  });
});
