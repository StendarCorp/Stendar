import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import { recordFixtureOwner, ownerGrant } from './support/owner-decision.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  createActionRecord,
  storePlan,
} from '@stendar/control/actions/assembly';
import type { AuditRecord } from '@stendar/control/audit';
import { humanId } from '@stendar/control/identity';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  MESSAGING_AUDIT_EVENTS,
  MESSAGING_PERSISTENCE_DEFINITIONS,
  PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  changeMessagingDecisionSettings,
  incrementMessagingRefusedTaps,
  listUnfinishedRelaySecretEffects,
  readMessagingChannel,
  readPairedPhoneChannel,
  readRelaySecretEffect,
  readRelaySettings,
  recordRelaySecretEffectIntent,
} from '@stendar/control/authority/messaging/assembly';
import {
  STENDAR_OPERATED_RELAY_URL,
  MAXIMUM_OPEN_PAIRED_PHONES,
  MessagingDecisionSettingsSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  MessagingSecretEffectIdSchema,
  RelayCredentialHandleSchema,
  RelayUrlSchema,
  type MessagingChannelId,
} from '@stendar/control/authority/messaging';
import {
  PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS,
  insertProposalAssignment,
  recordProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import type { MessagingCoordinationAccess } from '@stendar/control/coordination/messaging-channel';
import {
  makePairedPhonePrograms,
  type PairedPhonePrograms,
} from '@stendar/control/coordination/paired-phone';
import {
  StorageTransactionError,
  monotonicEpoch,
  ResourceUnavailable,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  createProtectedSecretCustodyResource,
  relayCredentialCustody,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { agent } from './support/emergency-stop-fixtures.js';
import { acceptWaitingAction, createStopTables } from './support/stop-check.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const human = humanId('human-1');
const otherHuman = humanId('human-2');
const start = Date.UTC(2026, 10, 23, 12);
const runtimeToken = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 32)).toString(
  'base64url',
);
const admissionSecret = 'relay-shared-secret-for-tests';
const selfHosted = {
  kind: 'user-operated',
  url: RelayUrlSchema.parse('wss://relay.example.test/relay'),
} as const;

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

interface Owner {
  readonly programs: PairedPhonePrograms;
  readonly resource: SqliteTestDatabase;
  readonly access: MessagingCoordinationAccess;
  readonly custodyValues: Map<string, string>;
  readonly failImports: { value: boolean };
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
}

const memoryStore = (
  values: Map<string, string>,
  failImports: { value: boolean },
): ProtectedSecretValueStore => ({
  get: (reference) => Effect.sync(() => values.get(reference) ?? null),
  set: (reference, value) =>
    failImports.value && !reference.endsWith(':index')
      ? Effect.fail(
          new ResourceUnavailable({
            resource: 'protected-secret-custody',
            cause: new Error('injected custody fault'),
          }),
        )
      : Effect.sync(() => {
          values.set(reference, value);
        }),
  remove: (reference) => Effect.sync(() => values.delete(reference)),
});

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('paired-phone-epoch')),
  monotonicNow: () => Effect.succeed(start),
  wallClockNow: () => Effect.succeed(start),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(null),
};

const withOwner = async <A>(operation: (owner: Owner) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-paired-phone-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access: MessagingCoordinationAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...MESSAGING_PERSISTENCE_DEFINITIONS,
              ...PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
              ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS,
              ...ACTIONS_PERSISTENCE_DEFINITIONS,
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            createStopTables(context, access);
            for (const member of [human, otherHuman]) {
              access.execute(
                context,
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
                [member],
              );
            }
            recordFixtureOwner(context, { access, ownerId: human });
          }),
        );
        const custodyValues = new Map<string, string>();
        const failImports = { value: false };
        const custody = createProtectedSecretCustodyResource(
          memoryStore(custodyValues, failImports),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const programs = makePairedPhonePrograms({
          resource,
          access,
          clock,
          custody: relayCredentialCustody(custody),
        });
        return yield* Effect.promise(() =>
          operation({
            programs,
            resource,
            access,
            custodyValues,
            failImports,
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 200 })),
          }),
        );
      }),
    ),
  );
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const phoneKey = (index: number) =>
  PairedPhoneKeySchema.parse(`${String.fromCharCode(65 + index).repeat(42)}A`);
const deviceTokenHash = (index: number) =>
  PairedPhoneDeviceTokenHashSchema.parse(`${String.fromCharCode(97 + index).repeat(42)}A`);

const pair = (owner: Owner, index = 0, who = human) =>
  run(
    owner.programs.storePairedPhone({
      humanId: who,
      grant: ownerGrant(who, 'relay.pairing.start'),
      name: PairedPhoneNameSchema.parse(`Phone ${String(index)}`),
      phoneKey: phoneKey(index),
      deviceTokenHash: deviceTokenHash(index),
      runtimeToken,
    }),
  );

const pairedChannel = async (owner: Owner, index = 0, who = human): Promise<MessagingChannelId> => {
  const paired = await pair(owner, index, who);
  if (paired.kind !== 'paired') throw new Error(`expected a paired phone, got ${paired.kind}`);
  return paired.channel.channelId;
};

const relayHandles = (owner: Owner): string[] =>
  [...owner.custodyValues.keys()].filter((reference) =>
    reference.startsWith('protected-secret-custody:relay-credential:rcr_'),
  );

const unfinishedRelayEffects = (owner: Owner) =>
  run(
    owner.resource.read((context) =>
      Effect.sync(() => listUnfinishedRelaySecretEffects(context, { access: owner.access })),
    ),
  );

const tableRows = (owner: Owner, sql: string) =>
  run(
    owner.resource.read((context) =>
      Effect.sync(() => columnsOf(owner.access.queryRows(context, sql))),
    ),
  );

const material = (title: string, expiresAt = '2026-11-23T12:10:00.000Z') => ({
  revision: 'decision-material.v1',
  effectType: 'exchange-order',
  title,
  lines: [{ label: 'Amount', value: '0.01 BTC', disclosureClass: 'terms' }],
  consequences: 'Coinbase fills a market order.',
  feeExplanation: 'Coinbase charges its taker fee.',
  expiresAt,
});

const assign = (
  owner: Owner,
  input: {
    readonly actionId: string;
    readonly to: typeof human;
    readonly title: string;
    readonly at: string;
    readonly material?: unknown;
  },
) =>
  run(
    owner.resource.write((context: TransactionContext) =>
      Effect.sync(() => {
        acceptWaitingAction(context, owner.access, input.actionId);
        return insertProposalAssignment(context, {
          access: owner.access,
          actionId: input.actionId,
          actionVersion: 1,
          planDigest: 'a'.repeat(64),
          material: input.material ?? material(input.title),
          materialDigest: 'b'.repeat(64),
          route: {
            selectorKey: 'default',
            revision: 1,
            humanId: input.to,
            epoch: 1,
            fallback: { kind: 'none' },
          },
          cause: 'proposal_accepted',
          runtimeInstanceId: 'runtime-paired-phone',
          recordedAt: input.at,
        });
      }),
    ),
  );

const actionId = (digit: string) => `act_${digit.repeat(32)}`;

const waitingAction = (owner: Owner): Promise<string> =>
  run(
    owner.resource.write((context) =>
      Effect.sync(() => {
        const { access } = owner;
        const recordedAt = new Date(start).toISOString();
        const plan = storePlan(context, {
          access,
          plan: {
            principal: { kind: 'agent', id: agent.principalId },
            workspaceId: 'default',
            effectType: 'exchange',
            envelope: {},
            digest: createHash('sha256').update('{}').digest('hex'),
            effectFacts: {
              effectType: 'exchange',
              workspaceId: 'default',
              accountId: 'venue-account-1',
              instrumentIds: ['VTK-USD'],
              side: 'buy',
              executionPosture: 'verification_fixture',
              bindingId: 'verification-venue',
              bindingRevision: 1,
              capabilityDigest: 'b'.repeat(64),
              recoveryStrength: 'conclusive_lookup',
              worstCaseNotional: '100.5',
              count: 1,
            },
            preview: { summary: 'Buy' },
            executionPosture: 'verification_fixture',
            validUntil: '2026-11-23T12:10:00.000Z',
          },
          recordedAt,
        });
        return createActionRecord(context, {
          access,
          plan,
          principal: agent,
          callerRequestId: 'caller-1',
          coverageCutoff: 0,
          acceptedPolicyRevision: 1,
          explanation: null,
          initial: {
            state: 'awaiting_approval',
            terminalCause: null,
            pendingReason: null,
            coverage: { kind: 'human_approval' },
          },
          recordedAt,
        }).record.id;
      }),
    ),
  );

describe('paired phone records', () => {
  it('stores a confirmed phone as a paired-phone channel at notify, holds its relay token only in custody, and audits the pairing without any token', async () => {
    await withOwner(async (owner) => {
      const channelId = await pairedChannel(owner);

      const channel = await run(
        owner.resource.read((context) =>
          Effect.sync(() => readPairedPhoneChannel(context, { access: owner.access, channelId })),
        ),
      );
      expect(channel?.kind).toBe('paired-phone');
      expect(channel?.status).toMatchObject({
        state: 'active',
        settings: { kind: 'notify' },
        passkey: null,
      });
      expect(relayHandles(owner)).toHaveLength(1);
      const stored = JSON.stringify(
        await tableRows(owner, 'SELECT * FROM stendar_authority_messaging_channels'),
      );
      expect(stored).not.toContain(runtimeToken);
      const audit = await owner.auditRecords();
      expect(audit.map((record) => record.eventType)).toEqual([
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.phonePaired,
      ]);
      expect(JSON.stringify(audit)).not.toContain(runtimeToken);
      await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
    });
  });

  it('stores a paired phone as a messaging channel that the channel-scoped messaging records can name', async () => {
    await withOwner(async (owner) => {
      const channelId = await pairedChannel(owner);

      await expect(
        run(
          owner.resource.write((context) =>
            Effect.sync(() => {
              incrementMessagingRefusedTaps(context, {
                access: owner.access,
                channelId,
                reason: 'unknown_reference',
                minuteStartedAt: new Date(start).toISOString(),
              });
            }),
          ),
        ),
      ).resolves.toBeUndefined();
      await expect(
        run(
          owner.resource.read((context) =>
            Effect.sync(() => readMessagingChannel(context, { access: owner.access, channelId })),
          ),
        ),
      ).resolves.toMatchObject({ kind: 'paired-phone', channelId });
    });
  });

  it(`refuses a phone beyond ${String(MAXIMUM_OPEN_PAIRED_PHONES)} open phones and deletes the token it took into custody`, async () => {
    await withOwner(async (owner) => {
      for (let index = 0; index < MAXIMUM_OPEN_PAIRED_PHONES; index += 1)
        await pairedChannel(owner, index);

      await expect(pair(owner, MAXIMUM_OPEN_PAIRED_PHONES)).resolves.toEqual({
        kind: 'too_many_phones',
      });
      expect(relayHandles(owner)).toHaveLength(MAXIMUM_OPEN_PAIRED_PHONES);
    });
  });

  it('answers custody_unavailable and stores no phone when custody refuses the token', async () => {
    await withOwner(async (owner) => {
      owner.failImports.value = true;

      await expect(pair(owner)).resolves.toEqual({ kind: 'custody_unavailable' });
      expect(await tableRows(owner, 'SELECT * FROM stendar_authority_messaging_channels')).toEqual(
        [],
      );
      await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
      expect((await owner.auditRecords()).map((record) => record.eventType)).toEqual([
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.secretEffectAbandoned,
        MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
      ]);
    });
  });

  it.each([
    ['a member who is not the owner', (owner: Owner) => Promise.resolve(owner), otherHuman],
    [
      'the owner after their authority ended',
      async (owner: Owner) => {
        await run(
          owner.resource.write((context) =>
            Effect.sync(() =>
              owner.access.execute(
                context,
                "UPDATE stendar_identity_humans SET authority_state = 'inactive', authority_epoch = authority_epoch + 1 WHERE id = ?",
                [human],
              ),
            ),
          ),
        );
        return owner;
      },
      human,
    ],
    [
      'the owner whose authority changed after the pairing started',
      async (owner: Owner) => {
        await run(
          owner.resource.write((context) =>
            Effect.sync(() =>
              owner.access.execute(
                context,
                'UPDATE stendar_identity_humans SET authority_epoch = authority_epoch + 1 WHERE id = ?',
                [human],
              ),
            ),
          ),
        );
        return owner;
      },
      human,
    ],
  ] as const)(
    'stores no phone for %s when the pairing commits, and removes the relay token it took into custody',
    async (_case, prepare, who) => {
      await withOwner(async (owner) => {
        await prepare(owner);

        const outcome = await pair(owner, 0, who).then(
          (stored) => ({ kind: 'answered' as const, stored }),
          (error: unknown) => ({
            kind: 'refused' as const,
            cause:
              error instanceof StorageTransactionError && error.cause instanceof Error
                ? error.cause.name
                : String(error),
          }),
        );

        expect(outcome).toEqual({
          kind: 'refused',
          cause: 'OwnerGrantWithdrawn',
        });
        expect(
          await tableRows(owner, 'SELECT * FROM stendar_authority_messaging_channels'),
        ).toEqual([]);
        expect(relayHandles(owner)).toEqual([]);
        await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
        expect((await owner.auditRecords()).map((record) => record.eventType)).toEqual([
          MESSAGING_AUDIT_EVENTS.secretEffectIntended,
          MESSAGING_AUDIT_EVENTS.secretEffectAbandoned,
          MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
        ]);
      });
    },
  );

  it("revokes a phone at once: ends its channel, drops its link and passkey, deletes its relay token, and leaves another human's request unknown", async () => {
    await withOwner(async (owner) => {
      const channelId = await pairedChannel(owner);
      await expect(
        run(owner.programs.revokePhone({ humanId: otherHuman, channelId })),
      ).resolves.toEqual({ kind: 'unknown' });

      const revoked = await run(owner.programs.revokePhone({ humanId: human, channelId }));

      expect(revoked).toMatchObject({
        kind: 'changed',
        channel: { status: { state: 'disconnected', end: { kind: 'revoked' } } },
      });
      expect(relayHandles(owner)).toEqual([]);
      await expect(run(owner.programs.readActiveLink({ channelId }))).resolves.toBeNull();
      await expect(run(owner.programs.revokePhone({ humanId: human, channelId }))).resolves.toEqual(
        {
          kind: 'not_active',
        },
      );
      expect((await owner.auditRecords()).map((record) => record.eventType)).toEqual([
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.phonePaired,
        MESSAGING_AUDIT_EVENTS.phoneRevoked,
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
      ]);
      await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
    });
  });

  it('keeps the decision settings of a paired phone in the same channel model as Telegram', async () => {
    await withOwner(async (owner) => {
      const channelId = await pairedChannel(owner);
      const settings = MessagingDecisionSettingsSchema.parse({ kind: 'reject' });

      const changed = await run(
        owner.resource.write((context) =>
          Effect.sync(() => {
            const channel = readPairedPhoneChannel(context, { access: owner.access, channelId });
            if (channel === null) throw new Error('expected the phone');
            return changeMessagingDecisionSettings(context, {
              access: owner.access,
              channel,
              settings,
              recordedAt: '2026-11-23T12:00:01.000Z',
            });
          }),
        ),
      );

      expect(changed.status).toMatchObject({ state: 'active', settings });
    });
  });

  const custodyKey = (handle: string) => `protected-secret-custody:relay-credential:${handle}`;
  const holdInCustody = (owner: Owner, handle: string) => {
    owner.custodyValues.set(
      custodyKey(handle),
      JSON.stringify({
        purpose: 'relay-credential',
        kind: 'opaque_bearer',
        value: 'left behind',
        destination: { kind: 'relay' },
      }),
    );
    const index: unknown = JSON.parse(
      owner.custodyValues.get(custodyKey('index')) ?? '{"handles":[]}',
    );
    const handles: readonly unknown[] =
      typeof index === 'object' &&
      index !== null &&
      'handles' in index &&
      Array.isArray(index.handles)
        ? index.handles
        : [];
    owner.custodyValues.set(custodyKey('index'), JSON.stringify({ handles: [...handles, handle] }));
  };
  const intendAt = (
    owner: Owner,
    input: { readonly digit: string; readonly kind: 'import' | 'delete'; readonly handle: string },
  ) =>
    run(
      owner.resource.write((context) =>
        Effect.sync(
          () =>
            recordRelaySecretEffectIntent(context, {
              access: owner.access,
              secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${input.digit.repeat(32)}`),
              kind: input.kind,
              credentialHandle: RelayCredentialHandleSchema.parse(input.handle),
              channelId: null,
              recordedAt: '2026-11-23T12:00:00.000Z',
            }).secretEffectId,
        ),
      ),
    );

  it('recovers relay tokens that a crash left between an intent and its end, and keeps the token a phone names', async () => {
    await withOwner(async (owner) => {
      await pairedChannel(owner);
      const [kept] = relayHandles(owner);
      const importedBeforeCrash = `rcr_${'e'.repeat(32)}`;
      const revokedBeforeDelete = `rcr_${'f'.repeat(32)}`;
      holdInCustody(owner, importedBeforeCrash);
      holdInCustody(owner, revokedBeforeDelete);
      const imported = await intendAt(owner, {
        digit: 'a',
        kind: 'import',
        handle: importedBeforeCrash,
      });
      const deleted = await intendAt(owner, {
        digit: 'b',
        kind: 'delete',
        handle: revokedBeforeDelete,
      });
      const neverImported = await intendAt(owner, {
        digit: 'c',
        kind: 'import',
        handle: `rcr_${'d'.repeat(32)}`,
      });

      await expect(run(owner.programs.recoverAtStartup())).resolves.toEqual({
        applied: 0,
        removed: 3,
        failed: 0,
      });

      expect(relayHandles(owner)).toEqual([kept]);
      const states = await run(
        owner.resource.read((context) =>
          Effect.sync(() =>
            [imported, deleted, neverImported].map(
              (secretEffectId) =>
                readRelaySecretEffect(context, { access: owner.access, secretEffectId })?.state,
            ),
          ),
        ),
      );
      expect(states).toEqual(['removed', 'removed', 'removed']);
      await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
      await expect(run(owner.programs.recoverAtStartup())).resolves.toEqual({
        applied: 0,
        removed: 0,
        failed: 0,
      });
    });
  });

  it('marks an import intent applied when a committed phone already names its token', async () => {
    await withOwner(async (owner) => {
      await pairedChannel(owner);
      const [named] = relayHandles(owner);
      if (named === undefined) throw new Error('expected the paired phone token');
      const handle = named.slice(named.lastIndexOf(':') + 1);
      await intendAt(owner, { digit: 'a', kind: 'import', handle });

      await expect(run(owner.programs.recoverAtStartup())).resolves.toEqual({
        applied: 1,
        removed: 0,
        failed: 0,
      });
      expect(relayHandles(owner)).toEqual([named]);
    });
  });
});

describe('relay settings', () => {
  it('turns the relay on with the shared secret held only in custody, replaces it on a second enable, and deletes it on disable', async () => {
    await withOwner(async (owner) => {
      await expect(
        run(
          owner.programs.enableRelay({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            endpoint: selfHosted,
            admission: admissionSecret,
          }),
        ),
      ).resolves.toMatchObject({ kind: 'enabled', endpoint: selfHosted });
      const firstHandles = relayHandles(owner);
      expect(firstHandles).toHaveLength(1);
      const settings = await run(owner.programs.readRelaySettings());
      await expect(run(owner.programs.readRelayAdmission(settings))).resolves.toEqual({
        kind: 'held',
        value: admissionSecret,
      });
      const [heldHandle] = firstHandles;
      if (heldHandle === undefined) throw new Error('expected the admission handle');
      const heldValue = owner.custodyValues.get(heldHandle);
      owner.custodyValues.delete(heldHandle);
      await expect(run(owner.programs.readRelayAdmission(settings))).resolves.toEqual({
        kind: 'missing',
      });
      if (heldValue !== undefined) owner.custodyValues.set(heldHandle, heldValue);

      const hosted = {
        kind: 'stendar-operated',
        url: RelayUrlSchema.parse(STENDAR_OPERATED_RELAY_URL),
      } as const;
      await run(
        owner.programs.enableRelay({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          endpoint: hosted,
          admission: 'admission-token-two',
        }),
      );
      expect(relayHandles(owner)).toHaveLength(1);
      expect(relayHandles(owner)).not.toEqual(firstHandles);

      await expect(run(owner.programs.disableRelay({ humanId: human }))).resolves.toMatchObject({
        kind: 'disabled',
      });
      await expect(run(owner.programs.disableRelay({ humanId: human }))).resolves.toEqual({
        kind: 'already_disabled',
      });
      expect(relayHandles(owner)).toEqual([]);
      expect((await run(owner.programs.readRelaySettings())).state).toBe('disabled');

      const storedText = JSON.stringify([
        await tableRows(owner, 'SELECT * FROM stendar_authority_relay_settings'),
        await owner.auditRecords(),
      ]);
      expect(storedText).not.toContain(admissionSecret);
      expect(storedText).not.toContain('admission-token-two');
      await expect(unfinishedRelayEffects(owner)).resolves.toEqual([]);
      expect((await owner.auditRecords()).map((record) => record.eventType)).toEqual([
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.relayEnabled,
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.relayEnabled,
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
        MESSAGING_AUDIT_EVENTS.relayDisabled,
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
      ]);
    });
  });

  it('refuses relay settings rows that break the enabled and disabled shapes', async () => {
    await withOwner(async (owner) => {
      const insert = (values: string) =>
        run(
          owner.resource.write((context) =>
            Effect.sync(() =>
              owner.access.execute(
                context,
                `INSERT INTO stendar_authority_relay_settings (settings_id, state, relay_kind, relay_url, admission_handle, updated_at, version) VALUES ${values}`,
              ),
            ),
          ),
        );

      await expect(
        insert(
          "('relay', 'disabled', 'stendar-operated', 'wss://relay.stendar.com/relay', NULL, '2026-11-23T12:00:00.000Z', 1)",
        ),
      ).rejects.toThrow();
      await expect(
        insert("('relay', 'enabled', NULL, NULL, NULL, '2026-11-23T12:00:00.000Z', 1)"),
      ).rejects.toThrow();
      expect(
        await run(
          owner.resource.read((context) =>
            Effect.sync(() => readRelaySettings(context, { access: owner.access })),
          ),
        ),
      ).toEqual({ state: 'disabled', version: 0 });
    });
  });
});

describe('what a paired phone reads', () => {
  const relayOn = (owner: Owner) =>
    run(
      owner.programs.enableRelay({
        grant: ownerGrant('human-1', 'fixture.grant'),
        humanId: human,
        endpoint: selfHosted,
        admission: null,
      }),
    );

  it('reads nothing for a paired phone while the relay is off', async () => {
    await withOwner(async (owner) => {
      const channelId = await pairedChannel(owner);
      await assign(owner, {
        actionId: actionId('1'),
        to: human,
        title: 'Buy 0.01 BTC',
        at: '2026-11-23T11:00:00.000Z',
      });

      const reads = await Promise.all([
        run(owner.programs.listWaitingProposals({ channelId })),
        run(owner.programs.readDecisionMaterial({ channelId, actionId: actionId('1') })),
        run(owner.programs.listRecentDecisions({ channelId })),
      ]);
      expect(reads).toEqual([
        { kind: 'relay-disabled' },
        { kind: 'relay-disabled' },
        { kind: 'relay-disabled' },
      ]);

      await relayOn(owner);
      await run(owner.programs.disableRelay({ humanId: human }));
      await expect(run(owner.programs.listWaitingProposals({ channelId }))).resolves.toEqual({
        kind: 'relay-disabled',
      });
    });
  });

  it("lists the waiting proposals of the phone's human only, newest first, with title and expiry", async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      await assign(owner, {
        actionId: actionId('1'),
        to: human,
        title: 'Buy 0.01 BTC',
        at: '2026-11-23T11:00:00.000Z',
      });
      await assign(owner, {
        actionId: actionId('2'),
        to: otherHuman,
        title: 'Sell 1 ETH',
        at: '2026-11-23T11:30:00.000Z',
      });
      await assign(owner, {
        actionId: actionId('3'),
        to: human,
        title: 'Buy 0.02 BTC',
        at: '2026-11-23T11:45:00.000Z',
      });

      await expect(run(owner.programs.listWaitingProposals({ channelId }))).resolves.toEqual({
        kind: 'read',
        value: [
          {
            actionId: actionId('3'),
            title: 'Buy 0.02 BTC',
            effectType: 'exchange-order',
            assignedAt: '2026-11-23T11:45:00.000Z',
            expiresAt: '2026-11-23T12:10:00.000Z',
          },
          {
            actionId: actionId('1'),
            title: 'Buy 0.01 BTC',
            effectType: 'exchange-order',
            assignedAt: '2026-11-23T11:00:00.000Z',
            expiresAt: '2026-11-23T12:10:00.000Z',
          },
        ],
      });
    });
  });

  it('answers unavailable, rather than a shorter list, when a waiting proposal holds material it cannot read', async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      await assign(owner, {
        actionId: actionId('1'),
        to: human,
        title: 'Buy 0.01 BTC',
        at: '2026-11-23T11:00:00.000Z',
      });
      await assign(owner, {
        actionId: actionId('2'),
        to: human,
        title: 'Sell 1 ETH',
        at: '2026-11-23T11:30:00.000Z',
        material: { revision: 'decision-material.v1', title: 'Sell 1 ETH' },
      });

      await expect(run(owner.programs.listWaitingProposals({ channelId }))).resolves.toEqual({
        kind: 'unavailable',
      });
    });
  });

  it("reads the decision material of the human's waiting proposal, and nothing for another human's proposal or a revoked phone", async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      const waiting = await waitingAction(owner);
      const others = await waitingAction(owner);
      await assign(owner, {
        actionId: waiting,
        to: human,
        title: 'Buy 0.01 BTC',
        at: '2026-11-23T11:00:00.000Z',
      });
      await assign(owner, {
        actionId: others,
        to: otherHuman,
        title: 'Sell 1 ETH',
        at: '2026-11-23T11:30:00.000Z',
      });

      await expect(
        run(owner.programs.readDecisionMaterial({ channelId, actionId: waiting })),
      ).resolves.toEqual({
        kind: 'read',
        value: { material: material('Buy 0.01 BTC'), outcomes: [] },
      });
      await expect(
        run(owner.programs.readDecisionMaterial({ channelId, actionId: others })),
      ).resolves.toEqual({ kind: 'not-found' });

      await run(owner.programs.revokePhone({ humanId: human, channelId }));
      await expect(
        run(owner.programs.readDecisionMaterial({ channelId, actionId: waiting })),
      ).resolves.toEqual({ kind: 'not-found' });
      await expect(run(owner.programs.listWaitingProposals({ channelId }))).resolves.toEqual({
        kind: 'not-found',
      });
    });
  });

  it('answers unavailable, rather than not found, when the waiting proposal holds material it cannot read', async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      const waiting = await waitingAction(owner);
      await assign(owner, {
        actionId: waiting,
        to: human,
        title: 'Sell 1 ETH',
        at: '2026-11-23T11:30:00.000Z',
        material: { revision: 'decision-material.v1', title: 'Sell 1 ETH' },
      });

      await expect(
        run(owner.programs.readDecisionMaterial({ channelId, actionId: waiting })),
      ).resolves.toEqual({ kind: 'unavailable' });
    });
  });

  it('answers unavailable, rather than a decision with no title, when a decided proposal holds material it cannot read', async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      await assign(owner, {
        actionId: actionId('1'),
        to: human,
        title: 'Sell 1 ETH',
        at: '2026-11-23T10:00:00.000Z',
        material: { revision: 'decision-material.v1', title: 'Sell 1 ETH' },
      });
      await run(
        owner.resource.write((context) =>
          Effect.sync(() =>
            recordProposalDecision(context, {
              access: owner.access,
              decision: {
                actionId: actionId('1'),
                actionVersion: 1,
                planDigest: 'a'.repeat(64),
                materialDigest: 'b'.repeat(64),
                assignmentVersion: 1,
                decisionEpoch: 1,
                humanId: human,
                proof: {
                  kind: 'session',
                  sessionId: `hse_${'c'.repeat(32)}`,
                  methodClass: 'secret-knowledge',
                },
                recordedAt: '2026-11-23T10:30:00.000Z',
                outcome: 'rejected',
              },
            }),
          ),
        ),
      );

      await expect(run(owner.programs.listRecentDecisions({ channelId }))).resolves.toEqual({
        kind: 'unavailable',
      });
    });
  });

  it("lists the human's recent decisions newest first with the proposal title", async () => {
    await withOwner(async (owner) => {
      await relayOn(owner);
      const channelId = await pairedChannel(owner);
      await assign(owner, {
        actionId: actionId('1'),
        to: human,
        title: 'Buy 0.01 BTC',
        at: '2026-11-23T10:00:00.000Z',
      });
      const decide = (
        id: string,
        who: typeof human,
        outcome: 'rejected' | 'changes_requested',
        at: string,
      ) =>
        run(
          owner.resource.write((context) =>
            Effect.sync(() =>
              recordProposalDecision(context, {
                access: owner.access,
                decision: {
                  actionId: id,
                  actionVersion: 1,
                  planDigest: 'a'.repeat(64),
                  materialDigest: 'b'.repeat(64),
                  assignmentVersion: 1,
                  decisionEpoch: 1,
                  humanId: who,
                  proof: {
                    kind: 'session',
                    sessionId: `hse_${'c'.repeat(32)}`,
                    methodClass: 'secret-knowledge',
                  },
                  recordedAt: at,
                  outcome,
                },
              }),
            ),
          ),
        );
      await decide(actionId('1'), human, 'rejected', '2026-11-23T10:30:00.000Z');
      await decide(actionId('2'), otherHuman, 'rejected', '2026-11-23T10:40:00.000Z');
      await decide(actionId('3'), human, 'changes_requested', '2026-11-23T10:50:00.000Z');

      await expect(run(owner.programs.listRecentDecisions({ channelId }))).resolves.toEqual({
        kind: 'read',
        value: [
          {
            actionId: actionId('3'),
            outcome: 'changes_requested',
            decidedAt: '2026-11-23T10:50:00.000Z',
            title: null,
          },
          {
            actionId: actionId('1'),
            outcome: 'rejected',
            decidedAt: '2026-11-23T10:30:00.000Z',
            title: 'Buy 0.01 BTC',
          },
        ],
      });
    });
  });
});
