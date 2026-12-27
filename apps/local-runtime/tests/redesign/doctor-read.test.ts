import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, type Clock } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import {
  ENROLLMENT_PERSISTENCE_DEFINITIONS,
  consumeEnrollmentAttempt,
  createEnrollmentService,
  enrollmentAttemptId,
} from '@stendar/control/identity/enrollment/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  applyMigrationSequence,
  defineMigrationSequence,
  installationId,
  installationIdentityStagingId,
  type MigrationDefinition,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  commitAdmissionEpoch,
  makeLifecyclePersistence,
  markInstallationIdentityGenerationPublished,
  stageInstallationIdentityGeneration,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { makeDoctorPartSources } from '../../src/composition/daemon.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
} from './composition-harness.js';
import { agentClient, createIssuance, issueAgent } from './exchange-lifecycle-flow.js';

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-30T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const directories: string[] = [];

afterEach(async () => {
  await cleanupCompositionHarness();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const finalLine =
  'Some parts are visible only to a human. A human runs `stendar doctor` to see them.';

const outputOf = (result: unknown): Readonly<Record<string, unknown>> => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  const output = recordOf(recordOf(result)?.output);
  if (output === undefined)
    throw new Error(`doctor.read returned no output ${JSON.stringify(result)}`);
  return output;
};

const partsOf = (result: unknown) => {
  const parts = outputOf(result).parts;
  if (!Array.isArray(parts)) throw new Error('doctor.read returned no parts');
  return parts.map((part) => recordOf(part) ?? {});
};

const startSkewableDaemon = async () => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let skew = 0;
  const elapsed = () => Math.round(performance.now()) - startMonotonic;
  const clock: Clock.Clock = Effect.runSync(Effect.scoped(TestClock.make()));
  const daemon = await startInProcessDaemon({
    layout: temporaryLayout(),
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed() + skew,
        monotonicNow: () => startMonotonic + elapsed(),
      },
      clock,
    },
  });
  return {
    daemon,
    skewWallClock: (milliseconds: number) => {
      skew += milliseconds;
    },
  };
};

describe('doctor.read on the composed daemon', () => {
  it('lists doctor.read to an agent whose credential holds only an unrelated scope and answers it with the agent view', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'doctor-unscoped', ['audit:read']);

    const capabilities = await agentClient(daemon, agent.credentialSecret).capabilities();
    expect(
      capabilities.operations.find((operation) => operation.operationId === 'doctor.read'),
    ).toMatchObject({ availability: 'available' });
    const output = outputOf(await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {}));
    expect(output.view).toBe('agent');
    expect(output.finalLine).toBe(finalLine);
  }, 120_000);

  it('reports a missing global route and leaves an unrouted request out of my decisions', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'decline');
    const created = await createIssuance(daemon, human, 'no-route', ['audit:read']);
    expect(created).toMatchObject({ output: { request: { assignment: null, state: 'pending' } } });
    const parts = partsOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'doctor.read',
        {},
        'doctor-missing',
      ),
    );
    expect(parts.filter((part) => part.kind === 'approval_route')).toEqual([
      {
        kind: 'approval_route',
        state: 'missing',
        cause: 'route_missing',
        needsAction: true,
        step: 'Run `stendar routes set global --primary self`. ' + secretText,
      },
    ]);
    expect(parts.some((part) => part.cause === 'control_changes_waiting')).toBe(false);
  }, 120_000);

  it('counts assigned changes until decided and hides the count and route from an agent', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'waiting-reader', ['actions:read']);
    const report = async (label: string) =>
      partsOf(
        await invokeOperation(daemon, human.privateKey, human.session, 'doctor.read', {}, label),
      );
    const first = await createIssuance(daemon, human, 'request-one', ['audit:read']);
    const second = await createIssuance(daemon, human, 'request-two', ['audit:read']);
    const waiting = (count: number) => ({
      kind: 'pending_requests',
      state: 'waiting',
      cause: 'control_changes_waiting',
      needsAction: false,
      count,
      step: 'Run `stendar requests list`.',
    });
    const before = await report('doctor-two');
    expect(before).toContainEqual(waiting(2));
    expect(before.filter((part) => part.kind === 'approval_route')).toEqual([
      {
        kind: 'approval_route',
        state: 'set',
        cause: 'route_set',
        needsAction: false,
      },
    ]);
    const agentParts = partsOf(
      await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {}),
    );
    expect(
      agentParts.filter(
        (part) => part.kind === 'approval_route' || part.kind === 'pending_requests',
      ),
    ).toEqual([]);
    await decideControlChange(daemon, human, first, 'accepted', 'request-one');
    expect(await report('doctor-one')).toContainEqual(waiting(1));
    await decideControlChange(daemon, human, second, 'rejected', 'request-two');
    expect(
      (await report('doctor-none')).some((part) => part.cause === 'control_changes_waiting'),
    ).toBe(false);
  }, 120_000);

  it("gives the enrolled human's session the human view with trusted clock, enrolled, and each capability family's state", async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');

    const result = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'doctor.read',
      {},
      'doctor-human',
    );
    expect(outputOf(result).view).toBe('human');
    expect(Object.hasOwn(outputOf(result), 'finalLine')).toBe(false);
    const parts = partsOf(result);
    expect(parts).toContainEqual({
      kind: 'clock',
      state: 'trusted',
      cause: 'clock_trusted',
      needsAction: false,
    });
    expect(parts).toContainEqual({
      kind: 'enrollment',
      state: 'initialized',
      cause: 'enrolled',
      needsAction: false,
    });
    expect(parts).toContainEqual({
      kind: 'capability_family',
      subjectId: 'wallets',
      state: 'unavailable',
      cause: 'family_unavailable',
      needsAction: false,
    });
  }, 120_000);

  it('collapses the active capability families into one counted part that matches lifecycle.status and keeps one part for each unavailable family', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const status = outputOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'lifecycle.status',
        {},
        'doctor-families-status',
      ),
    );
    const families = Array.isArray(status.families)
      ? status.families.map((family) => recordOf(family) ?? {})
      : [];
    const active = families.filter((family) => family.status === 'active');
    const unavailable = families.filter((family) => family.status === 'unavailable');
    expect(active.length).toBeGreaterThan(1);
    expect(unavailable.length).toBeGreaterThan(0);

    const familyParts = partsOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'doctor.read',
        {},
        'doctor-families',
      ),
    ).filter((part) => part.kind === 'capability_family');

    expect(familyParts.filter((part) => part.cause === 'family_active')).toEqual([
      {
        kind: 'capability_family',
        state: 'active',
        cause: 'family_active',
        needsAction: false,
        count: active.length,
      },
    ]);
    expect(
      familyParts
        .filter((part) => part.cause === 'family_unavailable')
        .map((part) => part.subjectId)
        .toSorted(),
    ).toEqual(unavailable.map((family) => family.family).toSorted());
  }, 120_000);

  it('reports clock_stabilizing with its wait step to an agent after the wall clock jumps ahead of the monotonic clock', async () => {
    const { daemon, skewWallClock } = await startSkewableDaemon();
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'doctor-stabilizing', ['audit:read']);

    skewWallClock(5_000);

    const parts = partsOf(await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {}));
    expect(parts.find((part) => part.kind === 'clock')).toEqual({
      kind: 'clock',
      state: 'clock_uncertain',
      cause: 'clock_stabilizing',
      needsAction: false,
      step: 'Wait about one minute.',
    });
  }, 120_000);

  it('reports clock_behind as needing action to an agent after the wall clock moves behind its last trusted time', async () => {
    const { daemon, skewWallClock } = await startSkewableDaemon();
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'doctor-behind', ['audit:read']);

    skewWallClock(-5_000);

    const parts = partsOf(await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {}));
    expect(parts.find((part) => part.kind === 'clock')).toEqual({
      kind: 'clock',
      state: 'clock_uncertain',
      cause: 'clock_behind',
      needsAction: true,
      step: 'Correct the host clock.',
    });
  }, 120_000);
});

const withEnrollmentOwner = async (
  arrange: (owner: {
    readonly service: ReturnType<typeof createEnrollmentService>;
    readonly write: (run: (context: TransactionContext) => void) => Promise<void>;
    readonly access: Parameters<typeof consumeEnrollmentAttempt>[1]['access'];
  }) => Promise<void>,
) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-doctor-enrollment-'));
  directories.push(directory);
  const databasePath = path.join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
  );
  const wall = Date.now();
  const epoch = monotonicEpoch('doctor-enrollment-epoch');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(epoch),
    monotonicNow: () => Effect.succeed(wall),
    wallClockNow: () => Effect.succeed(wall),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: wall,
        monotonicMilliseconds: wall,
        monotonicEpoch: epoch,
        status: 'trusted',
        lastTrustedWallClockMilliseconds: wall,
      }),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (opened.kind !== 'healthy') throw new Error('product database is damaged');
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            opened.readTransaction(context).queryRows(sql, parameters),
          queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            opened.readTransaction(context).queryValue(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            opened.writeTransaction(context).execute(sql, parameters),
        };
        const write = (run: (context: TransactionContext) => void) =>
          Effect.runPromise(opened.write((context) => Effect.sync(() => run(context))));
        const sequence = defineMigrationSequence(
          [
            ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
            ...IDENTITY_PERSISTENCE_DEFINITIONS,
            ...ENROLLMENT_PERSISTENCE_DEFINITIONS,
          ].map(
            (definition, index): MigrationDefinition => ({
              kind: 'transactional',
              id: `doctor-enrollment-${String(index + 1)}`,
              compatibilityClass: 'backward_compatible',
              semantics: 'doctor-enrollment-v1',
              definition: { createStatement: definition.createStatement },
              apply: (context) =>
                Effect.try({
                  try: () => access.execute(context, definition.createStatement),
                  catch: (cause) =>
                    new StorageTransactionError({ kind: 'operation-failed', cause }),
                }),
            }),
          ),
        );
        yield* applyMigrationSequence({
          resource: opened,
          persistence: makeLifecyclePersistence({ read: opened.read, access }),
          sequence,
          authorization: {
            rules: [null, ...sequence.heads].map((sourceHead, index) => ({
              sourceHead,
              targetHeads: sequence.heads.slice(index),
              compatibilityClasses: ['backward_compatible'],
              semantics: sequence.units.slice(index).map((unit) => unit.semantics),
            })),
          },
        });
        yield* Effect.promise(() =>
          write((context) => {
            commitAdmissionEpoch(context, {
              access,
              instanceId: 'doctor-enrollment',
              recordedAt: new Date(wall).toISOString(),
            });
            stageInstallationIdentityGeneration(context, {
              access,
              generation: {
                generation: 1,
                installationId: installationId('installation-doctor'),
                stagingId: installationIdentityStagingId('staging-doctor'),
                certificatePem: 'certificate',
                publicKeyFingerprint: 'fingerprint',
                notBefore: new Date(wall - 1_000).toISOString(),
                notAfter: new Date(wall + 86_400_000).toISOString(),
                state: 'staged',
              },
            });
            markInstallationIdentityGenerationPublished(context, { access, generation: 1 });
          }),
        );
        const service = createEnrollmentService({
          resource: opened,
          access,
          derivation: {
            derive: () =>
              Effect.succeed({ kind: 'derived' as const, verifier: new Uint8Array(32) }),
          },
          clock,
          admission: yield* acquireAuthenticationAdmissionController(),
        });
        yield* Effect.promise(() => arrange({ service, write, access }));
        const registry = makeOperationRegistry([
          makeDoctorReadOperation({
            clock,
            sources: makeDoctorPartSources({
              systemInstall: false,
              readAgentCardApprovals: () => Effect.succeed({ kind: 'listed' as const, agents: [] }),
              readEnrollmentState: () => service.readState(),
              readOwnership: () => Effect.succeed({ kind: 'not-enrolled' as const }),
              activations: [],
              readCurrentConnections: () => Effect.succeed([]),
              countWaitingConnectionRequests: () => Effect.succeed(0),
              readMessagingChannels: () => Effect.succeed([]),
              readRelayStatus: () =>
                Effect.succeed({ kind: 'status', relay: { state: 'disabled' }, phones: [] }),
              readEmergencyStops: () => Effect.succeed({ restrictions: [], unreadableScopes: [] }),
              readClosedLimits: () => Effect.succeed(null),
              countAwaitingReconciliation: () => Effect.succeed(0),
              countWaitingForHuman: () => Effect.succeed(0),
              readRoutes: () => Effect.succeed([]),
              readRestartHold: () => Effect.succeed({ held: false }),
            }),
          }),
        ] as readonly OperationDefinition[]);
        const operation = registry.snapshot.operations.find(
          (entry) => entry.operationId === 'doctor.read',
        );
        if (operation === undefined) throw new Error('doctor.read is not registered');
        const result = yield* makeOperationDispatcher({
          disclosureProfiles: { 'doctor.read.view': (output) => output },
          registry,
        }).dispatch({
          input: {},
          operation: OperationReferenceSchema.parse({
            contractDigest: operation.contractDigest,
            contractVersion: operation.contractVersion,
            inputDigest: operation.inputDigest,
            kind: 'operation-reference',
            operationId: operation.operationId,
            outputDigest: operation.outputDigest,
            revision: 'operation-reference.v1',
          }),
          principal: humanPrincipal,
          trace: TraceCorrelationSchema.parse({
            kind: 'trace-correlation',
            requestId: 'request_doctor_enrollment',
            revision: 'trace-correlation.v1',
            traceId: 'trace_doctor_enrollment',
          }),
        });
        return partsOf(result).find((part) => part.kind === 'enrollment');
      }),
    ),
  );
};

const admitClient = async (service: ReturnType<typeof createEnrollmentService>) => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const admitted = await Effect.runPromise(service.admit({ clientPublicKey: new Uint8Array(raw) }));
  if (admitted.kind !== 'admitted') throw new Error(`admission was ${JSON.stringify(admitted)}`);
  return admitted;
};

describe('doctor enrollment part from the enrollment owner', () => {
  it('reports enrollment_uninitialized with the stop-then-setup step and secret text before any admission', async () => {
    expect(await withEnrollmentOwner(async () => undefined)).toEqual({
      kind: 'enrollment',
      state: 'uninitialized',
      cause: 'enrollment_uninitialized',
      needsAction: true,
      step: `Run \`stendar daemon stop\`, then \`stendar setup\`. ${secretText}`,
    });
  });

  it('reports enrollment_pending with the finish-setup step and secret text while an admitted attempt waits', async () => {
    expect(
      await withEnrollmentOwner(async ({ service }) => {
        await admitClient(service);
      }),
    ).toEqual({
      kind: 'enrollment',
      state: 'enrollment_pending',
      cause: 'enrollment_pending',
      needsAction: true,
      step: `Finish \`stendar setup\`. ${secretText}`,
    });
  });

  it('reports enrollment_recovery_required with the recover step and secret text once an attempt is consumed with no human enrolled', async () => {
    expect(
      await withEnrollmentOwner(async ({ service, write, access }) => {
        const admitted = await admitClient(service);
        const attemptId = enrollmentAttemptId(admitted.attemptId);
        await write((context) =>
          consumeEnrollmentAttempt(context, {
            access,
            attemptId,
            version: 1,
            receipt: {
              kind: 'enrolled',
              attemptId,
              humanId: 'human_01',
              workspaceId: 'default',
              grantId: 'grant_01',
              route: { kind: 'declined' },
              recoveryCodes: { kind: 'declined' },
              profileId: 'profile_01',
              chainPositionGroup: attemptId,
            },
          }),
        );
      }),
    ).toEqual({
      kind: 'enrollment',
      state: 'recovery_required',
      cause: 'enrollment_recovery_required',
      needsAction: true,
      step: `Run \`stendar recover\`. ${secretText}`,
    });
  });
});
