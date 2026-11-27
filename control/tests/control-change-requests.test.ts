import { describe, expect, it } from 'vitest';
import {
  ControlChangeCreateInputSchema,
  ControlChangeCreateInputV2Schema,
  ControlChangeProposalSchema,
  ControlChangeProposalWireSchema,
  categoryForControlChangeKind,
} from '@stendar/control/authority/control-changes';

const digest = 'a'.repeat(64);

const issue = {
  idempotencyKey: 'idem-1',
  callerRequestId: 'caller-1',
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential',
    principalKind: 'agent',
    displayName: 'Agent',
    scopes: ['books.read'],
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
};

describe('control-change request input', () => {
  it('rejects a caller-supplied category before a request exists', () => {
    expect(ControlChangeCreateInputSchema.safeParse({ ...issue, category: 'policy' }).success).toBe(
      false,
    );
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        category: 'integration_access',
      }).success,
    ).toBe(false);
  });

  it('derives integration access for credential changes and financial authority for the routing grant', () => {
    expect(categoryForControlChangeKind('issue_credential')).toBe('integration_access');
    expect(categoryForControlChangeKind('change_credential_scopes')).toBe('integration_access');
    expect(categoryForControlChangeKind('change_route_management_grant')).toBe(
      'financial_authority',
    );
    expect(ControlChangeCreateInputSchema.safeParse(issue).success).toBe(true);
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: {
          kind: 'change_credential_scopes',
          credentialId: 'credential-1',
          scopes: ['books.read', 'books.write'],
          expectedCredentialVersion: 2,
        },
      }).success,
    ).toBe(true);
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: {
          kind: 'change_route_management_grant',
          targetHumanId: 'human-1',
          change: 'revoke',
          expectedGrantVersion: 1,
        },
      }).success,
    ).toBe(true);
  });

  it('rejects duplicate scopes', () => {
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: { ...issue.proposal, scopes: ['books.read', 'books.read'] },
      }).success,
    ).toBe(false);
  });

  it('rejects an empty scope set', () => {
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: { ...issue.proposal, scopes: [] },
      }).success,
    ).toBe(false);
  });

  it('derives the operation proposal from the domain proposal', () => {
    const padded = {
      ...issue.proposal,
      displayName: '  Reader  ',
      scopes: ['books.read', 'books.read'],
    };
    expect(ControlChangeProposalWireSchema.parse(padded)).toMatchObject({
      displayName: '  Reader  ',
      scopes: ['books.read', 'books.read'],
    });
    expect(ControlChangeProposalSchema.safeParse(padded).success).toBe(false);
    expect(ControlChangeProposalSchema.parse({ ...padded, scopes: ['books.read'] })).toMatchObject({
      displayName: 'Reader',
      scopes: ['books.read'],
    });
    expect(
      ControlChangeProposalSchema.safeParse({ ...issue.proposal, displayName: '   ' }).success,
    ).toBe(false);
    expect(
      ControlChangeProposalSchema.safeParse({
        ...issue.proposal,
        displayName: 'a'.repeat(257),
      }).success,
    ).toBe(false);
  });

  it('rejects secret-shaped proposal text on the domain schema', () => {
    const displayName = '2'.repeat(20);
    const recoveryCode = '0123-4567-89AB-CDEF-GHJK';
    const scope = 'stendar_agent_readonly';
    expect(
      ControlChangeProposalWireSchema.safeParse({ ...issue.proposal, displayName }).success,
    ).toBe(true);
    expect(ControlChangeProposalSchema.safeParse({ ...issue.proposal, displayName }).success).toBe(
      false,
    );
    expect(
      ControlChangeProposalWireSchema.safeParse({ ...issue.proposal, scopes: [scope] }).success,
    ).toBe(true);
    expect(
      ControlChangeProposalSchema.safeParse({ ...issue.proposal, scopes: [scope] }).success,
    ).toBe(false);
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: { ...issue.proposal, displayName },
      }).success,
    ).toBe(false);
    expect(
      ControlChangeProposalWireSchema.safeParse({ ...issue.proposal, displayName: recoveryCode })
        .success,
    ).toBe(true);
    expect(
      ControlChangeProposalSchema.safeParse({ ...issue.proposal, displayName: recoveryCode })
        .success,
    ).toBe(false);
  });

  it('reports one secret-material-shaped issue at each flagged proposal path without the flagged value', () => {
    const displayName = 'MarketDataSyncAgent2';
    const scope = 'abcdefghjkmnpqrstvwx';
    const parsed = ControlChangeCreateInputV2Schema.safeParse({
      ...issue,
      proposal: { ...issue.proposal, displayName, scopes: ['books.read', scope] },
    });
    expect(parsed.success).toBe(false);
    const issues = parsed.error?.issues ?? [];
    expect(
      issues.map(
        (entry): Record<string, unknown> => ({
          path: entry.path,
          reason: entry.code === 'custom' ? entry.params?.reason : undefined,
        }),
      ),
    ).toEqual([
      { path: ['proposal', 'displayName'], reason: 'secret-material-shaped' },
      { path: ['proposal', 'scopes', 1], reason: 'secret-material-shaped' },
    ]);
    expect(JSON.stringify(issues)).not.toContain(displayName);
    expect(JSON.stringify(issues)).not.toContain(scope);
  });

  it('reports a Telegram bot token in proposal text as one secret-material-shaped issue at its path without the token', () => {
    const botToken = `${'7'.repeat(10)}:AAHu${'q'.repeat(15)}u${'W'.repeat(15)}`;
    const displayName = `Bot ${botToken} relay`;
    const parsed = ControlChangeCreateInputV2Schema.safeParse({
      ...issue,
      proposal: { ...issue.proposal, displayName },
    });
    expect(parsed.success).toBe(false);
    const issues = parsed.error?.issues ?? [];
    expect(
      issues.map(
        (entry): Record<string, unknown> => ({
          path: entry.path,
          reason: entry.code === 'custom' ? entry.params?.reason : undefined,
        }),
      ),
    ).toEqual([{ path: ['proposal', 'displayName'], reason: 'secret-material-shaped' }]);
    expect(JSON.stringify(issues)).not.toContain(botToken);
  });

  it('rejects an unknown proposal kind', () => {
    expect(
      ControlChangeCreateInputSchema.safeParse({
        ...issue,
        proposal: { ...issue.proposal, kind: 'rotate_secret' },
      }).success,
    ).toBe(false);
  });
});
