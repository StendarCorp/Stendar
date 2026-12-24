import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionRow } from '@stendar/control/actions/assembly';
import type { PlanDraft } from '@stendar/control/actions';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  createProposalOperations,
  type ProposalOperationDependencies,
} from '@stendar/control/authority/financial-operations';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  ProposalDecisionPromptSchema,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  createProposalAssignmentReader,
  insertProposalAssignment,
} from '@stendar/control/authority/proposals/assembly';
import { canonicalJsonBytes, EffectFactsSchema } from '@stendar/control/contracts';
import {
  listScopedOperations,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type HumanSessionPrincipalContext,
  type InvocationDispatchResult,
  type NonHumanCredentialPrincipalContext,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  makeProposalRoutingRetry,
  proposalApprovalOf,
} from '@stendar/control/coordination/proposal-decision';
import { humanId } from '@stendar/control/identity';
import { createIdentityOwner } from '@stendar/control/identity/assembly';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import type { PassphraseDerivationResource } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const secret = 'abcdefghijklmno';
const runtime = 'runtime-proposal-operations';
const operationContractDigest = 'e'.repeat(64);
const authorityActive = [{ family: 'authority', status: 'active' as const, restoringUnit: null }];
const secondHuman = humanId('human-2');

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const storedMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange',
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: '2026-10-08T12:15:00.000Z',
};

const draft: PlanDraft = {
  effectType: 'exchange',
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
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

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const humanPrincipal = (id: string, sessionId: string): HumanSessionPrincipalContext =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: id,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId,
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

interface OperationsHarness {
  readonly financial: FinancialHarness;
  readonly operations: readonly OperationDefinition[];
  readonly invoke: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: unknown,
  ) => Promise<unknown>;
  readonly scoped: (principal: VerifiedPrincipalContext) => readonly string[];
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly human: HumanSessionPrincipalContext;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly nextRequestId: () => string;
}

const createTables = (financial: FinancialHarness, route: boolean) =>
  financial.write((context) => {
    for (const definition of [
      AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
      ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
      ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
    ]) {
      financial.access.execute(context, definition.createStatement);
    }
    if (route) installGlobalRouteOn(financial, context);
  });

const installGlobalRouteOn = (
  financial: FinancialHarness,
  context: Parameters<Parameters<FinancialHarness['write']>[0]>[0],
) =>
  commitEnrollmentGlobalRoute(context, {
    access: financial.access,
    choice: 'global',
    humanId: enrolledHuman,
    attemptId: 'proposal-operations-route',
  });

const issueAgent = async (financial: FinancialHarness) => {
  const credential = await financial.write((context) => {
    const issued = createCredentialOwner({
      access: financial.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes: ['actions:propose'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
    return issued.credential.id;
  });
  return NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent-1',
    principalKind: 'agent',
    credentialId: credential,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose'],
  });
};

const withOperations = <A>(
  run: (harness: OperationsHarness) => Promise<A>,
  options: { readonly route?: boolean } = {},
): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await createTables(financial, options.route ?? true);
    const agent = await issueAgent(financial);
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const admission = yield* acquireAuthenticationAdmissionController();
          const identity = createIdentityOwner({
            resource: financial.resource,
            access: financial.access,
            derivation,
            clock: financial.clock,
            admission,
          });
          yield* commitEnrolledPassphrase({
            resource: financial.resource,
            access: financial.access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
          const sessions = yield* acquireHumanSessions({
            resource: financial.resource,
            access: financial.access,
            verifyPassphrase: identity.verifyPassphrase,
            clock: financial.clock,
            admissionEpoch: { epoch: 1, instanceId: runtime },
            permittedScopes: ['audit:read'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const { privateKey, publicKey } = generateKeyPairSync('ed25519');
          const begun = yield* sessions.beginAuthentication({
            humanId: enrolledHuman,
            clientPublicKey: rawPublicKey(publicKey),
          });
          if (begun.kind !== 'challenge') throw new Error(`expected authentication ${begun.kind}`);
          const authenticated = yield* sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: begun.challengeId,
                challenge: begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          });
          if (authenticated.kind !== 'authenticated') {
            throw new Error(`expected a session ${authenticated.kind}`);
          }
          const decisions = makeProposalDecision({
            resource: financial.resource,
            access: financial.access,
            clock: financial.clock,
            sessions,
          });
          const retry = makeProposalRoutingRetry({
            resource: financial.resource,
            access: financial.access,
            clock: financial.clock,
            materialBuilders: { exchange: exchangeMaterial },
            runtimeInstanceId: runtime,
          });
          const dependencies: ProposalOperationDependencies = {
            beginProposalDecision: decisions.beginProposalDecision,
            decideProposal: decisions.decideProposal,
            retryProposalRouting: retry.retryProposalRouting,
            assignments: createProposalAssignmentReader({
              resource: financial.resource,
              access: financial.access,
              now: () => financial.readings.wallClockMilliseconds,
              approvalOf: proposalApprovalOf({ access: financial.access }),
            }),
          };
          const operations = createProposalOperations(
            dependencies,
          ) as readonly OperationDefinition[];
          const registry = makeOperationRegistry(operations, {
            mintCatalogRevision: () => 'catalog_authority_proposals',
          });
          const dispatcher = makeOperationDispatcher({
            registry,
            capabilityActivations: authorityActive,
            disclosureProfiles: Object.fromEntries(
              operations.map((operation) => [
                operation.contract.access.disclosureProfile,
                (output: unknown) => output,
              ]),
            ),
          });
          let traceNumber = 0;
          let requestNumber = 0;
          const invoke = async (
            principal: VerifiedPrincipalContext,
            operationId: string,
            input: unknown,
          ): Promise<unknown> => {
            const published = registry.snapshot.operations.find(
              (entry) => entry.operationId === operationId,
            );
            if (published === undefined) throw new Error(`missing operation ${operationId}`);
            traceNumber += 1;
            const result: InvocationDispatchResult = await Effect.runPromise(
              dispatcher.dispatch({
                principal,
                operation: OperationReferenceSchema.parse({
                  revision: 'operation-reference.v1',
                  kind: 'operation-reference',
                  operationId: published.operationId,
                  contractVersion: published.contractVersion,
                  inputDigest: published.inputDigest,
                  outputDigest: published.outputDigest,
                  contractDigest: published.contractDigest,
                }),
                input,
                trace: TraceCorrelationSchema.parse({
                  revision: 'trace-correlation.v1',
                  kind: 'trace-correlation',
                  traceId: `trace-proposal-${traceNumber}`,
                  requestId: `request-proposal-${traceNumber}`,
                }),
              }),
            );
            if (result.kind !== 'normalized-result') {
              throw new Error(`expected a normalized result ${JSON.stringify(result)}`);
            }
            return result.output;
          };
          return yield* Effect.promise(() =>
            run({
              financial,
              operations,
              invoke,
              scoped: (principal) =>
                listScopedOperations(registry, principal, authorityActive).map(
                  (operation) => operation.operationId,
                ),
              session: authenticated.session,
              privateKey,
              human: humanPrincipal('human-1', authenticated.session.sessionId),
              agent,
              nextRequestId: () => {
                requestNumber += 1;
                return `proposal-operation-${String(requestNumber)}`;
              },
            }),
          );
        }),
      ),
    );
  });

const accept = async (harness: OperationsHarness, key: string): Promise<ActionRow> => {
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
        idempotencyKey: key,
        callerRequestId: `caller-${key}`,
        explanation: null,
        operationContractDigest,
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal awaiting approval');
  }
  return result.action;
};

interface ListedProposal {
  readonly actionId: string;
  readonly actionVersion: number;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanAuthorityEpoch: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly material: unknown;
  readonly assignedAt: string;
  readonly approval: string;
}

interface ListedPage {
  readonly kind: 'listed';
  readonly proposals: readonly ListedProposal[];
  readonly nextCursor: string | null;
}

const list = async (
  harness: OperationsHarness,
  input: { readonly cursor?: string; readonly limit?: number } = {},
  principal: VerifiedPrincipalContext = harness.human,
): Promise<ListedPage> => {
  const page = (await harness.invoke(principal, 'authority.proposal-assignments.list', input)) as
    | ListedPage
    | { readonly kind: 'invalid-request' };
  if (page.kind !== 'listed') throw new Error('expected a listed page');
  return page;
};

const challengeMaterialOf = (proposal: ListedProposal) =>
  proposalDecisionChallengeMaterial({
    actionId: proposal.actionId,
    actionVersion: proposal.actionVersion,
    planDigest: proposal.planDigest,
    materialDigest: proposal.materialDigest,
    assignmentVersion: proposal.assignmentVersion,
    decisionEpoch: proposal.decisionEpoch,
    humanAuthorityEpoch: proposal.humanAuthorityEpoch,
  });

const proofFor = (harness: OperationsHarness, material: Readonly<Record<string, number>>) => {
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
  });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: harness.nextRequestId(),
    clientTimestamp: iso(financialStart),
  };
  return {
    ...fields,
    signature: base64url(signBytes(sessionProofSigningBytes(fields), harness.privateKey)),
  };
};

interface Begun {
  readonly kind: 'begun';
  readonly challengeId: string;
  readonly challenge: string;
  readonly expiresAt: string;
  readonly prompt: unknown;
  readonly expected: {
    readonly actionVersion: number;
    readonly planDigest: string;
    readonly assignmentVersion: number;
  };
}

const begin = async (harness: OperationsHarness, proposal: ListedProposal): Promise<Begun> => {
  const begun = (await harness.invoke(harness.human, 'authority.proposal-decision.begin', {
    actionId: proposal.actionId,
    outcome: 'approved_once',
    sessionId: harness.session.sessionId,
    proof: proofFor(harness, challengeMaterialOf(proposal)),
  })) as Begun | { readonly kind: string };
  if (begun.kind !== 'begun' || !('challengeId' in begun)) {
    throw new Error(`expected a begun decision ${begun.kind}`);
  }
  return begun;
};

const decisionFields = (harness: OperationsHarness, proposal: ListedProposal, begun: Begun) => ({
  sessionId: harness.session.sessionId,
  challengeId: begun.challengeId,
  challenge: begun.challenge,
  signature: base64url(
    signBytes(
      decisionChallengeSigningBytes({
        challengeId: begun.challengeId,
        challenge: new Uint8Array(Buffer.from(begun.challenge, 'hex')),
        operation: PROPOSAL_DECISION_DECIDE_OPERATION,
        materialVersions: challengeMaterialOf(proposal),
        humanId: harness.session.humanId,
        admissionEpoch: harness.session.admissionEpoch,
        runtimeInstanceId: harness.session.runtimeInstanceId,
      }),
      harness.privateKey,
    ),
  ),
});

const approveInput = (
  harness: OperationsHarness,
  proposal: ListedProposal,
  begun: Begun,
  overrides: { readonly expectedActionVersion?: number } = {},
) => ({
  actionId: proposal.actionId,
  expectedActionVersion: overrides.expectedActionVersion ?? begun.expected.actionVersion,
  expectedPlanDigest: begun.expected.planDigest,
  expectedAssignmentVersion: begun.expected.assignmentVersion,
  pinPolicyRevision: false,
  approvalValidity: null,
  ...decisionFields(harness, proposal, begun),
});

const declineInput = (
  harness: OperationsHarness,
  proposal: ListedProposal,
  begun: Begun,
  outcome: string,
) => ({
  actionId: proposal.actionId,
  expectedActionVersion: begun.expected.actionVersion,
  expectedPlanDigest: begun.expected.planDigest,
  expectedAssignmentVersion: begun.expected.assignmentVersion,
  outcome,
  ...decisionFields(harness, proposal, begun),
});

const pendingThenRouted = async (harness: OperationsHarness): Promise<ActionRow> => {
  const action = await accept(harness, 'proposal-pending');
  if (action.record.pendingReason !== 'approval_destination_unavailable') {
    throw new Error('expected a proposal pending with approval_destination_unavailable');
  }
  await harness.financial.write((context) => installGlobalRouteOn(harness.financial, context));
  return action;
};

const assignToSecondHuman = (harness: OperationsHarness, actionId: string) =>
  harness.financial.write((context) =>
    insertProposalAssignment(context, {
      access: harness.financial.access,
      actionId,
      actionVersion: 1,
      planDigest: 'a'.repeat(64),
      material: storedMaterial,
      materialDigest: 'c'.repeat(64),
      route: {
        selectorKey: 'global',
        revision: 1,
        humanId: secondHuman,
        epoch: 1,
        fallback: { kind: 'none' },
      },
      cause: 'proposal_accepted',
      runtimeInstanceId: runtime,
      recordedAt: iso(financialStart),
    }),
  );

afterEach(() => {
  removeFinancialDatabases();
});

describe('authority proposal decision operations', () => {
  it('let the assigned human list one pending proposal, begin with a session proof, and decide approved_once into scheduled, leaving the list empty', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-decide');
      const pending = await list(harness);
      expect(pending.proposals.map((proposal) => proposal.actionId)).toEqual([action.record.id]);
      const [proposal] = pending.proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');

      const begun = await begin(harness, proposal);
      const decided = await harness.invoke(
        harness.human,
        'authority.proposal-decision.approve',
        approveInput(harness, proposal, begun),
      );

      expect(decided).toEqual({
        kind: 'decided',
        outcome: 'approved_once',
        actionId: action.record.id,
        version: 2,
        state: 'scheduled',
      });
      expect(await list(harness)).toEqual({ kind: 'listed', proposals: [], nextCursor: null });
    });
  });

  it('return a begin prompt that parses as a proposal decision prompt offering the three proposal outcomes over the stored material', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-prompt');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');

      const begun = await begin(harness, proposal);
      const prompt = ProposalDecisionPromptSchema.parse(begun.prompt);
      const [stored] = await harness.financial.query(
        'SELECT material_json FROM stendar_authority_proposal_assignments WHERE action_id = ?',
        [action.record.id],
      );

      expect(prompt.allowedDecisions).toEqual(['approved_once', 'changes_requested', 'rejected']);
      expect(prompt.material).toEqual(JSON.parse(String(stored?.material_json)));
      expect(prompt.material).toEqual(storedMaterial);
      expect(begun.expected).toEqual({
        actionVersion: action.record.version,
        planDigest: action.record.planDigest,
        assignmentVersion: 1,
      });
    });
  });

  it('issue the decision challenge as 64 lowercase hex characters and decide approved_once with it', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-hex');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');

      const begun = await begin(harness, proposal);
      const decided = await harness.invoke(
        harness.human,
        'authority.proposal-decision.approve',
        approveInput(harness, proposal, begun),
      );

      expect(begun.challenge).toMatch(/^[0-9a-f]{64}$/u);
      expect(decided).toMatchObject({ kind: 'decided', actionId: action.record.id });
    });
  });

  it('refuse to begin a decision that names no outcome, or one that Stendar does not know, and begin it once it names one', async () => {
    await withOperations(async (harness) => {
      await accept(harness, 'proposal-unnamed-outcome');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');
      const beginWith = (outcome: Readonly<Record<string, unknown>>) =>
        harness.invoke(harness.human, 'authority.proposal-decision.begin', {
          actionId: proposal.actionId,
          sessionId: harness.session.sessionId,
          proof: proofFor(harness, challengeMaterialOf(proposal)),
          ...outcome,
        });

      for (const outcome of [{}, { outcome: 'approve' }, { outcome: null }]) {
        await expect(beginWith(outcome)).rejects.toThrow(/INPUT_INVALID/u);
      }
      expect(await beginWith({ outcome: 'rejected' })).toMatchObject({ kind: 'begun' });
    });
  });

  it('refuse a decide whose challenge is not exactly 64 lowercase hex characters and keep the challenge for a well-formed decide', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-malformed-challenge');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');
      const begun = await begin(harness, proposal);
      const input = approveInput(harness, proposal, begun);
      const bytes = Buffer.from(begun.challenge, 'hex');

      for (const challenge of [
        bytes.toString('base64url'),
        begun.challenge.toUpperCase(),
        begun.challenge.slice(1),
        `${begun.challenge}0`,
        `g${begun.challenge.slice(1)}`,
      ]) {
        await expect(
          harness.invoke(harness.human, 'authority.proposal-decision.approve', {
            ...input,
            challenge,
          }),
        ).rejects.toThrow(/INPUT_INVALID/u);
      }
      expect(
        await harness.invoke(harness.human, 'authority.proposal-decision.approve', input),
      ).toMatchObject({ kind: 'decided', actionId: action.record.id });
    });
  });

  it('let the assigned human decline a proposal as rejected through the decline operation into denied, leaving the list empty', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-decline');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');

      const begun = await begin(harness, proposal);
      const declined = await harness.invoke(
        harness.human,
        'authority.proposal-decision.decline',
        declineInput(harness, proposal, begun, 'rejected'),
      );

      expect(declined).toEqual({
        kind: 'decided',
        outcome: 'rejected',
        actionId: action.record.id,
        version: 2,
        state: 'denied',
      });
      expect(await list(harness)).toEqual({ kind: 'listed', proposals: [], nextCursor: null });
    });
  });

  it('refuse an approved_once outcome on the decline operation as invalid input and keep the proposal awaiting approval, so only the approve operation spends authority', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-decline-approve');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');
      const begun = await begin(harness, proposal);

      await expect(
        harness.invoke(
          harness.human,
          'authority.proposal-decision.decline',
          declineInput(harness, proposal, begun, 'approved_once'),
        ),
      ).rejects.toThrow(/INPUT_INVALID/u);
      expect(
        await harness.financial.query(
          'SELECT version, state FROM stendar_actions_records WHERE id = ?',
          [action.record.id],
        ),
      ).toEqual([{ version: 1, state: 'awaiting_approval' }]);
    });
  });

  it('report action_stale with the current version and state when the decision names the prior action version', async () => {
    await withOperations(
      async (harness) => {
        const action = await pendingThenRouted(harness);
        await harness.invoke(harness.human, 'authority.proposal-routing.retry', {
          actionId: action.record.id,
          expectedActionVersion: action.record.version,
        });
        const [proposal] = (await list(harness)).proposals;
        if (proposal === undefined) throw new Error('expected one listed proposal');
        const begun = await begin(harness, proposal);

        const stale = await harness.invoke(
          harness.human,
          'authority.proposal-decision.approve',
          approveInput(harness, proposal, begun, { expectedActionVersion: 1 }),
        );

        expect(stale).toEqual({
          kind: 'action_stale',
          actionId: action.record.id,
          version: 2,
          state: 'awaiting_approval',
        });
        expect(await list(harness)).toMatchObject({
          proposals: [{ actionId: action.record.id }],
        });
      },
      { route: false },
    );
  });

  it('assign a proposal pending with approval_destination_unavailable at assignment version 1 once a global route exists', async () => {
    await withOperations(
      async (harness) => {
        const action = await pendingThenRouted(harness);

        const retried = await harness.invoke(harness.human, 'authority.proposal-routing.retry', {
          actionId: action.record.id,
          expectedActionVersion: action.record.version,
        });

        expect(retried).toEqual({
          kind: 'assigned',
          actionId: action.record.id,
          version: 2,
          state: 'awaiting_approval',
          assignmentVersion: 1,
        });
        expect((await list(harness)).proposals).toMatchObject([
          { actionId: action.record.id, actionVersion: 2, assignmentVersion: 1 },
        ]);
      },
      { route: false },
    );
  });
});

describe('authority proposal operation visibility', () => {
  it('hide all five proposal operations from a non-human principal in scoped discovery while the human sees them', async () => {
    await withOperations(async (harness) => {
      expect(harness.scoped(harness.agent)).toEqual([]);
      expect([...harness.scoped(harness.human)].sort()).toEqual([
        'authority.proposal-assignments.list',
        'authority.proposal-decision.approve',
        'authority.proposal-decision.begin',
        'authority.proposal-decision.decline',
        'authority.proposal-routing.retry',
      ]);
    });
  });

  it('return unknown from begin, approve, decline, and retry and refuse the list for a non-human context, leaving the proposal undecided', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-agent');
      const [proposal] = (await list(harness)).proposals;
      if (proposal === undefined) throw new Error('expected one listed proposal');
      const handler = (operationId: string) => {
        const operation = harness.operations.find(
          (candidate) => candidate.contract.operationId === operationId,
        );
        if (operation === undefined) throw new Error(`missing operation ${operationId}`);
        return (input: unknown) =>
          operation.handler(operation.contract.input.parse(input), harness.agent);
      };
      const begun = await begin(harness, proposal);

      expect(
        await handler('authority.proposal-decision.begin')({
          actionId: action.record.id,
          outcome: 'approved_once',
          sessionId: harness.session.sessionId,
          proof: proofFor(harness, challengeMaterialOf(proposal)),
        }),
      ).toEqual({ kind: 'unknown' });
      expect(
        await handler('authority.proposal-decision.approve')(
          approveInput(harness, proposal, begun),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(
        await handler('authority.proposal-decision.decline')(
          declineInput(harness, proposal, begun, 'rejected'),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(
        await handler('authority.proposal-routing.retry')({
          actionId: action.record.id,
          expectedActionVersion: action.record.version,
        }),
      ).toEqual({ kind: 'unknown' });
      await expect(handler('authority.proposal-assignments.list')({})).rejects.toThrow(TypeError);
      expect(
        await harness.financial.query(
          'SELECT version, state FROM stendar_actions_records WHERE id = ?',
          [action.record.id],
        ),
      ).toEqual([{ version: 1, state: 'awaiting_approval' }]);
    });
  });
});

describe('authority proposal assignment list', () => {
  it('never show another human their peer assignment, in either direction', async () => {
    await withOperations(async (harness) => {
      const mine = await accept(harness, 'proposal-mine');
      const theirs = `act_${'9'.repeat(32)}`;
      await assignToSecondHuman(harness, theirs);

      expect((await list(harness)).proposals.map((proposal) => proposal.actionId)).toEqual([
        mine.record.id,
      ]);
      expect(
        (await list(harness, {}, humanPrincipal('human-2', 'session-human-2'))).proposals.map(
          (proposal) => proposal.actionId,
        ),
      ).toEqual([theirs]);
    });
  });

  it('list each proposal with the decision epoch and human authority epoch of its stored assignment', async () => {
    await withOperations(async (harness) => {
      const action = await accept(harness, 'proposal-epochs');
      const [proposal] = (await list(harness)).proposals;
      const [stored] = await harness.financial.query(
        'SELECT decision_epoch, human_authority_epoch, assignment_version, material_digest FROM stendar_authority_proposal_assignments WHERE action_id = ?',
        [action.record.id],
      );

      expect(proposal).toMatchObject({
        actionId: action.record.id,
        actionVersion: action.record.version,
        planDigest: action.record.planDigest,
        decisionEpoch: stored?.decision_epoch,
        humanAuthorityEpoch: stored?.human_authority_epoch,
        assignmentVersion: stored?.assignment_version,
        materialDigest: stored?.material_digest,
        material: storedMaterial,
        approval: 'offered',
      });
    });
  });

  it('trim a page of large material under the 65,536-byte output bound and continue through every proposal exactly once', async () => {
    await withOperations(async (harness) => {
      const largeMaterial = {
        ...storedMaterial,
        lines: Array.from({ length: 32 }, (_, index) => ({
          label: `Line ${String(index)}`,
          value: 'v'.repeat(256),
          disclosureClass: 'terms',
        })),
      };
      const actionIds = Array.from(
        { length: 12 },
        (_, index) => `act_${index.toString(16).padStart(32, '0')}`,
      );
      await harness.financial.write((context) => {
        for (const [index, actionId] of actionIds.entries()) {
          insertProposalAssignment(context, {
            access: harness.financial.access,
            actionId,
            actionVersion: 1,
            planDigest: 'a'.repeat(64),
            material: largeMaterial,
            materialDigest: 'c'.repeat(64),
            route: {
              selectorKey: 'global',
              revision: 1,
              humanId: enrolledHuman,
              epoch: 1,
              fallback: { kind: 'none' },
            },
            cause: 'proposal_accepted',
            runtimeInstanceId: runtime,
            recordedAt: iso(financialStart + index * 1_000),
          });
        }
      });

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await list(harness, cursor === undefined ? {} : { cursor });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65_536);
        seen.push(...page.proposals.map((proposal) => proposal.actionId));
        cursor = page.nextCursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined);

      expect(pages).toBeGreaterThan(1);
      expect(seen).toEqual([...actionIds].reverse());
    });
  });

  it('disclose every continuation cursor, never mistaking its random seal for a recovery code', async () => {
    await withOperations(async (harness) => {
      await harness.financial.write((context) => {
        for (const index of [0, 1]) {
          insertProposalAssignment(context, {
            access: harness.financial.access,
            actionId: `act_${index.toString(16).padStart(32, '0')}`,
            actionVersion: 1,
            planDigest: 'a'.repeat(64),
            material: storedMaterial,
            materialDigest: 'c'.repeat(64),
            route: {
              selectorKey: 'global',
              revision: 1,
              humanId: enrolledHuman,
              epoch: 1,
              fallback: { kind: 'none' },
            },
            cause: 'proposal_accepted',
            runtimeInstanceId: runtime,
            recordedAt: iso(financialStart + index * 1_000),
          });
        }
      });

      const cursors = new Set<string>();
      for (let listing = 0; listing < 6_000; listing += 1) {
        harness.financial.readings.wallClockMilliseconds += 1;
        const page = await list(harness, { limit: 1 });
        if (page.nextCursor === null) throw new Error('expected a continuation cursor');
        cursors.add(page.nextCursor);
      }

      expect(cursors.size).toBe(6_000);
    });
  }, 120_000);

  it('page newest first with a cursor that expires after ten minutes and is refused for another human', async () => {
    await withOperations(async (harness) => {
      const older = await accept(harness, 'proposal-older');
      harness.financial.readings.wallClockMilliseconds += 1_000;
      harness.financial.readings.monotonicMilliseconds += 1_000;
      const newer = await accept(harness, 'proposal-newer');

      const first = await list(harness, { limit: 1 });
      expect(first.proposals.map((proposal) => proposal.actionId)).toEqual([newer.record.id]);
      if (first.nextCursor === null) throw new Error('expected a continuation cursor');
      expect(
        await harness.invoke(
          humanPrincipal('human-2', 'session-human-2'),
          'authority.proposal-assignments.list',
          { cursor: first.nextCursor },
        ),
      ).toEqual({ kind: 'invalid-request' });
      const second = await list(harness, { cursor: first.nextCursor, limit: 1 });
      expect(second).toMatchObject({
        proposals: [{ actionId: older.record.id }],
        nextCursor: null,
      });

      harness.financial.readings.wallClockMilliseconds += 600_000;
      expect(
        await harness.invoke(harness.human, 'authority.proposal-assignments.list', {
          cursor: first.nextCursor,
        }),
      ).toEqual({ kind: 'invalid-request' });
    });
  });
});
