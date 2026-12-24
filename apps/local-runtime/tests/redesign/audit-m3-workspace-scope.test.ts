import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionRow } from '@stendar/control/actions/assembly';
import type { StoredPlan } from '@stendar/control/actions';
import type { ProviderEvidence } from '@stendar/control/actions';
import {
  AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX,
  type AuditRecord,
  type AuditService,
} from '@stendar/control/audit';
import {
  createFilesystemAuditExportDirectory,
  makeAuditPersistence,
  makeAuditService,
} from '@stendar/control/audit/assembly';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import { PROPOSAL_DECISION_TABLE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import { ObservationBatchSchema } from '@stendar/control/books';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeOutcomeRecording } from '@stendar/control/coordination/outcome-recording';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  type ProposalDecisionPrograms,
} from '@stendar/control/coordination/proposal-decision';
import { makeStartupObservation } from '@stendar/control/coordination/restart-classification';
import { DEFAULT_WORKSPACE_ID } from '@stendar/control/identity';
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
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import {
  runtimeInstanceId,
  type PassphraseDerivationResource,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import type { ProtectedSecretValueStore } from '@stendar/control/resources/protected-secret-custody';
import { writeEnrolledEvidenceSigningLineage } from '../../../../control/tests/support/audit-chain.js';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const runtime = 'runtime-audit-scope';
const secret = 'abcdefghijklmno';
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const operationContractDigest = 'd'.repeat(64);
const otherWorkspace = 'workspace-beta';

const flowEvents = [
  'action.proposal.accepted',
  'authority.proposal-decision.decided',
  'action.attempt.recorded',
  'action.cancellation.requested',
  'action.outcome.recorded',
] as const;

const exportDirectories: string[] = [];

afterEach(() => {
  removeFinancialDatabases();
  for (const directory of exportDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const envelopeIn = (workspaceId: string): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId,
    accountId: 'venue-account-1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '1',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: '0.04',
    feeRate: null,
    completion: { kind: 'exact', quantity: '10' },
    executionBinding: {
      bindingId,
      revision: 1,
      capabilityDigest: 'ab'.repeat(32),
      connectorId: null,
    },
    executionPosture: posture,
    requiredRecoveryStrength: 'conclusive_lookup',
    validUntil: iso(financialStart + 900_000),
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });

const agentIn = (workspaceId: string, credentialId: string): NonHumanCredentialPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent-1',
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId,
    scopes: ['actions:propose', 'actions:cancel'],
  });

const humanIn = (workspaceId: string) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-1',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId: 'session-human-1',
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId,
    scopes: [],
  });

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const createStore = (): ProtectedSecretValueStore => {
  const values = new Map<string, string>();
  return {
    get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.sync(() => {
        values.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
  };
};

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

interface World {
  readonly financial: FinancialHarness;
  readonly fence: Fence;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly audit: AuditService;
  readonly enrollEvidenceSigningLineage: (createdAt: string) => Promise<unknown>;
  readonly decisions: ProposalDecisionPrograms;
  readonly exportDirectory: string;
}

const lifecycleAccess = (financial: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    financial.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: financial.access.execute,
});

const dependencies = (financial: FinancialHarness) => ({
  resource: financial.resource,
  access: financial.access,
  clock: financial.clock,
});

const withWorld = <A>(run: (world: World) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    const fence = await financial.write((context) => {
      for (const definition of [
        AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'audit-scope-route',
      });
      return {
        admissionEpoch: commitAdmissionEpoch(context, {
          access: lifecycleAccess(financial),
          instanceId: runtime,
          recordedAt: iso(financialStart),
        }).epoch,
        executionGeneration: advanceExecutionGeneration(context, {
          access: lifecycleAccess(financial),
          ownerId: runtimeInstanceId(runtime),
          recordedAt: iso(financialStart),
        }),
      };
    });
    const credential = await financial.write((context) => {
      const issued = createCredentialOwner({
        access: financial.access,
        scopes: ['actions:propose', 'actions:cancel'],
      }).issueCredential(context, {
        kind: 'agent',
        displayName: 'Trading agent',
        decidingHumanId: enrolledHuman,
        decisionReference: decisionReference('decision-agent'),
        scopes: ['actions:propose', 'actions:cancel'],
        issuedAt: iso(financialStart),
        expiresAt: iso(financialStart + day),
      });
      if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
      return issued.credential.id;
    });
    const exportDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-scope-'));
    exportDirectories.push(exportDirectory);
    const custody = createProtectedSecretCustodyResource(createStore());
    const auditPersistence = makeAuditPersistence({
      resource: financial.resource,
      access: financial.access,
    });
    const audit = makeAuditService({
      custody,
      exportDirectory: createFilesystemAuditExportDirectory(exportDirectory),
      persistence: auditPersistence,
      resource: financial.resource,
    });
    const enrollEvidenceSigningLineage = (createdAt: string) =>
      Effect.runPromise(
        writeEnrolledEvidenceSigningLineage({
          custody,
          persistence: auditPersistence,
          resource: financial.resource,
          createdAt,
        }),
      );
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
            admissionEpoch: { epoch: fence.admissionEpoch, instanceId: runtime },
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
                admissionEpoch: fence.admissionEpoch,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          });
          if (authenticated.kind !== 'authenticated') {
            throw new Error(`expected a session ${authenticated.kind}`);
          }
          const decisions = makeProposalDecision({ ...dependencies(financial), sessions });
          return yield* Effect.promise(() =>
            run({
              financial,
              fence,
              agent: agentIn(DEFAULT_WORKSPACE_ID, credential),
              session: authenticated.session,
              privateKey,
              audit,
              enrollEvidenceSigningLineage,
              decisions,
              exportDirectory,
            }),
          );
        }),
      ),
    );
  });

const storePlan = async (
  financial: FinancialHarness,
  agent: NonHumanCredentialPrincipalContext,
  workspaceId: string,
): Promise<StoredPlan> => {
  const envelope = envelopeIn(workspaceId);
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(financial))(agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope,
        digest: exchangePlanDigestV2(envelope),
        effectFacts: exchangeEffectFactsV2(envelope),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: envelope.validUntil,
      },
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return stored.plan;
};

const decisionMaterial = async (financial: FinancialHarness, action: ActionRow) => {
  const row = (
    await financial.query(
      'SELECT material_digest, assignment_version, decision_epoch, human_authority_epoch FROM stendar_authority_proposal_assignments WHERE action_id = ? AND status = ?',
      [action.record.id, 'active'],
    )
  )[0];
  if (row === undefined) throw new Error('expected an active assignment');
  return proposalDecisionChallengeMaterial({
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: String(row.material_digest),
    assignmentVersion: Number(row.assignment_version),
    decisionEpoch: Number(row.decision_epoch),
    humanAuthorityEpoch: Number(row.human_authority_epoch),
  });
};

const approve = async (
  world: World,
  action: ActionRow,
  workspaceId: string,
): Promise<ActionRow> => {
  const { financial, session, privateKey, decisions: programs } = world;
  const material = await decisionMaterial(financial, action);
  const proofFields = {
    runtimeInstanceId: session.runtimeInstanceId,
    sessionId: session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256')
      .update(
        canonicalJsonBytes({
          materialVersions: material,
          operation: PROPOSAL_DECISION_DECIDE_OPERATION,
        }),
      )
      .digest('hex'),
    requestId: 'audit-scope-decision-1',
    clientTimestamp: iso(financialStart),
  };
  const begun = await Effect.runPromise(
    programs.beginProposalDecision({
      principal: humanIn(workspaceId),
      actionId: action.record.id,
      outcome: 'approved_once',
      sessionId: session.sessionId,
      proof: {
        ...proofFields,
        signature: signBytes(sessionProofSigningBytes(proofFields), privateKey),
      },
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
  const decided = await Effect.runPromise(
    programs.decideProposal({
      principal: humanIn(workspaceId),
      actionId: action.record.id,
      expectedActionVersion: action.record.version,
      expectedPlanDigest: action.record.planDigest,
      expectedAssignmentVersion: 1,
      outcome: 'approved_once',
      pinPolicyRevision: false,
      approvalValidity: null,
      sessionId: session.sessionId,
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature: signBytes(
        decisionChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          operation: PROPOSAL_DECISION_DECIDE_OPERATION,
          materialVersions: material,
          humanId: session.humanId,
          admissionEpoch: session.admissionEpoch,
          runtimeInstanceId: session.runtimeInstanceId,
        }),
        privateKey,
      ),
    }),
  );
  if (decided.kind !== 'decided') throw new Error(`expected a decision ${decided.kind}`);
  return decided.action;
};

const observedAt = (sourceSequence: number) =>
  ({
    sourceSequence,
    observedAt: iso(financialStart + sourceSequence * 1_000),
    executionPosture: posture,
  }) as const;

const fullFill = (actionId: string): readonly ProviderEvidence[] => [
  exchangeEvidence({
    kind: 'submission_accepted',
    payload: { orderRef: 'v-1', correlationId: actionId },
    ...observedAt(1),
  }),
  exchangeEvidence({
    kind: 'fill',
    payload: {
      orderRef: 'v-1',
      fillRef: 'v-1-f1',
      quantity: '10',
      price: '1',
      fee: '0.01',
      feeAsset: 'USD',
    },
    ...observedAt(2),
  }),
  exchangeEvidence({
    kind: 'order_status',
    payload: { orderRef: 'v-1', status: 'filled', filledQuantity: '10', remainingQuantity: '0' },
    ...observedAt(3),
  }),
];

const runFlow = async (world: World, workspaceId: string): Promise<string> => {
  const { financial, fence } = world;
  const agent = agentIn(workspaceId, world.agent.credentialId);
  const plan = await storePlan(financial, agent, workspaceId);
  const proposed = await Effect.runPromise(
    makeProposalAcceptance({
      ...dependencies(financial),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).acceptProposal({
      principal: agent,
      body: {
        planId: plan.id,
        planDigest: plan.digest,
        idempotencyKey: 'audit-scope-proposal',
        callerRequestId: 'caller-audit-scope-proposal',
        explanation: null,
        operationContractDigest,
      },
    }),
  );
  if (proposed.kind !== 'accepted' || proposed.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal routed for approval');
  }
  const approved = await approve(world, proposed.action, workspaceId);
  const started = await Effect.runPromise(
    makeExecutionStart({
      ...dependencies(financial),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).startExecution({
      actionId: approved.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: runtime,
    }),
  );
  if (started.kind !== 'reserved') throw new Error(`expected a reserved start ${started.kind}`);
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(financial)).commitAttempt({
      actionId: approved.record.id,
      claim: started.claim,
      bindingId,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  const cancelled = await Effect.runPromise(
    makeCancellation(dependencies(financial)).requestCancellation({
      principal: humanIn(workspaceId),
      actionId: approved.record.id,
      idempotencyKey: 'audit-scope-cancel',
      callerRequestId: 'caller-audit-scope-cancel',
      operationContractDigest,
    }),
  );
  if (cancelled.kind !== 'requested') throw new Error(`expected a request ${cancelled.kind}`);
  const recorded = await Effect.runPromise(
    makeOutcomeRecording({
      ...dependencies(financial),
      ports: [
        {
          effectType: 'exchange',
          bindingId,
          prepare: () => Effect.die(new Error('outcome recording never prepares')),
          submit: () => Effect.die(new Error('outcome recording never submits')),
          cancel: () => Effect.die(new Error('outcome recording never cancels')),
          lookup: () => Effect.die(new Error('outcome recording never looks up')),
          observe: () => Effect.die(new Error('outcome recording never observes')),
          interpret: (storedPlan, evidence) =>
            interpretExchangeEvidence({
              plan: storedPlan,
              envelope: ExchangeEnvelopeV2Schema.parse(storedPlan.envelope),
              evidence,
              facts: { ordering: 'source_sequence', maximumFillsPerOrder: 10 },
            }),
        },
      ],
    }).commitOutcome({
      actionId: approved.record.id,
      attemptId: committed.attempt.id,
      evidence: fullFill(approved.record.id),
      uncertain: false,
      executionGeneration: fence.executionGeneration,
    }),
  );
  if (recorded.kind !== 'recorded') throw new Error(`expected a recorded outcome ${recorded.kind}`);
  return approved.record.id;
};

const disclosedTo = async (
  audit: AuditService,
  workspaceId: string,
): Promise<readonly AuditRecord[]> => {
  const records: AuditRecord[] = [];
  let afterOrdinal = 0;
  for (;;) {
    const page = await Effect.runPromise(
      audit.readDisclosed({
        profile: 'human-workspace',
        principal: { kind: 'human', workspaceId },
        afterOrdinal,
        limit: 50,
      }),
    );
    records.push(...page.records);
    if (page.nextAfterOrdinal === null) return records;
    afterOrdinal = page.nextAfterOrdinal;
  }
};

const compareKeyByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const independentCanonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((entry) => independentCanonicalValue(entry));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => compareKeyByCodeUnit(left, right))
        .map(([key, entryValue]) => [key, independentCanonicalValue(entryValue)]),
    );
  }
  return value;
};

const signatureMatches = (body: unknown, signature: string, publicKeyPem: string): boolean =>
  verify(
    null,
    Buffer.concat([
      Buffer.from(`${AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX}\n`, 'utf8'),
      Buffer.from(JSON.stringify(independentCanonicalValue(body)), 'utf8'),
    ]),
    createPublicKey(publicKeyPem),
    Buffer.from(signature, 'base64'),
  );

const exportFor = async (world: World, workspaceId: string) => {
  const { audit } = world;
  await world.enrollEvidenceSigningLineage(iso(financialStart));
  const exported = await Effect.runPromise(
    audit.exportSignedEvidence({
      caller: { kind: 'human' },
      scope: workspaceId,
      runtimeInstance: runtime,
      stateLineage: 'state-audit-scope',
      createdAt: iso(financialStart + 60_000),
    }),
  );
  const bytes = fs.readFileSync(
    path.join(world.exportDirectory, 'audit-exports', exported.exportFileName),
  );
  const lines = bytes
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { readonly eventType: string; readonly evidence: unknown });
  return { exported, bytes, lines };
};

const eventTypes = (records: readonly { readonly eventType: string }[]): readonly string[] =>
  records.map((record) => record.eventType);

const planIdOf = (record: { readonly evidence: unknown }): unknown =>
  (record.evidence as { readonly planId?: unknown }).planId;

describe('M3 audit records carry the workspace as scope', () => {
  it('a human of the default workspace reads every audit record of an action proposed, decided, attempted, cancelled, and recorded there', async () => {
    await withWorld(async (world) => {
      await runFlow(world, DEFAULT_WORKSPACE_ID);

      const disclosed = eventTypes(await disclosedTo(world.audit, DEFAULT_WORKSPACE_ID));

      for (const eventType of flowEvents) expect(disclosed).toContain(eventType);
    });
  });

  it('the default workspace export includes the same records, matches its signed manifest, and the chain verifies', async () => {
    await withWorld(async (world) => {
      await runFlow(world, DEFAULT_WORKSPACE_ID);

      const { exported, bytes, lines } = await exportFor(world, DEFAULT_WORKSPACE_ID);
      const { signature, ...body } = exported.manifest;

      for (const eventType of flowEvents) expect(eventTypes(lines)).toContain(eventType);
      expect(exported.manifest.scope).toBe(DEFAULT_WORKSPACE_ID);
      expect(exported.manifest.exportFile).toStrictEqual({
        sha256: createHash('sha256').update(bytes).digest('hex'),
        byteCount: bytes.byteLength,
      });
      expect(signatureMatches(body, signature, exported.publicKeyPem)).toBe(true);
      expect(await Effect.runPromise(world.audit.verify())).toMatchObject({ ok: true });
    });
  });

  it('a startup observation is audited in the default workspace and the human of that workspace reads it', async () => {
    await withWorld(async (world) => {
      const provenance = { bindingId, sourceSequence: 1, observedAt: iso(financialStart - 30_000) };
      const batch = ObservationBatchSchema.parse({
        accounts: [{ accountId: 'venue-account-1', executionPosture: posture, provenance }],
        instruments: [
          {
            instrumentId: 'VTK-USD',
            baseAsset: 'VTK',
            quoteAsset: 'USD',
            executionPosture: posture,
            provenance,
          },
        ],
        cash: [],
        holdings: [],
      });
      await Effect.runPromise(
        makeStartupObservation({
          ...dependencies(world.financial),
          ports: [
            {
              effectType: 'exchange',
              bindingId,
              prepare: () => Effect.die(new Error('startup observation never prepares')),
              submit: () => Effect.die(new Error('startup observation never submits')),
              cancel: () => Effect.die(new Error('startup observation never cancels')),
              lookup: () => Effect.die(new Error('startup observation never looks up')),
              observe: () => Effect.succeed(batch),
              interpret: () => {
                throw new Error('startup observation never interprets');
              },
            },
          ],
        }).observeBindingsAtStartup(),
      );

      const rows = await world.financial.query(
        "SELECT scope FROM stendar_audit_records WHERE event_type = 'books.startup-observation.published'",
      );
      const disclosed = eventTypes(await disclosedTo(world.audit, DEFAULT_WORKSPACE_ID));

      expect(rows).toStrictEqual([{ scope: DEFAULT_WORKSPACE_ID }]);
      expect(disclosed).toContain('books.startup-observation.published');
    });
  });

  it('records appended for another workspace are neither read nor exported by a human of the default workspace and are read by a human of their own workspace', async () => {
    await withWorld(async (world) => {
      const defaultPlan = await storePlan(world.financial, world.agent, DEFAULT_WORKSPACE_ID);
      await runFlow(world, otherWorkspace);

      const disclosedToDefault = await disclosedTo(world.audit, DEFAULT_WORKSPACE_ID);
      const disclosedToOther = eventTypes(await disclosedTo(world.audit, otherWorkspace));
      const { lines } = await exportFor(world, DEFAULT_WORKSPACE_ID);

      for (const eventType of flowEvents) {
        expect(eventTypes(disclosedToDefault)).not.toContain(eventType);
        expect(eventTypes(lines)).not.toContain(eventType);
        expect(disclosedToOther).toContain(eventType);
      }
      expect(
        disclosedToDefault
          .filter((record) => record.eventType === 'action.plan.stored')
          .map(planIdOf),
      ).toStrictEqual([defaultPlan.id]);
      expect(
        lines.filter((record) => record.eventType === 'action.plan.stored').map(planIdOf),
      ).toStrictEqual([defaultPlan.id]);
    });
  });
});
