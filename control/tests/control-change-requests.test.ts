import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ControlChangeCreateInputSchema,
  ControlChangeCreateInputV2Schema,
  ControlChangeProposalSchema,
  ControlChangeProposalV2Schema,
  ControlChangeProposalWireSchema,
  categoryForControlChangeKind,
  controlChangeRevisionDigest,
  type ControlChangeKindV2,
} from '@stendar/control/authority/control-changes';
import { humanId, type HumanId } from '@stendar/control/identity';
import { matching } from '../../tests/matchers.js';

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

const instant = '2027-01-01T00:00:00.000Z';

const proposalOfEachKind: Readonly<Record<ControlChangeKindV2, Record<string, unknown>>> = {
  issue_credential: {
    kind: 'issue_credential',
    principalKind: 'agent',
    displayName: 'Agent',
    scopes: ['audit.read', 'books.read'],
    expiresAt: instant,
    osAccount: { uid: 1001, name: 'agent-one' },
  },
  change_credential_scopes: {
    kind: 'change_credential_scopes',
    credentialId: 'credential-1',
    scopes: ['audit.read', 'books.read'],
    expectedCredentialVersion: 2,
  },
  change_route_management_grant: {
    kind: 'change_route_management_grant',
    targetHumanId: 'human-1',
    change: 'grant',
    expectedGrantVersion: 1,
  },
  create_standing_authorization: {
    kind: 'create_standing_authorization',
    document: {
      subject: { principalKind: 'agent', principalId: 'agent-1' },
      workspaceId: 'default',
      effectType: 'exchange_order',
      accounts: { kind: 'list', values: ['account-1', 'account-2'] },
      instruments: { kind: 'list', values: ['BTC-USD', 'ETH-USD'] },
      sides: { kind: 'list', values: ['buy', 'sell'] },
      executionPostures: { kind: 'list', values: ['paper_mode', 'verification_fixture'] },
      executionBindings: {
        kind: 'list',
        values: [
          { bindingId: 'binding-1', revision: 1 },
          { bindingId: 'binding-2', revision: 1 },
        ],
      },
      perActionNotional: { kind: 'bounded', amount: '100' },
      rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
      rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
      expiry: { kind: 'at', expiresAt: instant },
      composition: { kind: 'standalone_only' },
      uncertainty: { kind: 'none' },
    },
  },
  change_policy: {
    kind: 'change_policy',
    expectedRevision: 1,
    document: {
      defaultDecision: 'approval_required',
      rules: [
        {
          kind: 'effect_rule',
          name: 'small-orders',
          match: {
            effectTypes: { kind: 'list', values: ['exchange_order'] },
            accounts: { kind: 'list', values: ['account-1', 'account-2'] },
            instruments: { kind: 'any' },
            sides: { kind: 'list', values: ['buy', 'sell'] },
            executionPostures: { kind: 'any' },
          },
          result: 'allow',
          perActionLimit: { maximumWorstCaseNotional: '50', onExceed: 'approval_required' },
        },
      ],
    },
  },
  grant_emergency_authority: {
    kind: 'grant_emergency_authority',
    capability: 'resume',
    scope: { kind: 'global' },
  },
  change_valuation_settings: {
    kind: 'change_valuation_settings',
    setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
    expectedVersion: 0,
  },
  change_capability_controls: {
    kind: 'change_capability_controls',
    bindingId: `con_${'0'.repeat(32)}`,
    document: {
      liveExecutionEnabled: true,
      allowLiveTrading: true,
      liveOrderTypes: ['limit', 'market'],
      instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'ETH-USD'] },
      limits: {
        perOrderNotional: { kind: 'unset' },
        rollingNotional: { kind: 'unset' },
        rollingOrderCount: { kind: 'unset' },
      },
      weakRecovery: 'refused',
    },
    expectedVersion: 0,
  },
};

const hour = 3_600_000;

const instantSpellings = (value: string): readonly string[] => {
  if (!z.iso.datetime({ offset: true }).safeParse(value).success) return [];
  const time = Date.parse(value);
  const utc = new Date(time).toISOString();
  return [
    `${utc.slice(0, 19)}Z`,
    `${utc.slice(0, 23)}000Z`,
    `${utc.slice(0, 23)}+00:00`,
    `${new Date(time + hour).toISOString().slice(0, 23)}+01:00`,
    `${new Date(time - 4.5 * hour).toISOString().slice(0, 19)}-04:30`,
  ].filter((spelling) => spelling !== value && Date.parse(spelling) === time);
};

const respellings = (value: unknown): readonly unknown[] => {
  if (typeof value === 'string') return instantSpellings(value);
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value;
    const reordered =
      list.length > 1 && list.every((entry) => typeof entry === 'string')
        ? [list.toReversed()]
        : [];
    return [
      ...reordered,
      ...list.flatMap((entry, index) =>
        respellings(entry).map((respelled) => list.with(index, respelled)),
      ),
    ];
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) =>
      respellings(entry).map((respelled) => ({ ...value, [key]: respelled })),
    );
  }
  return [];
};

const createInput = (proposal: unknown) =>
  ControlChangeCreateInputV2Schema.safeParse({ ...issue, proposal });

describe('control-change revision digest', () => {
  it('is the same for every spelling of an instant and every order of a list of names in a proposal of each kind, unless the schema refuses that spelling', () => {
    const digestsByKind = Object.entries(proposalOfEachKind).map(([kind, proposal]) => {
      const parsed = createInput(proposal);
      if (!parsed.success) throw new Error(`expected a valid ${kind} proposal`);
      const respelled = respellings(proposal).flatMap((variant) => {
        const accepted = createInput(variant);
        return accepted.success ? [controlChangeRevisionDigest(accepted.data.proposal)] : [];
      });
      return { kind, respelled, digest: controlChangeRevisionDigest(parsed.data.proposal) };
    });

    expect(
      digestsByKind
        .filter(({ respelled }) => respelled.length > 0)
        .map(({ kind }) => kind)
        .toSorted(),
    ).toEqual(
      matching.arrayContaining([
        'change_credential_scopes',
        'create_standing_authorization',
        'issue_credential',
      ]),
    );
    expect(
      Object.fromEntries(
        digestsByKind.map(({ kind, respelled, digest }) => [
          kind,
          respelled.filter((other) => other !== digest).length,
        ]),
      ),
    ).toEqual(Object.fromEntries(digestsByKind.map(({ kind }) => [kind, 0])));
  });
});

describe('control-change route management proposal', () => {
  it('parses the target human into the branded human ID that the acceptance applier takes', () => {
    const parsed = ControlChangeProposalV2Schema.safeParse({
      kind: 'change_route_management_grant',
      targetHumanId: 'human-1',
      change: 'grant',
      expectedGrantVersion: 1,
    });
    if (!parsed.success || parsed.data.kind !== 'change_route_management_grant') {
      throw new Error('expected a valid route management proposal');
    }
    const target: HumanId = parsed.data.targetHumanId;

    expect(target).toBe(humanId('human-1'));
    expect(
      ControlChangeProposalV2Schema.safeParse({
        kind: 'change_route_management_grant',
        targetHumanId: 'not a human id',
        change: 'grant',
        expectedGrantVersion: 1,
      }).success,
    ).toBe(false);
  });
});
