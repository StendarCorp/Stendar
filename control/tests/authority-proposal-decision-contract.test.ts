import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DecisionMaterialSchema,
  ProposalAssignmentSchema,
  ProposalDecisionPromptSchema,
  decisionMaterialDigest,
  proposalDecisionChallengeMaterial,
  proposalDecisionPrompt,
  type DecisionMaterial,
  type ProposalApproval,
} from '@stendar/control/authority/proposals';
import { DecisionPromptSchema } from '@stendar/control/contracts/domain-envelopes';

const planDigest = '0000000100000002000000030000000400000005000000060000000700000008';
const materialDigest = '000000ff'.repeat(8);
const actionId = 'act_0000000a0000000b0000000c0000000d';

const challengeSource = {
  actionId,
  actionVersion: 3,
  planDigest,
  materialDigest,
  assignmentVersion: 2,
  decisionEpoch: 2,
  humanAuthorityEpoch: 5,
};

const material: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange',
  title: 'Buy 10 VTK',
  lines: [
    { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
    { label: 'Worst case', value: '100.5 USD', disclosureClass: 'terms' },
  ],
  consequences: 'Approving submits one buy order for up to 10 VTK.',
  feeExplanation: 'The venue charges up to 0.5 USD.',
  expiresAt: '2026-10-08T12:10:00.000Z',
};

const expectedMaterialDigest = createHash('sha256')
  .update(
    '{"consequences":"Approving submits one buy order for up to 10 VTK.","effectType":"exchange","expiresAt":"2026-10-08T12:10:00.000Z","feeExplanation":"The venue charges up to 0.5 USD.","lines":[{"disclosureClass":"identifier","label":"Account","value":"venue-account-1"},{"disclosureClass":"terms","label":"Worst case","value":"100.5 USD"}],"revision":"decision-material.v1","title":"Buy 10 VTK"}',
  )
  .digest('hex');

const words = (hex: string): number[] => {
  const bytes = Buffer.from(hex, 'hex');
  return Array.from({ length: bytes.byteLength / 4 }, (_, index) => bytes.readUInt32BE(index * 4));
};

describe('proposal decision challenge material', () => {
  it('binds the versions, the plan and material digest pair, and the action ID in exactly sixteen entries', () => {
    const digestWords = words(
      createHash('sha256')
        .update(`{"materialDigest":"${materialDigest}","planDigest":"${planDigest}"}`)
        .digest('hex'),
    );

    expect(proposalDecisionChallengeMaterial(challengeSource)).toEqual({
      actionVersion: 3,
      assignmentVersion: 2,
      decisionEpoch: 2,
      authorityEpoch: 5,
      d0: digestWords[0],
      d1: digestWords[1],
      d2: digestWords[2],
      d3: digestWords[3],
      d4: digestWords[4],
      d5: digestWords[5],
      d6: digestWords[6],
      d7: digestWords[7],
      a0: 10,
      a1: 11,
      a2: 12,
      a3: 13,
    });
  });

  it.each([
    ['a short plan digest', { planDigest: planDigest.slice(2) }],
    ['an uppercase plan digest', { planDigest: 'AB'.repeat(32) }],
    ['a non-hex material digest', { materialDigest: 'g'.repeat(64) }],
    ['an action ID with the wrong prefix', { actionId: `ccr_${actionId.slice(4)}` }],
    ['an action ID with fifteen bytes', { actionId: actionId.slice(0, -2) }],
  ])('rejects %s with a type error', (_name, override) => {
    expect(() => proposalDecisionChallengeMaterial({ ...challengeSource, ...override })).toThrow(
      TypeError,
    );
  });
});

describe('decision material', () => {
  it('digests the canonical JSON of the material with sorted keys, including each line disclosure class', () => {
    expect(decisionMaterialDigest(material)).toBe(expectedMaterialDigest);
  });

  it('accepts material at every upper length bound', () => {
    const bounded = {
      ...material,
      title: 't'.repeat(128),
      lines: Array.from({ length: 32 }, () => ({
        label: 'l'.repeat(64),
        value: 'v'.repeat(256),
        disclosureClass: 'terms',
      })),
      consequences: 'c'.repeat(512),
      feeExplanation: 'f'.repeat(512),
    };

    expect(DecisionMaterialSchema.safeParse(bounded).success).toBe(true);
  });

  it.each([
    ['another revision', { revision: 'decision-material.v2' }],
    ['an empty title', { title: '' }],
    ['a title over 128 characters', { title: 't'.repeat(129) }],
    ['no lines', { lines: [] }],
    [
      'more than 32 lines',
      {
        lines: Array.from({ length: 33 }, () => ({
          label: 'Account',
          value: 'one',
          disclosureClass: 'identifier',
        })),
      },
    ],
    [
      'a line label over 64 characters',
      { lines: [{ label: 'l'.repeat(65), value: 'one', disclosureClass: 'terms' }] },
    ],
    [
      'a line value over 256 characters',
      { lines: [{ label: 'Account', value: 'v'.repeat(257), disclosureClass: 'identifier' }] },
    ],
    [
      'an empty line value',
      { lines: [{ label: 'Account', value: '', disclosureClass: 'identifier' }] },
    ],
    [
      'an extra line field',
      { lines: [{ label: 'Account', value: 'one', disclosureClass: 'identifier', note: 'x' }] },
    ],
    ['a line without a disclosure class', { lines: [{ label: 'Account', value: 'one' }] }],
    [
      'a line whose disclosure class is neither terms nor identifier',
      { lines: [{ label: 'Account', value: 'one', disclosureClass: 'secret' }] },
    ],
    [
      'one unclassified line among classified lines',
      {
        lines: [
          { label: 'Account', value: 'one', disclosureClass: 'identifier' },
          { label: 'Side', value: 'buy' },
        ],
      },
    ],
    ['consequences over 512 characters', { consequences: 'c'.repeat(513) }],
    ['an empty fee explanation', { feeExplanation: '' }],
    ['an expiry that is not an ISO timestamp', { expiresAt: 'tomorrow' }],
    ['an extra field', { summary: 'Buy 10 VTK' }],
  ])('rejects material with %s', (_name, override) => {
    expect(DecisionMaterialSchema.safeParse({ ...material, ...override }).success).toBe(false);
  });
});

describe('proposal decision prompt', () => {
  const assignment = ProposalAssignmentSchema.parse({
    actionId,
    assignmentVersion: 2,
    actionVersion: 3,
    decisionEpoch: 2,
    selectorKey: 'global',
    routeRevision: 4,
    assignedHumanId: 'human-1',
    cause: 'proposal_accepted',
    status: 'active',
    assignedAt: '2026-10-08T12:00:00.000Z',
  });

  const prompt = (approval: ProposalApproval = 'offered') =>
    proposalDecisionPrompt({
      action: {
        id: actionId,
        version: 3,
        planDigest,
        requester: { kind: 'agent', id: 'agent-1' },
      },
      assignment,
      material,
      approval,
      planValidUntil: '2026-10-08T12:10:00.000Z',
      challengeExpiresAt: '2026-10-08T12:02:00.000Z',
    });

  it('presents the action, route, plan validity, material digest, and the three proposal outcomes', () => {
    expect(prompt()).toEqual({
      revision: 'proposal-decision-prompt.v1',
      kind: 'decision-prompt',
      requestId: actionId,
      requestKind: 'exchange',
      requestVersion: 3,
      actor: { kind: 'agent', id: 'agent-1' },
      route: {
        selectorKey: 'global',
        routeRevision: 4,
        assignedHumanId: 'human-1',
        assignmentVersion: 2,
      },
      expiresAt: '2026-10-08T12:10:00.000Z',
      challengeExpiresAt: '2026-10-08T12:02:00.000Z',
      disclosureDigest: expectedMaterialDigest,
      revisionDigest: planDigest,
      consequences: 'Approving submits one buy order for up to 10 VTK.',
      authorityRequested: 'financial_authority',
      approval: 'offered',
      allowedDecisions: ['approved_once', 'changes_requested', 'rejected'],
      material,
    });
  });

  it.each(['emergency_stop', 'unavailable'] as const)(
    'lists no approval, and says %s, for work that nobody can approve now',
    (approval) => {
      const withheld = prompt(approval);

      expect(withheld).toMatchObject({
        approval,
        allowedDecisions: ['changes_requested', 'rejected'],
      });
      expect(ProposalDecisionPromptSchema.safeParse(withheld).success).toBe(true);
      expect(
        ProposalDecisionPromptSchema.safeParse({
          ...withheld,
          allowedDecisions: prompt().allowedDecisions,
        }).success,
      ).toBe(false);
    },
  );

  it('parses with the proposal prompt schema and fails the control-change prompt schema', () => {
    const value: unknown = prompt();

    expect(ProposalDecisionPromptSchema.safeParse(value).success).toBe(true);
    expect(DecisionPromptSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ['the control-change decisions', { allowedDecisions: ['accepted', 'rejected'] }],
    [
      'the proposal outcomes in another order',
      { allowedDecisions: ['rejected', 'changes_requested', 'approved_once'] },
    ],
    [
      'fewer choices than an offered approval has',
      { allowedDecisions: ['changes_requested', 'rejected'] },
    ],
    ['another requested authority', { authorityRequested: 'policy' }],
    ['the control-change revision', { revision: 'decision-prompt.v1' }],
    ['a disclosure digest that does not match the material', { disclosureDigest: 'f'.repeat(64) }],
    ['a request kind that differs from the material effect type', { requestKind: 'transfer' }],
    ['material that is not decision material', { material: { title: 'Buy 10 VTK' } }],
  ])('rejects a prompt with %s', (_name, override) => {
    expect(ProposalDecisionPromptSchema.safeParse({ ...prompt(), ...override }).success).toBe(
      false,
    );
  });
});
