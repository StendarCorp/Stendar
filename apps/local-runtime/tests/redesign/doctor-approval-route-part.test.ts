import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import type {
  ApprovalRouteChannel,
  ApprovalRouteCredential,
} from '@stendar/control/authority/proposals';
import { makeDoctorApprovalRoutePart } from '../../src/composition/doctor-approval-route-part.js';
import { matching } from '../../../../tests/matchers.js';

const now = Date.parse('2026-11-24T12:00:00.000Z');

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('approval-route-epoch')),
  monotonicNow: () => Effect.succeed(now),
  wallClockNow: () => Effect.succeed(now),
  readCheckpoint: () => Effect.succeed(null),
  writeCheckpoint: () => Effect.void,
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
        { state: 'disconnected', decisionSettings: null },
        { state: 'active', decisionSettings: { kind: 'notify' } },
        { state: 'active', decisionSettings: { kind: 'reject' } },
        {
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

  it.each([
    ['a watched client', { credentials: [credentialWith({})] }],
    [
      'an active messaging channel that can approve',
      {
        channels: [
          {
            state: 'active',
            conflict: { kind: 'none' },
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
