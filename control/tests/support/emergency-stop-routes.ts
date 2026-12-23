import { Effect } from 'effect';
import type { ActionClaim } from '@stendar/control/actions';
import type { ActionRow } from '@stendar/control/actions/assembly';
import { configureSelfStop } from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  MessagingChannelIdSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayCredentialHandleSchema,
} from '@stendar/control/authority/messaging';
import {
  createPairedPhoneChannel,
  MESSAGING_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/messaging/assembly';
import {
  makeEmergencyStop,
  type EmergencyStopResult,
} from '@stendar/control/coordination/emergency-stop';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  recordTrustedCheckpoint,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  agent,
  claimScheduled,
  createStandingGrant,
  dependencies,
  globalScope,
  grantHumanResume,
  grantHumanStop,
  human,
  installGlobalRoute,
  iso,
  operationContractDigest,
  otherAgent,
  pendingAction,
  propose,
  scheduledAction,
  selfScope,
  startWorker,
  stopInput,
  venueA,
  venueB,
} from './emergency-stop-fixtures.js';
import { ownerGrant } from './owner-decision.js';

const channelId = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);
const connector = (bindingId: string): EmergencyScope => ({ kind: 'connector', bindingId });

export const SEEDED_ACTIONS = ['claimed', 'proposed', 'pending', 'pendingOfAgent2'] as const;

type SeededAction = (typeof SEEDED_ACTIONS)[number];

export interface SendOptions {
  readonly writes?: number;
  readonly scope?: EmergencyScope;
}

export interface StopRoute {
  readonly name: string;
  readonly scope: EmergencyScope;
  readonly otherScope: EmergencyScope | null;
  readonly covers: readonly SeededAction[];
  readonly authority: 'emergency_grant' | 'derived_self_stop' | 'paired_phone';
  readonly by: readonly [kind: string, id: string];
  readonly proposer: { readonly principal: typeof agent; readonly bindingId: string };
  readonly send: (
    harness: FinancialHarness,
    key: string,
    options?: SendOptions,
  ) => Promise<EmergencyStopResult>;
}

export interface SeededStops {
  readonly snapshot: Buffer;
  readonly claimed: { readonly action: ActionRow; readonly claim: ActionClaim };
  readonly actionIds: Readonly<Record<SeededAction, string>>;
}

export const stoppingWith = (
  harness: FinancialHarness,
  { writes = Number.POSITIVE_INFINITY }: SendOptions = {},
) => {
  let left = writes;
  return makeEmergencyStop({
    ...dependencies(harness),
    resource: {
      ...harness.resource,
      write: (operation) => {
        left -= 1;
        return left < 0
          ? Effect.fail(
              new StorageTransactionError({
                kind: 'operation-failed',
                cause: new Error('write refused'),
              }),
            )
          : harness.resource.write(operation);
      },
    },
  });
};

const byCaller = (
  route: Omit<StopRoute, 'send'> & { readonly principal: typeof human | typeof agent },
): StopRoute => ({
  ...route,
  send: (harness, key, options) =>
    Effect.runPromise(
      stoppingWith(harness, options).emergencyStop(
        stopInput(route.principal, options?.scope ?? route.scope, key),
      ),
    ),
});

const ofHuman = {
  authority: 'emergency_grant',
  by: ['human', enrolledHuman],
} as const;

const ofAgent1 = {
  covers: ['claimed', 'proposed', 'pending'],
  proposer: { principal: agent, bindingId: venueA },
} as const;

const ofEveryone = { ...ofAgent1, covers: SEEDED_ACTIONS } as const;

export const STOP_ROUTES: readonly StopRoute[] = [
  byCaller({
    ...ofHuman,
    ...ofEveryone,
    name: 'a human stops everything',
    principal: human,
    scope: globalScope,
    otherScope: connector(venueB),
  }),
  {
    ...ofEveryone,
    name: 'a phone stops everything',
    authority: 'paired_phone',
    by: ['human', enrolledHuman],
    scope: globalScope,
    otherScope: null,
    send: (harness, key, options) =>
      Effect.runPromise(
        stoppingWith(harness, options).emergencyStopFromPairedPhone({
          humanId: enrolledHuman,
          messagingChannelId: channelId,
          phoneName: 'Phone',
          idempotencyKey: key,
          callerRequestId: `caller-${key}`,
        }),
      ),
  },
  byCaller({
    ...ofHuman,
    ...ofEveryone,
    name: 'a human stops a workspace',
    principal: human,
    scope: { kind: 'workspace', workspaceId: 'default' },
    otherScope: globalScope,
  }),
  byCaller({
    ...ofHuman,
    ...ofEveryone,
    name: 'a human stops one connector',
    principal: human,
    scope: connector(venueA),
    otherScope: globalScope,
  }),
  byCaller({
    ...ofHuman,
    name: 'a human stops a connector that no action uses',
    principal: human,
    scope: connector(venueB),
    otherScope: globalScope,
    covers: [],
    proposer: { principal: agent, bindingId: venueB },
  }),
  byCaller({
    ...ofHuman,
    ...ofAgent1,
    name: 'a human stops one agent',
    principal: human,
    scope: selfScope('agent-1'),
    otherScope: selfScope('agent-2'),
  }),
  byCaller({
    ...ofAgent1,
    name: 'an agent stops itself',
    authority: 'derived_self_stop',
    by: ['agent', 'agent-1'],
    principal: agent,
    scope: selfScope('agent-1'),
    otherScope: selfScope('agent-2'),
  }),
  byCaller({
    name: 'another agent stops itself',
    authority: 'derived_self_stop',
    by: ['agent', 'agent-2'],
    principal: otherAgent,
    scope: selfScope('agent-2'),
    otherScope: selfScope('agent-1'),
    covers: ['pendingOfAgent2'],
    proposer: { principal: otherAgent, bindingId: venueA },
  }),
];

export const resumeFrom = (harness: FinancialHarness, scope: EmergencyScope, key: string) =>
  Effect.runPromise(
    makeFinancialAuthorityPrograms(dependencies(harness)).resumeScope({
      principal: human,
      scope,
      idempotencyKey: key,
      callerRequestId: `caller-${key}`,
      operationContractDigest,
      grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
    }),
  );

export const preparePeople = async (harness: FinancialHarness): Promise<void> => {
  await grantHumanStop(harness, globalScope);
  await grantHumanResume(harness, globalScope);
  for (const name of ['agent-1', 'agent-2']) await seedAgentInWorkspace(harness, name, 'default');
  await harness.execute(
    "INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), '[]', ?, ?, 1, NULL)",
    [agent.credentialId, agent.principalId, agent.expiresAt, iso(financialStart)],
  );
  await installGlobalRoute(harness);
  await recordTrustedCheckpoint(harness);
  await harness.write((context) => {
    for (const principalId of ['agent-1', 'agent-2']) {
      configureSelfStop(context, {
        access: harness.access,
        humanId: enrolledHuman,
        principalKind: 'agent',
        principalId,
        enabled: true,
        expectedVersion: 0,
        recordedAt: iso(financialStart),
        appendAudit: financialAuditAppender(harness),
      });
    }
    for (const definition of MESSAGING_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, definition.createStatement);
    }
    createPairedPhoneChannel(context, {
      access: harness.access,
      channelId,
      humanId: enrolledHuman,
      name: PairedPhoneNameSchema.parse('Phone'),
      link: {
        phoneKey: PairedPhoneKeySchema.parse(`${'a'.repeat(42)}A`),
        deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
        relayCredentialHandle: RelayCredentialHandleSchema.parse(`rcr_${'c'.repeat(32)}`),
      },
      recordedAt: iso(financialStart),
    });
  });
};

export const seedStops = (
  route: StopRoute,
  { isInterrupted }: { readonly isInterrupted: boolean },
): Promise<SeededStops> =>
  withFinancialDatabase(async (harness) => {
    await preparePeople(harness);
    await route.send(harness, 'lifted');
    const lift = await resumeFrom(harness, route.scope, 'lift');
    if (lift.kind !== 'resumed') throw new Error(`expected a resume ${lift.kind}`);
    const fence = await startWorker(harness);
    const proposed = await propose(harness, agent, 'proposal');
    const action = await scheduledAction(harness, await createStandingGrant(harness));
    const claim = await claimScheduled(harness, fence, action);
    const pending = await pendingAction(harness);
    const pendingOfAgent2 = await pendingAction(harness, { principal: otherAgent });
    if (isInterrupted) await route.send(harness, 'first', { writes: 1 });
    return {
      snapshot: harness.resource.snapshot(),
      claimed: { action, claim },
      actionIds: {
        claimed: action.record.id,
        proposed: proposed.record.id,
        pending: pending.record.id,
        pendingOfAgent2: pendingOfAgent2.record.id,
      },
    };
  });
