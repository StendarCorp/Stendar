import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  MessagingChannelIdSchema,
  PairedPhoneNameSchema,
  RelayUrlSchema,
  type RelayStatusView,
} from '@stendar/control/authority/messaging';
import {
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import { makeDoctorRelayPart } from '../../src/composition/doctor-relay-part.js';
import { matching } from '../../../../tests/matchers.js';

const now = Date.parse('2026-11-29T12:00:00.000Z');

const epoch = monotonicEpoch('relay-part-epoch');

const clockWithLastTrustedWall = (lastTrustedWall: number | null): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(epoch),
  monotonicNow: () => Effect.succeed(now),
  wallClockNow: () => Effect.succeed(now),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () =>
    Effect.succeed(
      lastTrustedWall === null
        ? null
        : {
            wallClockMilliseconds: lastTrustedWall,
            monotonicMilliseconds: now,
            monotonicEpoch: epoch,
            status: 'trusted' as const,
            lastTrustedWallClockMilliseconds: lastTrustedWall,
          },
    ),
});

const trustedClock = clockWithLastTrustedWall(null);
const clockBehindLastTrusted = clockWithLastTrustedWall(now + 60_000);

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-11-29T11:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:read'],
});

const relayUrl = RelayUrlSchema.parse('wss://relay.example.com/relay');

const enabled = (
  fields: Partial<Extract<RelayStatusView['relay'], { state: 'enabled' }>>,
): RelayStatusView['relay'] => ({
  state: 'enabled',
  endpoint: { kind: 'user-operated', url: relayUrl },
  connection: 'connected',
  admission: 'none',
  lastRefusal: null,
  ...fields,
});

const phone = (fields: Partial<RelayStatusView['phones'][number]>) => ({
  channelId: MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`),
  name: PairedPhoneNameSchema.parse('Pocket phone'),
  lastContactAt: null,
  connected: false,
  ...fields,
});

const reportFor = async (
  status: Omit<RelayStatusView, 'kind'>,
  principal: VerifiedPrincipalContext = human,
  clock: TrustedClockResource = trustedClock,
) => {
  const operation = makeDoctorReadOperation({
    clock,
    sources: [
      makeDoctorRelayPart({
        readRelayStatus: () => Effect.succeed({ kind: 'status', ...status }),
      }),
    ],
  });
  return operation.handler({}, principal);
};

describe('the relay and paired phone doctor parts', () => {
  it('report a relay that is off as needing nothing', async () => {
    const report = await reportFor({ relay: { state: 'disabled' }, phones: [] });

    expect(report.parts).toEqual([
      matching.objectContaining({ kind: 'relay', cause: 'relay_off', needsAction: false }),
    ]);
  });

  it.each([
    ['idle', 'relay_idle', false],
    ['connected', 'relay_connected', false],
    ['connecting', 'relay_connecting', true],
  ] as const)(
    'report a relay that is %s with its address, and ask for action only while it cannot connect',
    async (connection, cause, needsAction) => {
      const report = await reportFor({ relay: enabled({ connection }), phones: [] });

      expect(report.parts).toEqual([
        matching.objectContaining({
          kind: 'relay',
          cause,
          state: connection,
          subjectLabel: 'user-operated',
          needsAction,
        }),
      ]);
    },
  );

  it('report a refusal the relay sent while the daemon is not connected, with its code, and ask for action', async () => {
    const report = await reportFor({
      relay: enabled({
        connection: 'connecting',
        lastRefusal: { code: 'ADMISSION_REFUSED', at: '2026-11-29T11:59:00.000Z' },
      }),
      phones: [],
    });

    expect(report.parts).toEqual([
      matching.objectContaining({
        kind: 'relay',
        cause: 'relay_refused',
        state: 'admission_refused',
        needsAction: true,
        step: matching.stringContaining('`stendar relay status`'),
      }),
    ]);
  });

  it('report a relay at the longest address it accepts by its kind, so the part fits the report', async () => {
    const longUrl = RelayUrlSchema.parse(`wss://relay.example.com/${'r'.repeat(990)}`);
    const report = await reportFor({
      relay: enabled({ endpoint: { kind: 'stendar-operated', url: longUrl } }),
      phones: [],
    });

    expect(report.parts).toEqual([
      matching.objectContaining({ cause: 'relay_connected', subjectLabel: 'stendar-operated' }),
    ]);
  });

  it('report a refusal that a later connection replaced as connected', async () => {
    const report = await reportFor({
      relay: enabled({
        connection: 'connected',
        lastRefusal: { code: 'IDLE_TIMEOUT', at: '2026-11-29T11:00:00.000Z' },
      }),
      phones: [],
    });

    expect(report.parts.map((part) => part.cause)).toEqual(['relay_connected']);
  });

  it('report each paired phone with its last contact age, and a phone that never reached the daemon with the step to pair it again', async () => {
    const report = await reportFor({
      relay: enabled({}),
      phones: [
        phone({ lastContactAt: '2026-11-29T11:58:00.000Z', connected: true }),
        phone({
          channelId: MessagingChannelIdSchema.parse(`mch_${'b'.repeat(32)}`),
          name: PairedPhoneNameSchema.parse('Old phone'),
        }),
      ],
    });

    expect(report.parts.slice(1)).toEqual([
      matching.objectContaining({
        kind: 'paired_phone',
        cause: 'phone_contacted',
        state: 'online',
        subjectId: `mch_${'a'.repeat(32)}`,
        subjectLabel: 'Pocket phone',
        ageSeconds: 120,
        needsAction: false,
      }),
      matching.objectContaining({
        kind: 'paired_phone',
        cause: 'phone_never_contacted',
        state: 'never',
        subjectLabel: 'Old phone',
        step: matching.stringContaining(`\`stendar relay devices revoke mch_${'b'.repeat(32)}\``),
      }),
    ]);
  });

  it('leave out the last contact age while the clock is uncertain', async () => {
    const report = await reportFor(
      {
        relay: enabled({}),
        phones: [phone({ lastContactAt: '2026-11-29T11:58:00.000Z' })],
      },
      human,
      clockBehindLastTrusted,
    );

    expect(report.parts[1]).toEqual(
      matching.objectContaining({ cause: 'phone_contacted', state: 'offline' }),
    );
    expect(Object.hasOwn(report.parts[1] ?? {}, 'ageSeconds')).toBe(false);
  });

  it('show an agent no relay or phone part', async () => {
    const report = await reportFor({ relay: enabled({}), phones: [phone({})] }, agent);

    expect(report.parts).toEqual([]);
  });
});
