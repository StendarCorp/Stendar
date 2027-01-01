import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { PlanDraft } from '@stendar/control/actions';
import { readActionRow, type ActionRow } from '@stendar/control/actions/assembly';
import type { AgentCardApprovalsRequest } from '@stendar/control/authority/approval-settings';
import {
  AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
  setAgentCardApprovals,
  setCardApprovalCap,
} from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  ACTIONS_APPROVE_ON_CARD_SCOPE,
  type CardAnswer,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import { DecimalSchema, EffectFactsSchema } from '@stendar/control/contracts';
import {
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  makeProposalCards,
  type ProposalCard,
  type ProposalCards,
} from '@stendar/control/coordination/card-decision';
import { agentCardApprovalsSetContract } from '@stendar/control/authority/financial-operations';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';
import { localCredentialStore } from '../../../../interfaces/cli/src/integration/credential-store.ts';
import { mcpClientDefaultScopes } from '../../../../interfaces/cli/src/integration/index.ts';
import { runMcpSetupCommand } from '../../../../interfaces/cli/src/integration/mcp-setup.ts';
import { fakeClients } from '../../../../interfaces/cli/tests/mcp-fake-clients.ts';
import { capture, fakeDaemon } from '../../../../interfaces/cli/tests/mcp-fake-daemon.ts';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import type { PassphraseDerivationResource } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  markTrustedTimeBehind,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { holdWaitingWork } from '../../../../control/tests/support/emergency-stop-fixtures.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import {
  decisionsInAuditRead,
  shownAction,
  shownDecision,
} from '../../../../control/tests/support/shown-decision.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const runtime = 'runtime-card-decision';
const host = { name: 'claude-code', version: '2.1.0' };
const proposeScopes = ['actions:propose', ACTIONS_APPROVE_ON_CARD_SCOPE];

const order = {
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
};

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const draft: PlanDraft = {
  effectType: 'exchange',
  envelope: order.envelope,
  digest: order.digest,
  effectFacts: EffectFactsSchema.parse({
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
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: iso(financialStart + 900_000),
};

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

interface CardHarness {
  readonly financial: FinancialHarness;
  readonly cards: ProposalCards;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly agentWithout: NonHumanCredentialPrincipalContext;
  readonly agentNeverSet: NonHumanCredentialPrincipalContext;
}

const agentPrincipal = (
  credentialId: string,
  scopes: readonly string[],
): NonHumanCredentialPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent-1',
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes,
  });

const withCards = <A>(run: (harness: CardHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of [
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      for (const definition of AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS) {
        for (const statement of definition.statements) {
          financial.access.execute(context, statement);
        }
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'card-decision-route',
      });
    });
    await Effect.runPromise(
      commitEnrolledPassphrase({
        resource: financial.resource,
        access: financial.access,
        derivation,
        humanId: enrolledHuman,
        secret: 'abcdefghijklmno',
      }),
    );
    const issue = (displayName: string) =>
      financial.write((context) => {
        const issued = createCredentialOwner({
          access: financial.access,
          scopes: proposeScopes,
        }).issueCredential(context, {
          kind: 'agent',
          displayName,
          decidingHumanId: enrolledHuman,
          decisionReference: decisionReference('decision-agent'),
          scopes: proposeScopes,
          issuedAt: iso(financialStart),
          expiresAt: iso(financialStart + day),
        });
        if (issued.kind !== 'issued') {
          throw new Error(`expected an issued credential ${issued.kind}`);
        }
        return issued.credential.id;
      });
    const credential = await issue('Trading agent');
    const neverSet = await issue('Remote agent');
    const harness: CardHarness = {
      financial,
      cards: makeProposalCards({
        resource: financial.resource,
        access: financial.access,
        clock: financial.clock,
      }),
      agent: agentPrincipal(credential, proposeScopes),
      agentWithout: agentPrincipal(credential, mcpClientDefaultScopes('unattended')),
      agentNeverSet: agentPrincipal(neverSet, proposeScopes),
    };
    await cardApprovalsFor(harness, {
      kind: 'on',
      cap: { kind: 'none' },
      duration: { kind: 'no_end' },
    });
    return run(harness);
  });

const setCardApprovals = (
  harness: CardHarness,
  request: AgentCardApprovalsRequest,
  credentialId: string = harness.agent.credentialId,
) => {
  const { financial } = harness;
  return financial.write((context) => {
    const current = columnsOf(
      financial.access.queryRows(
        context,
        'SELECT version FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
        [credentialId],
      ),
    )[0];
    return setAgentCardApprovals(context, {
      access: financial.access,
      humanId: enrolledHuman,
      credentialId,
      request,
      expectedVersion: typeof current?.version === 'number' ? current.version : 0,
      clock: { kind: 'trusted', nowMilliseconds: financial.readings.wallClockMilliseconds },
      recordedAt: iso(financial.readings.wallClockMilliseconds),
      appendAudit: () => undefined,
    });
  });
};

const cardApprovalsFor = async (
  harness: CardHarness,
  request: AgentCardApprovalsRequest,
): Promise<void> => {
  const result = await setCardApprovals(harness, request);
  if (result.kind !== 'set') throw new Error(`expected the card setting to be set ${result.kind}`);
};

const setUpWatchedClient = async (harness: CardHarness, credentialId: string): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-card-setup-'));
  try {
    const name = parseAgentCredentialName('codex');
    if (name === undefined) throw new Error('expected a credential name');
    const daemon = fakeDaemon({
      issued: [credentialId],
      cardSet: (input) =>
        setCardApprovals(
          harness,
          agentCardApprovalsSetContract.input.parse(input).approvals,
          credentialId,
        ),
    });
    const stderr = capture();
    const exitCode = await Effect.runPromise(
      runMcpSetupCommand(
        {
          kind: 'mcp-setup',
          client: 'codex',
          name,
          scopes: mcpClientDefaultScopes('watched'),
          scopesRequested: false,
          attendance: { kind: 'given', attendance: 'watched' },
          lifetimeMilliseconds: day,
          credentialFile: agentCredentialFile({ configDirectory: root, name }),
          launcher: join(root, 'stendar-mcp-stdio'),
          host: { kind: 'linux' },
          target: { kind: 'own-account' },
          printOnly: true,
        },
        {
          stdout: capture().stream,
          stderr: stderr.stream,
          connection: daemon.connection,
          now: () => financialStart,
          credentialStore: (setup) =>
            localCredentialStore(setup.credentialFile, nodeStateFileSystem),
          clientConfig: fakeClients(root).host,
        },
      ),
    );
    if (exitCode !== 0) throw new Error(`expected setup to succeed ${stderr.value()}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const routedProposal = async (harness: CardHarness): Promise<ActionRow> => {
  const { financial, agent } = harness;
  const stored = await Effect.runPromise(
    makePlanStorage({
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
    })(agent, () => ({ kind: 'plan', draft })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const result = await Effect.runPromise(
    makeProposalAcceptance({
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).acceptProposal({
      principal: agent,
      body: {
        planId: stored.plan.id,
        planDigest: stored.plan.digest,
        idempotencyKey: 'proposal-key-1',
        callerRequestId: 'caller-proposal-key-1',
        explanation: null,
        operationContractDigest: 'e'.repeat(64),
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal routed for approval');
  }
  return result.action;
};

const readCard = (
  harness: CardHarness,
  action: ActionRow,
  principal: NonHumanCredentialPrincipalContext = harness.agent,
) => Effect.runPromise(harness.cards.readProposalCard({ principal, actionId: action.record.id }));

const cardOf = async (harness: CardHarness, action: ActionRow): Promise<ProposalCard> => {
  const read = await Effect.runPromise(
    harness.cards.readProposalCard({ principal: harness.agent, actionId: action.record.id }),
  );
  if (read.kind !== 'asking') throw new Error(`expected a card ${read.kind}`);
  return read.card;
};

const answer = (
  harness: CardHarness,
  action: ActionRow,
  card: ProposalCard,
  input: {
    readonly answer: CardAnswer;
    readonly materialDigest?: string;
    readonly principal?: NonHumanCredentialPrincipalContext;
  },
) =>
  Effect.runPromise(
    harness.cards.answerProposalCard({
      principal: input.principal ?? harness.agent,
      actionId: action.record.id,
      planDigest: card.planDigest,
      materialDigest: input.materialDigest ?? card.materialDigest,
      assignmentVersion: card.assignmentVersion,
      answer: input.answer,
      host,
    }),
  );

const storedState = async (harness: CardHarness, action: ActionRow) =>
  harness.financial.write(
    (context) => readActionRow(context, harness.financial.access, action.record.id)?.record.state,
  );

const capAt = (harness: CardHarness, amount: string) =>
  harness.financial.write((context) =>
    setCardApprovalCap(context, {
      access: harness.financial.access,
      humanId: enrolledHuman,
      cap: { kind: 'bounded', amount: DecimalSchema.parse(amount) },
      expectedVersion: 0,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );

afterEach(removeFinancialDatabases);

describe('approval cards in the agent app', () => {
  it('approves a proposal with the card proof, and audits the credential that answered and the human it was assigned to', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      expect(card).toMatchObject({ planDigest: action.record.planDigest, approve: 'offered' });
      expect(card.material.title).toBe('Buy VTK');

      const result = await answer(harness, action, card, { answer: 'approve' });

      expect(result).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
      expect(await storedState(harness, action)).toBe('scheduled');
      const decision = await harness.financial.write((context) =>
        readProposalDecision(context, {
          access: harness.financial.access,
          actionId: action.record.id,
        }),
      );
      expect(decision).toMatchObject({
        humanId: enrolledHuman,
        materialDigest: card.materialDigest,
        proof: {
          kind: 'agent_app_card',
          credentialId: harness.agent.credentialId,
          host,
          methodClass: 'agent-app-card',
        },
      });
      const audits = await harness.financial.query(
        'SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = ?',
        ['authority.proposal-decision.decided'],
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actor_id).toBe(harness.agent.principalId);
      expect(
        z.record(z.string(), z.unknown()).parse(JSON.parse(String(audits[0]?.evidence_json))),
      ).toMatchObject({
        outcome: 'approved_once',
        methodClass: 'agent-app-card',
        assignedHumanId: enrolledHuman,
        credentialId: harness.agent.credentialId,
        hostName: host.name,
        hostVersion: host.version,
      });
    });
  });

  it.each([
    ['approve', 'scheduled'],
    ['reject', 'denied'],
  ] as const)(
    'shows the owner that the answer %s on the card came through the agent app, in the audit log, its export and the action',
    async (chosen, state) => {
      await withCards(async (harness) => {
        const action = await routedProposal(harness);
        await answer(harness, action, await cardOf(harness, action), { answer: chosen });

        expect(await shownDecision(harness.financial, action.record.id)).toMatchObject({
          auditRead: [{ actorId: harness.agent.principalId, decisionMethod: 'agent-app-card' }],
          auditExport: [{ actorId: harness.agent.principalId, methodClass: 'agent-app-card' }],
          actionsShow: { action: { state }, decisionMethod: 'agent-app-card' },
        });
      });
    },
  );

  it('shows a credential with audit:read its own card answer, and another credential nothing of it', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      await answer(harness, action, await cardOf(harness, action), { answer: 'approve' });
      const other = NonHumanCredentialPrincipalContextSchema.parse({
        ...harness.agentNeverSet,
        principalId: 'agent-2',
      });

      const own = await decisionsInAuditRead(harness.financial, harness.agent);

      expect(own).toMatchObject([
        { actorId: harness.agent.principalId, decisionMethod: 'agent-app-card' },
      ]);
      expect(Object.keys(own[0] ?? {})).not.toContain('evidence');
      expect(await decisionsInAuditRead(harness.financial, other)).toEqual([]);
    });
  });

  it('shows no decision method on a proposal that still waits, and none to a credential that does not represent the owner', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      expect((await shownDecision(harness.financial, action.record.id)).actionsShow).toMatchObject({
        action: { state: 'awaiting_approval' },
        decisionMethod: null,
      });

      await answer(harness, action, await cardOf(harness, action), { answer: 'approve' });

      const shown = await shownAction(harness.financial, action.record.id, harness.agent);
      expect(shown).toMatchObject({ kind: 'visible', action: { state: 'scheduled' } });
      expect(shown).not.toHaveProperty('decisionMethod');
      expect(
        await shownAction(
          harness.financial,
          action.record.id,
          NonHumanCredentialPrincipalContextSchema.parse({
            ...harness.agent,
            representing: {
              kind: 'owner-association',
              associationId: 'association-1',
              ownerId: 'owner-1',
              version: 1,
            },
          }),
        ),
      ).toMatchObject({ decisionMethod: 'agent-app-card' });
    });
  });

  it('rejects a proposal from the card', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(await answer(harness, action, card, { answer: 'reject' })).toMatchObject({
        kind: 'decided',
        outcome: 'rejected',
      });
      expect(await storedState(harness, action)).toBe('denied');
    });
  });

  it('decides nothing for an answer bound to other terms, and the proposal still waits', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(
        await answer(harness, action, card, { answer: 'approve', materialDigest: 'f'.repeat(64) }),
      ).toMatchObject({ kind: 'stale' });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('answers unknown to the credential of a client set up as unattended, which has no card scope', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      await expect(
        Effect.runPromise(
          harness.cards.readProposalCard({
            principal: harness.agentWithout,
            actionId: action.record.id,
          }),
        ),
      ).resolves.toEqual({ kind: 'unknown' });
      await expect(
        Effect.runPromise(
          harness.cards.answerProposalCard({
            principal: harness.agentWithout,
            actionId: action.record.id,
            planDigest: card.planDigest,
            materialDigest: card.materialDigest,
            assignmentVersion: card.assignmentVersion,
            answer: 'approve',
            host,
          }),
        ),
      ).resolves.toEqual({ kind: 'unknown' });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('refuses an approval above the cap and leaves the proposal waiting for the human route', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      await capAt(harness, '100');
      const card = await cardOf(harness, action);
      expect(card.approve).toBe('above_cap');

      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'above_cap',
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('takes a rejection above the cap', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      await capAt(harness, '100');
      const card = await cardOf(harness, action);

      expect(await answer(harness, action, card, { answer: 'reject' })).toMatchObject({
        kind: 'decided',
        outcome: 'rejected',
      });
    });
  });

  it('approves at the cap', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      await capAt(harness, '100.5');
      const card = await cardOf(harness, action);

      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'decided',
        outcome: 'approved_once',
      });
    });
  });

  it('answers unknown on card read and card answer while the agent card approvals are off, and the proposal still waits', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      await cardApprovalsFor(harness, { kind: 'off' });

      expect(await readCard(harness, action)).toEqual({ kind: 'unknown' });
      expect(await answer(harness, action, card, { answer: 'approve' })).toEqual({
        kind: 'unknown',
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('answers unknown to a scoped credential whose card approvals were never set, so a remote credential stays off until the human turns it on', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(await readCard(harness, action, harness.agentNeverSet)).toEqual({ kind: 'unknown' });
      expect(
        await answer(harness, action, card, {
          answer: 'approve',
          principal: harness.agentNeverSet,
        }),
      ).toEqual({ kind: 'unknown' });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('decides nothing for the credential of a watched client that setup has just set up, until the user turns its cards on', async () => {
    await withCards(async (harness) => {
      const principal = harness.agentNeverSet;
      await setUpWatchedClient(harness, principal.credentialId);
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(await readCard(harness, action, principal)).toEqual({ kind: 'unknown' });
      expect(await answer(harness, action, card, { answer: 'approve', principal })).toEqual({
        kind: 'unknown',
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');

      await setCardApprovals(
        harness,
        { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        principal.credentialId,
      );
      expect(await answer(harness, action, card, { answer: 'approve', principal })).toMatchObject({
        kind: 'decided',
        outcome: 'approved_once',
      });
    });
  });

  it('stops card approvals at the end time the human chose, and the proposal waits for the human route', async () => {
    await withCards(async (harness) => {
      await cardApprovalsFor(harness, {
        kind: 'on',
        cap: { kind: 'none' },
        duration: { kind: 'milliseconds', milliseconds: 3_600_000 },
      });
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      harness.financial.readings.wallClockMilliseconds += 3_600_000;
      harness.financial.readings.monotonicMilliseconds += 3_600_000;

      expect(await readCard(harness, action)).toEqual({ kind: 'unknown' });
      expect(await answer(harness, action, card, { answer: 'approve' })).toEqual({
        kind: 'unknown',
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('shows no card while the clock is uncertain', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      await markTrustedTimeBehind(harness.financial);

      expect(await readCard(harness, action)).toEqual({ kind: 'unknown' });
    });
  });

  it('offers only reject above the agent cap when it is lower than the shared cap, and an approve decides nothing', async () => {
    await withCards(async (harness) => {
      await capAt(harness, '1000');
      await cardApprovalsFor(harness, {
        kind: 'on',
        cap: { kind: 'bounded', amount: DecimalSchema.parse('100') },
        duration: { kind: 'no_end' },
      });
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      expect(card.approve).toBe('above_cap');

      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'above_cap',
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('applies the shared cap when it is lower than the agent cap', async () => {
    await withCards(async (harness) => {
      await capAt(harness, '100');
      await cardApprovalsFor(harness, {
        kind: 'on',
        cap: { kind: 'bounded', amount: DecimalSchema.parse('1000') },
        duration: { kind: 'no_end' },
      });
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(card.approve).toBe('above_cap');
      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'above_cap',
      });
    });
  });

  it('approves at an agent cap equal to the trade', async () => {
    await withCards(async (harness) => {
      await cardApprovalsFor(harness, {
        kind: 'on',
        cap: { kind: 'bounded', amount: DecimalSchema.parse('100.5') },
        duration: { kind: 'no_end' },
      });
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);

      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'decided',
        outcome: 'approved_once',
      });
    });
  });

  it('applies a changed setting to the next card with the same credential', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      expect((await cardOf(harness, action)).approve).toBe('offered');

      await cardApprovalsFor(harness, { kind: 'off' });
      expect(await readCard(harness, action)).toEqual({ kind: 'unknown' });

      await cardApprovalsFor(harness, {
        kind: 'on',
        cap: { kind: 'bounded', amount: DecimalSchema.parse('50') },
        duration: { kind: 'no_end' },
      });
      expect((await cardOf(harness, action)).approve).toBe('above_cap');
    });
  });

  it('shows no card for a proposal that a stop holds, and approves none from an open card, also after the resume', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      await holdWaitingWork(harness.financial);

      expect(await readCard(harness, action)).toEqual({ kind: 'not_asking', action });
      expect(await answer(harness, action, card, { answer: 'approve' })).toEqual({
        kind: 'emergency_stop',
        action,
      });
      expect(await storedState(harness, action)).toBe('awaiting_approval');
    });
  });

  it('stops asking once the proposal is decided', async () => {
    await withCards(async (harness) => {
      const action = await routedProposal(harness);
      const card = await cardOf(harness, action);
      await answer(harness, action, card, { answer: 'approve' });

      expect(await answer(harness, action, card, { answer: 'approve' })).toMatchObject({
        kind: 'not_asking',
      });
    });
  });
});

const authorityPrograms = (harness: CardHarness) =>
  makeFinancialAuthorityPrograms({
    resource: harness.financial.resource,
    access: harness.financial.access,
    clock: harness.financial.clock,
  });

describe('agent card approval settings', () => {
  it('lists every agent with its stored setting while the clock is uncertain, and reports a setting that is on as unknown', async () => {
    await withCards(async (harness) => {
      await markTrustedTimeBehind(harness.financial);

      const listed = await Effect.runPromise(authorityPrograms(harness).listAgentCardApprovals());

      expect(
        [...listed.agents].sort((left, right) => left.displayName.localeCompare(right.displayName)),
      ).toStrictEqual([
        {
          credentialId: harness.agentNeverSet.credentialId,
          displayName: 'Remote agent',
          approvals: { kind: 'off' },
          version: 0,
          state: 'off',
        },
        {
          credentialId: harness.agent.credentialId,
          displayName: 'Trading agent',
          approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null },
          version: 1,
          state: 'unknown',
        },
      ]);
    });
  });

  it('turns card approvals off while the clock is uncertain', async () => {
    await withCards(async (harness) => {
      await markTrustedTimeBehind(harness.financial);

      await expect(
        Effect.runPromise(
          authorityPrograms(harness).setAgentCardApprovals({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: enrolledHuman,
            credentialId: harness.agent.credentialId,
            request: { kind: 'off' },
            expectedVersion: 1,
          }),
        ),
      ).resolves.toStrictEqual({
        kind: 'set',
        credentialId: harness.agent.credentialId,
        setting: { approvals: { kind: 'off' }, version: 2 },
      });
    });
  });

  it('answers clock_uncertain when the human turns card approvals on while the clock is uncertain, and stores no setting and no audit record', async () => {
    await withCards(async (harness) => {
      await markTrustedTimeBehind(harness.financial);
      const audited = () =>
        harness.financial.query('SELECT id FROM stendar_audit_records WHERE event_type = ?', [
          'authority.agent-card-approvals.set',
        ]);
      const auditedBefore = await audited();

      await expect(
        Effect.runPromise(
          authorityPrograms(harness).setAgentCardApprovals({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: enrolledHuman,
            credentialId: harness.agentNeverSet.credentialId,
            request: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
            expectedVersion: 0,
          }),
        ),
      ).resolves.toMatchObject({ kind: 'clock_uncertain' });
      const listed = await Effect.runPromise(authorityPrograms(harness).listAgentCardApprovals());
      expect(
        listed.agents.find((agent) => agent.credentialId === harness.agentNeverSet.credentialId),
      ).toMatchObject({ approvals: { kind: 'off' }, version: 0 });
      await expect(audited()).resolves.toStrictEqual(auditedBefore);
    });
  });

  it('turns card approvals on until the absolute end time the caller names', async () => {
    await withCards(async (harness) => {
      const endsAt = iso(harness.financial.readings.wallClockMilliseconds + 3_600_000);

      await expect(
        setCardApprovals(harness, {
          kind: 'on',
          cap: { kind: 'none' },
          duration: { kind: 'until', endsAt },
        }),
      ).resolves.toMatchObject({
        kind: 'set',
        setting: { approvals: { kind: 'on', endsAt }, version: 2 },
      });
    });
  });

  it('refuses an end time that has already passed and leaves the setting as it was', async () => {
    await withCards(async (harness) => {
      const endsAt = iso(harness.financial.readings.wallClockMilliseconds);

      await expect(
        setCardApprovals(harness, {
          kind: 'on',
          cap: { kind: 'none' },
          duration: { kind: 'until', endsAt },
        }),
      ).resolves.toStrictEqual({ kind: 'end_time_out_of_range' });
      await expect(setCardApprovals(harness, { kind: 'off' })).resolves.toMatchObject({
        setting: { version: 2 },
      });
    });
  });

  it('refuses an end time further away than the longest duration card approvals allow', async () => {
    await withCards(async (harness) => {
      const endsAt = iso(harness.financial.readings.wallClockMilliseconds + 366 * day);

      await expect(
        setCardApprovals(harness, {
          kind: 'on',
          cap: { kind: 'none' },
          duration: { kind: 'until', endsAt },
        }),
      ).resolves.toStrictEqual({ kind: 'end_time_out_of_range' });
    });
  });

  it('lists an unrevoked credential that has expired under expired, with its stored setting, and leaves it out of the agents', async () => {
    await withCards(async (harness) => {
      harness.financial.readings.wallClockMilliseconds += day;
      harness.financial.readings.monotonicMilliseconds += day;

      const listed = await Effect.runPromise(authorityPrograms(harness).listAgentCardApprovals());

      expect(listed.agents).toStrictEqual([]);
      expect(
        [...listed.expired].sort((left, right) =>
          left.displayName.localeCompare(right.displayName),
        ),
      ).toStrictEqual([
        {
          credentialId: harness.agentNeverSet.credentialId,
          displayName: 'Remote agent',
          approvals: { kind: 'off' },
          version: 0,
          state: 'off',
        },
        {
          credentialId: harness.agent.credentialId,
          displayName: 'Trading agent',
          approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null },
          version: 1,
          state: 'on',
        },
      ]);
    });
  });

  it('answers unknown_credential when the human sets card approvals for an expired credential', async () => {
    await withCards(async (harness) => {
      harness.financial.readings.wallClockMilliseconds += day;
      harness.financial.readings.monotonicMilliseconds += day;

      await expect(setCardApprovals(harness, { kind: 'off' })).resolves.toStrictEqual({
        kind: 'unknown_credential',
      });
    });
  });
});
