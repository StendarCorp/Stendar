import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { RelayUrlSchema, type RelayStatusView } from '@stendar/control/authority/messaging';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import type {
  ApprovalRouteChannel,
  ApprovalRouteCredential,
} from '@stendar/control/authority/proposals';
import { makeDoctorApprovalRoutePart } from '../../src/composition/doctor-approval-route-part.js';
import { matching } from '../../../../tests/matchers.js';

const enabledRelay: RelayStatusView['relay'] = {
  state: 'enabled',
  endpoint: { kind: 'user-operated', url: RelayUrlSchema.parse('wss://relay.example.com/relay') },
  connection: 'connected',
  admission: 'none',
  lastRefusal: null,
};

const now = Date.parse('2026-11-24T12:00:00.000Z');

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('approval-route-epoch')),
  monotonicNow: () => Effect.succeed(now),
  wallClockNow: () => Effect.succeed(now),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(null),
};

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-11-24T11:00:00.000Z',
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

const cardScopes = ['actions:approve-on-card', 'actions:propose'];
const unattendedScopes = ['actions:propose'];

const credentialWith = (fields: Partial<ApprovalRouteCredential>): ApprovalRouteCredential => ({
  scopes: cardScopes,
  revoked: false,
  expiresAt: '2027-01-01T00:00:00.000Z',
  ...fields,
});

const reportFor = async (
  setting: {
    readonly systemInstall?: boolean;
    readonly credentials?: readonly ApprovalRouteCredential[];
    readonly channels?: readonly ApprovalRouteChannel[];
    readonly relay?: RelayStatusView['relay'];
  },
  principal: VerifiedPrincipalContext = human,
) => {
  const operation = makeDoctorReadOperation({
    sources: [
      makeDoctorApprovalRoutePart({
        systemInstall: setting.systemInstall ?? true,
        clock,
        readMessagingChannels: () => Effect.succeed(setting.channels ?? []),
        readHumanCredentials: async () => setting.credentials ?? [],
        readRelayStatus: () =>
          Effect.succeed({ kind: 'status', relay: setting.relay ?? enabledRelay, phones: [] }),
      }),
    ],
  });
  return operation.handler({}, principal);
};

describe('the off-host approval route doctor part', () => {
  it('shows No off-host approval route on a system install with only unattended, revoked or expired clients and no messaging channel that can approve', async () => {
    const report = await reportFor({
      credentials: [
        credentialWith({ scopes: unattendedScopes }),
        credentialWith({ revoked: true }),
        credentialWith({ expiresAt: '2026-11-24T11:59:59.000Z' }),
      ],
      channels: [
        { channelKind: 'telegram', state: 'disconnected', decisionSettings: null },
        { channelKind: 'telegram', state: 'active', decisionSettings: { kind: 'notify' } },
        { channelKind: 'telegram', state: 'active', decisionSettings: { kind: 'reject' } },
        {
          channelKind: 'telegram',
          state: 'active',
          conflict: { kind: 'detected' },
          decisionSettings: { kind: 'approve_and_reject' },
        },
      ],
    });

    expect(report.parts).toEqual([
      matching.objectContaining({
        kind: 'approval_route',
        cause: 'no_off_host_approval_route',
        state: 'none',
        needsAction: true,
        step: matching.stringContaining(
          'No off-host approval route: a proposal outside your standing authorizations waits until it expires.',
        ),
      }),
    ]);
  });

  it('shows No off-host approval route when the only phone allowed to approve holds no passkey, because such a phone cannot confirm an approval', async () => {
    const report = await reportFor({
      channels: [
        {
          channelKind: 'paired-phone',
          state: 'active',
          passkeyRegistered: false,
          decisionSettings: { kind: 'approve_and_reject' },
        },
      ],
    });

    expect(report.parts.map((part) => part.cause)).toEqual(['no_off_host_approval_route']);
  });

  it('shows No off-host approval route when the only phone that can approve is paired through a relay that is off, because the phone cannot reach the daemon', async () => {
    const report = await reportFor({
      relay: { state: 'disabled' },
      channels: [
        {
          channelKind: 'paired-phone',
          state: 'active',
          passkeyRegistered: true,
          decisionSettings: { kind: 'approve_and_reject' },
        },
      ],
    });

    expect(report.parts.map((part) => part.cause)).toEqual(['no_off_host_approval_route']);
  });

  it.each([
    ['a watched client', { credentials: [credentialWith({})] }],
    [
      'an active Telegram channel that can approve',
      {
        channels: [
          {
            channelKind: 'telegram' as const,
            state: 'active',
            conflict: { kind: 'none' },
            decisionSettings: { kind: 'approve_and_reject' },
          },
        ],
      },
    ],
    [
      'a paired phone that holds a passkey and can approve',
      {
        channels: [
          {
            channelKind: 'paired-phone' as const,
            state: 'active',
            passkeyRegistered: true,
            decisionSettings: { kind: 'approve_and_reject' },
          },
        ],
      },
    ],
    ['a same-user install', { systemInstall: false }],
  ])('shows nothing with %s', async (_label, setting) => {
    expect((await reportFor(setting)).parts).toEqual([]);
  });

  it('shows the part to a human only, not to an agent', async () => {
    expect((await reportFor({}, agent)).parts).toEqual([]);
  });
});
