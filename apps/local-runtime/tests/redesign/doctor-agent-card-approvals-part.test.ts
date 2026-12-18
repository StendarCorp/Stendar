import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { DecimalSchema } from '@stendar/control/contracts';
import {
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { fixedDoctorClock } from '../../../../tests/fixtures/doctor-clock.js';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import { makeDoctorAgentCardApprovalsPart } from '../../src/composition/doctor-agent-card-approvals-part.js';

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

const local = `ncr_${'1'.repeat(32)}`;
const remote = `ncr_${'2'.repeat(32)}`;
const lapsed = `ncr_${'3'.repeat(32)}`;
const longNamed = `ncr_${'4'.repeat(32)}`;

const listed = {
  kind: 'listed' as const,
  agents: [
    {
      credentialId: local,
      displayName: 'Trading agent',
      approvals: { kind: 'on' as const, cap: { kind: 'none' as const }, endsAt: null },
      version: 1,
      state: 'on' as const,
    },
    {
      credentialId: remote,
      displayName: 'Remote agent',
      approvals: {
        kind: 'on' as const,
        cap: { kind: 'bounded' as const, amount: DecimalSchema.parse('100') },
        endsAt: '2026-11-25T12:00:00.000Z',
      },
      version: 2,
      state: 'on' as const,
    },
    {
      credentialId: lapsed,
      displayName: 'Weekend agent',
      approvals: {
        kind: 'on' as const,
        cap: { kind: 'bounded' as const, amount: DecimalSchema.parse('50') },
        endsAt: '2026-11-23T12:00:00.000Z',
      },
      version: 1,
      state: 'ended' as const,
    },
    {
      credentialId: longNamed,
      displayName: 'x'.repeat(256),
      approvals: { kind: 'off' as const },
      version: 0,
      state: 'off' as const,
    },
  ],
};

const reportFor = async (
  read: Parameters<typeof makeDoctorAgentCardApprovalsPart>[0]['readAgentCardApprovals'],
  principal: VerifiedPrincipalContext = human,
) =>
  makeDoctorReadOperation({
    clock: fixedDoctorClock,
    sources: [makeDoctorAgentCardApprovalsPart({ readAgentCardApprovals: read })],
  }).handler({}, principal);

describe('the agent card approvals doctor part', () => {
  it('shows each agent that holds the card scope with its credential, whether its card approvals are on, off or ended, its own cap and its end time', async () => {
    const report = await reportFor(() => Effect.succeed(listed));

    expect(report.parts).toEqual([
      {
        kind: 'agent_card_approvals',
        cause: 'agent_card_approvals_on',
        state: 'on',
        needsAction: false,
        subjectId: local,
        subjectLabel: 'Trading agent: card approvals on, no agent cap, no end time',
      },
      {
        kind: 'agent_card_approvals',
        cause: 'agent_card_approvals_on',
        state: 'on',
        needsAction: false,
        subjectId: remote,
        subjectLabel:
          'Remote agent: card approvals on, agent cap 100 per card, until 2026-11-25T12:00:00.000Z',
      },
      {
        kind: 'agent_card_approvals',
        cause: 'agent_card_approvals_ended',
        state: 'ended',
        needsAction: false,
        subjectId: lapsed,
        subjectLabel: 'Weekend agent: card approvals ended at 2026-11-23T12:00:00.000Z',
      },
      {
        kind: 'agent_card_approvals',
        cause: 'agent_card_approvals_off',
        state: 'off',
        needsAction: false,
        subjectId: longNamed,
        subjectLabel: `${'x'.repeat(108)}: card approvals off`,
      },
    ]);
  });

  it('shows each agent with its stored setting and an unknown state while the clock is uncertain', async () => {
    const report = await reportFor(() =>
      Effect.succeed({
        kind: 'listed' as const,
        agents: [
          {
            credentialId: local,
            displayName: 'Trading agent',
            approvals: { kind: 'on' as const, cap: { kind: 'none' as const }, endsAt: null },
            version: 1,
            state: 'unknown' as const,
          },
        ],
      }),
    );

    expect(report.parts).toEqual([
      {
        kind: 'agent_card_approvals',
        cause: 'agent_card_approvals_unknown',
        state: 'unknown',
        needsAction: false,
        subjectId: local,
        subjectLabel:
          'Trading agent: card approvals on, no agent cap, no end time, paused until the clock is trusted',
      },
    ]);
  });

  it('shows the part to a human only, not to an agent', async () => {
    expect((await reportFor(() => Effect.succeed(listed), agent)).parts).toEqual([]);
  });
});
