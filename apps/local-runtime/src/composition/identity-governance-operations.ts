import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import type { ClientProtocolCredential } from '@stendar/client-protocol';
import type { PeerAccount } from '../adapters/peer-uid.js';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { readApprovalsAdministrator } from '@stendar/control/authority/assembly';
import {
  makeAuditExportOperation,
  makeAuditReadOperation,
  makeAuditVerifyOperation,
} from '@stendar/control/audit/assembly';
import type { AuditService } from '@stendar/control/audit';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type GrantAuthorization,
  type OwnerRepresentationCheck,
  type OperationDispatcher,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { completeFirstEnrollment } from '@stendar/control/coordination/enrollment-commit';
import { EnrollmentRejected } from '@stendar/control/identity/enrollment/assembly';
import {
  createEnrollmentService,
  enrollmentAttemptId,
} from '@stendar/control/identity/enrollment/assembly';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
  readPrincipalSummary,
  type IdentityPersistenceAccess,
} from '@stendar/control/identity/assembly';
import { readTrustedTimeOnContext } from '@stendar/control/lifecycle/assembly';
import {
  OWNER_SELECT_METHOD,
  humanId,
  ownerSelectionPayload,
  ownerSelectionProofDigest,
} from '@stendar/control/identity';
import type { OwnerSelectionProofs } from './owner-selection-proof.js';
import {
  OWNER_ESTABLISHED_EVENT_TYPE,
  OWNER_FACT_ID,
  OWNER_PERSISTENCE_DEFINITIONS,
  OWNER_SELECTION_PRESENCE_MILLISECONDS,
  commitOwnerSelection,
  ownerSelectionCandidacy,
} from '@stendar/control/identity/owner/assembly';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import {
  OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS,
  OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/identity/owner/confirmations';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';
import {
  AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION,
  type AuthenticationAdmissionController,
} from '@stendar/control/identity/throttle/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  acquireHumanSessions,
  type HumanSessionService,
} from '@stendar/control/identity/sessions/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  closedCredentialScopes,
  createCredentialOwner,
  credentialId,
  principalId,
} from '@stendar/control/identity/credentials/assembly';
import { ENROLLMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/enrollment/assembly';
import {
  RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  authenticatorRecoveryCommitment,
  canonicalRecoveryCode,
  createRecoveryCodeOwner,
  useRecoveryCodeForOwnerSelection,
  useStateProofForOwnerSelection,
} from '@stendar/control/identity/recovery/assembly';
import {
  createIdentityCeremonyHandler,
  identityCeremonyMethods,
  type IdentityCeremonyRequest,
} from '@stendar/control/identity/ceremony';
import {
  createIdentityOperations,
  identityOperationScopeSources,
} from '@stendar/control/identity/operations';
import { GOVERNANCE_PERSISTENCE_DEFINITIONS } from '@stendar/control/governance/assembly';
import {
  createGovernanceOperations,
  governanceOperationScopeSources,
} from '@stendar/control/governance/operations';
import { makeGovernanceAcknowledgmentRecords } from '@stendar/control/governance/assembly';
import { LIFECYCLE_CAPABILITY_ACTIVATION } from '@stendar/control/lifecycle';
import type {
  PassphraseDerivationResource,
  ProductDatabaseResource,
  TransactionContext,
  TrustedClockResource,
} from '@stendar/control/resources';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import type { EvidenceSigningLineageRecord } from '@stendar/control/audit';

const statement = (definition: { readonly createStatement: string }): string =>
  definition.createStatement;

export const identityGovernancePersistenceStatements = [
  ...IDENTITY_PERSISTENCE_DEFINITIONS.map(statement),
  statement(AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION),
  statement(AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION),
  ...ENROLLMENT_PERSISTENCE_DEFINITIONS.map(statement),
  ...CREDENTIAL_PERSISTENCE_DEFINITIONS.map(statement),
  ...RECOVERY_CODE_PERSISTENCE_DEFINITIONS.map(statement),
  ...GOVERNANCE_PERSISTENCE_DEFINITIONS.map(statement),
  ...AUDIT_PERSISTENCE_DEFINITIONS.map(statement),
  ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS.map(statement),
  ...OWNER_PERSISTENCE_DEFINITIONS.map(statement),
  ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS.map(statement),
  ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS.map(statement),
  ...OWNER_CONFIRMATION_PERSISTENCE_DEFINITIONS.map(statement),
  ...OWNER_CONFIRMATION_JUDGED_FACT_DEFINITIONS.map(statement),
];

const scopeAssemblyService = (): AuditService => {
  const unused = () =>
    Effect.die(new TypeError('credential scope assembly does not call the audit service'));
  return {
    appendInformational: unused,
    read: unused,
    readDisclosed: unused,
    verify: unused,
    deriveJsonl: unused,
    exportSignedEvidence: unused,
  };
};

export const auditOperationScopeSources = () => {
  const service = scopeAssemblyService();
  const cursorKey = new Uint8Array(32);
  return [
    makeAuditReadOperation({ service, cursorKey, now: () => 0 }).contract,
    makeAuditVerifyOperation({ service }).contract,
    makeAuditExportOperation({ service, now: () => 0, stateLineage: 'scope-assembly' }).contract,
  ];
};

export const assembleM2CredentialScopes = (
  authorityScopeSources: readonly {
    readonly access: { readonly requiredScopes: readonly string[] };
  }[] = [],
) =>
  closedCredentialScopes([
    ...identityOperationScopeSources,
    ...governanceOperationScopeSources,
    ...auditOperationScopeSources(),
    ...authorityScopeSources,
  ]);

const signatureBytes = (value: string): Uint8Array | undefined => {
  if (!/^[A-Za-z0-9_-]{1,4096}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength !== 64 || bytes.toString('base64url') !== value) return undefined;
  return new Uint8Array(bytes);
};

export interface ClientProtocolAuthenticationEvidence {
  readonly method: string;
  readonly payloadDigest: string;
  readonly payload: Uint8Array;
  readonly requestId: string | undefined;
  readonly peer?: PeerAccount;
}

export interface CredentialAccountRefusal {
  readonly principalId: string;
  readonly credentialId: string;
  readonly issuedForUid: number | undefined;
  readonly connecting: PeerAccount;
}

const accountMismatch = (
  peer: PeerAccount | undefined,
  issuedForUid: number | undefined,
): PeerAccount | undefined => {
  if (peer === undefined) return undefined;
  return peer.kind === 'account' && peer.uid === issuedForUid ? undefined : peer;
};

const authenticatedPrincipals = new WeakSet<VerifiedPrincipalContext>();

const recordAuthenticated = (principal: VerifiedPrincipalContext): VerifiedPrincipalContext => {
  authenticatedPrincipals.add(principal);
  return principal;
};

const isAuthenticatedPrincipal = (principal: VerifiedPrincipalContext): boolean =>
  authenticatedPrincipals.has(principal);

export const makeAuthenticatedOperationDispatcher = (
  input: Omit<
    Parameters<typeof makeOperationDispatcher>[0],
    'admitsPrincipal' | 'grantAuthorization' | 'ownerRepresentation'
  > & {
    readonly grantAuthorization: GrantAuthorization;
    readonly ownerRepresentation: OwnerRepresentationCheck;
  },
): OperationDispatcher =>
  makeOperationDispatcher({ ...input, admitsPrincipal: isAuthenticatedPrincipal });

export const authenticateClientProtocolCredential =
  (dependencies: {
    readonly sessions: Pick<HumanSessionService, 'verifySessionProof'>;
    readonly verifyCredential: (secret: string) => Promise<
      | {
          readonly kind: 'verified';
          readonly principalId: string;
          readonly principalKind: 'agent' | 'automation';
          readonly credentialId: string;
          readonly expiresAt: string;
          readonly revocationVersion: number;
          readonly workspaceId: string;
          readonly scopes: readonly string[];
          readonly osAccountUid?: number;
        }
      | { readonly kind: 'rejected' }
    >;
    readonly refuseAccount: (refusal: CredentialAccountRefusal) => Promise<void>;
  }) =>
  async (
    credential: ClientProtocolCredential,
    request: ClientProtocolAuthenticationEvidence,
  ): Promise<VerifiedPrincipalContext | undefined> => {
    if (credential.kind === 'non-human-credential') {
      const verified = await dependencies.verifyCredential(credential.secret);
      if (verified.kind !== 'verified') return undefined;
      const mismatch = accountMismatch(request.peer, verified.osAccountUid);
      if (mismatch !== undefined) {
        await dependencies.refuseAccount({
          principalId: verified.principalId,
          credentialId: verified.credentialId,
          issuedForUid: verified.osAccountUid,
          connecting: mismatch,
        });
        return undefined;
      }
      return recordAuthenticated(
        NonHumanCredentialPrincipalContextSchema.parse({
          kind: 'non-human-credential',
          principalId: verified.principalId,
          principalKind: verified.principalKind,
          credentialId: verified.credentialId,
          expiresAt: verified.expiresAt,
          revocationVersion: verified.revocationVersion,
          workspaceId: verified.workspaceId,
          scopes: [...verified.scopes],
          ...(verified.osAccountUid === undefined ? {} : { osAccountUid: verified.osAccountUid }),
        }),
      );
    }
    const payloadDigest = createHash('sha256').update(request.payload).digest('hex');
    if (
      payloadDigest !== request.payloadDigest ||
      payloadDigest !== credential.transcript.payloadDigest ||
      credential.sessionId !== credential.transcript.sessionId
    ) {
      return undefined;
    }
    const signature = signatureBytes(credential.signature);
    if (signature === undefined) return undefined;
    const verified = await Effect.runPromise(
      dependencies.sessions.verifySessionProof({
        proof: {
          runtimeInstanceId: credential.transcript.runtimeInstanceId,
          sessionId: credential.transcript.sessionId,
          use: { kind: 'method', methodId: credential.transcript.method },
          payloadDigest: credential.transcript.payloadDigest,
          requestId: credential.transcript.requestId,
          clientTimestamp: credential.transcript.timestamp,
          signature,
        },
        payload: request.payload,
      }),
    );
    if (verified.kind !== 'verified' || verified.session === undefined) return undefined;
    return recordAuthenticated(
      HumanSessionPrincipalContextSchema.parse({
        kind: 'human-session',
        humanId: verified.session.humanId,
        authenticator: {
          methodClass: verified.session.methodClass,
          strength: verified.session.strength,
        },
        runtimeInstanceId: verified.session.runtimeInstanceId,
        sessionId: verified.session.sessionId,
        authenticatedAt: verified.session.authenticatedAt,
        authorityEpoch: verified.session.authorityEpoch,
        workspaceId: 'default',
        scopes: [...verified.session.scopes],
      }),
    );
  };

export interface IdentityGovernanceSurfaceInput {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly clock: TrustedClockResource;
  readonly admission: AuthenticationAdmissionController;
  readonly runtimeInstanceId: string;
  readonly admissionEpoch: {
    readonly epoch: number;
    readonly instanceId: string;
  };
  readonly now: () => string;
  readonly prepareEvidenceSigningLineage?: () => Promise<EvidenceSigningLineageRecord>;
  readonly grantAuthorization?: GrantAuthorization;
  readonly matchesUnlockPassphrase?: (candidate: Uint8Array) => Promise<boolean>;
  readonly ownerSelectionProofs?: Pick<OwnerSelectionProofs, 'matches' | 'consume'>;
  readonly authorityScopeSources?: readonly {
    readonly access: { readonly requiredScopes: readonly string[] };
  }[];
}

const passThrough = (output: unknown) => output;

const enrollmentCeremonyResult = (error: unknown) => {
  if (error instanceof EnrollmentRejected) {
    if (error.reason === 'clock-uncertain') {
      if (error.clock === undefined) {
        throw new TypeError('clock-uncertain enrollment rejection requires a clock report');
      }
      return { kind: 'rejected' as const, reason: error.reason, clock: error.clock };
    }
    return { kind: 'rejected' as const, reason: error.reason };
  }
  return { kind: 'dependency-failure' as const };
};

export const createIdentityGovernanceSurface = (input: IdentityGovernanceSurfaceInput) =>
  Effect.gen(function* () {
    const identity = createIdentityOwner({
      resource: input.resource,
      access: input.access,
      derivation: input.derivation,
      clock: input.clock,
      admission: input.admission,
    });
    const scopes = assembleM2CredentialScopes(input.authorityScopeSources ?? []);
    const audit = makeAuditPersistence({ resource: input.resource, access: input.access });
    const sessions = yield* acquireHumanSessions({
      resource: input.resource,
      access: input.access,
      verifyPassphrase: (request) => identity.verifyPassphrase(request),
      clock: input.clock,
      admissionEpoch: input.admissionEpoch,
      permittedScopes: scopes,
      appendAudit: (context, record) => {
        appendAuditRecord(context, { persistence: audit, record });
      },
    });
    const credentials = createCredentialOwner({ access: input.access, scopes });
    const appendAcknowledgmentAudit = (
      context: TransactionContext,
      record: Parameters<typeof audit.append>[1],
    ) => appendAuditRecord(context, { persistence: audit, record });
    const recovery = createRecoveryCodeOwner({
      sessions,
      access: input.access,
      derivation: input.derivation,
      admission: input.admission,
      clock: input.clock,
      appendAudit: (context, record) => {
        appendAuditRecord(context, { persistence: audit, record });
      },
    });
    const records = makeGovernanceAcknowledgmentRecords({
      resource: input.resource,
      access: input.access,
      appendAudit: appendAcknowledgmentAudit,
    });
    const enrollment = createEnrollmentService({
      resource: input.resource,
      access: input.access,
      derivation: input.derivation,
      clock: input.clock,
      admission: input.admission,
    });
    const read = <Result>(run: (context: TransactionContext) => Result) =>
      Effect.runPromise(input.resource.read((context) => Effect.sync(() => run(context))));
    const write = <Result>(run: (context: TransactionContext) => Result) =>
      Effect.runPromise(input.resource.write((context) => Effect.sync(() => run(context))));
    const operations = [
      ...createIdentityOperations({
        credentials,
        sessions,
        readRecoveryCodeSet: async (human) => {
          const active = await Effect.runPromise(
            recovery.readActiveRecoveryCodeSet(humanId(human)),
          );
          if (active.set === null) return null;
          return {
            setId: active.set.setId,
            version: active.set.version,
            remainingCodeCount: active.set.remainingCodeCount,
          };
        },
        replaceRecoveryCodes: async (request) => {
          const replaced = await Effect.runPromise(
            recovery.replaceRecoveryCodeSet({
              grant: request.grant,
              humanId: humanId(request.humanId),
              sessionId: request.sessionId,
              expectedVersion: request.expectedVersion,
              challengeId: request.challengeId,
              signature: request.signature,
            }),
          );
          if (replaced.kind === 'replaced') {
            return {
              kind: 'replaced' as const,
              codes: replaced.codes,
              version: replaced.set.version,
            };
          }
          if (replaced.kind === 'rejected') return replaced;
          return { kind: 'rejected' as const, reason: replaced.kind };
        },
        invalidateRecoveryCodes: async (request) => {
          const invalidated = await Effect.runPromise(
            recovery.invalidateRecoveryCodeSet({
              humanId: humanId(request.humanId),
              sessionId: request.sessionId,
              setId: request.setId,
              version: request.version,
              challengeId: request.challengeId,
              signature: request.signature,
            }),
          );
          if (invalidated.kind === 'invalidated' || invalidated.kind === 'rejected') {
            return invalidated;
          }
          return { kind: 'rejected' as const, reason: invalidated.kind };
        },
        readHuman: async (human) => {
          const summary = await read((transaction) =>
            readPrincipalSummary(transaction, input.access, { kind: 'human', id: human }),
          );
          return summary.displayName === null ? undefined : { displayName: summary.displayName };
        },
        readPrincipal: async (principal, credential) => {
          const listed = await read((transaction) =>
            credentials.listPrincipals(transaction, {
              kind: 'principal',
              principalId: principalId(principal),
              credentialId: credentialId(credential),
            }),
          );
          const match = listed.principals[0];
          if (match === undefined) return undefined;
          return { displayName: match.displayName, kind: match.kind };
        },
        write,
        read,
        now: input.now,
        appendAudit: (context, record) => {
          appendAuditRecord(context, { persistence: audit, record });
        },
      }),
      ...createGovernanceOperations({ records }),
    ];
    const registry = makeOperationRegistry(operations, {
      mintCatalogRevision: () => 'catalog_m2_identity_governance',
    });
    const disclosureProfiles = Object.fromEntries(
      operations.map((operation) => [operation.contract.access.disclosureProfile, passThrough]),
    );
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles,
      capabilityActivations: LIFECYCLE_CAPABILITY_ACTIVATION,
      ...(input.grantAuthorization === undefined
        ? {}
        : { grantAuthorization: input.grantAuthorization }),
    });
    const ceremonyHandler = createIdentityCeremonyHandler({
      readEnrollmentState: () => Effect.runPromise(enrollment.readState()),
      completeEnrollment: async (request) => {
        try {
          const evidenceSigningLineage = await input.prepareEvidenceSigningLineage?.();
          return await Effect.runPromise(
            completeFirstEnrollment({
              resource: input.resource,
              access: input.access,
              derivation: input.derivation,
              clock: input.clock,
              admission: input.admission,
              ...(evidenceSigningLineage === undefined ? {} : { evidenceSigningLineage }),
              ...(input.matchesUnlockPassphrase === undefined
                ? {}
                : { matchesUnlockPassphrase: input.matchesUnlockPassphrase }),
              request,
            }),
          );
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      readEnrollmentReceipt: async (request) => {
        try {
          return await Effect.runPromise(
            enrollment.readReceipt({
              attemptId: enrollmentAttemptId(request.attemptId),
              signature: request.signature,
            }),
          );
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      cancelEnrollment: async (request) => {
        try {
          return await Effect.runPromise(
            enrollment.cancel({
              attemptId: enrollmentAttemptId(request.attemptId),
              signature: request.signature,
            }),
          );
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      sessions,
      beginAuthenticatorRecovery: async (request) => {
        try {
          return await Effect.runPromise(recovery.beginAuthenticatorRecovery(request));
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      recoverAuthenticator: async (request) => {
        try {
          return await Effect.runPromise(recovery.recoverAuthenticator(request));
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      readAuthenticatorRecoveryReceipt: async (request) => {
        try {
          return await Effect.runPromise(recovery.readRecoveryReceipt(request));
        } catch (error) {
          return enrollmentCeremonyResult(error);
        }
      },
      selectOwner: async (request) => {
        if (
          request.proof.use.kind !== 'method' ||
          request.proof.use.methodId !== OWNER_SELECT_METHOD
        ) {
          return { kind: 'rejected', reason: 'method' };
        }
        const caller = request.caller;
        if (caller?.kind !== 'human-session' || caller.sessionId !== request.proof.sessionId) {
          return { kind: 'rejected', reason: 'caller' };
        }
        const secret = request.secret;
        const compactCode =
          secret.kind === 'recovery-code' ? canonicalRecoveryCode(secret.code) : undefined;
        if (secret.kind === 'recovery-code' && compactCode === undefined) {
          return { kind: 'rejected', reason: 'malformed-code' };
        }
        const verified = await Effect.runPromise(
          sessions.verifySessionProof({ proof: request.proof, payload: request.payload }),
        );
        if (verified.kind !== 'verified') return verified;
        if (String(verified.session.humanId) !== String(caller.humanId)) {
          return { kind: 'rejected', reason: 'caller' };
        }
        const member = humanId(verified.session.humanId);
        const expected = ownerSelectionPayload(
          compactCode === undefined
            ? {
                memberId: member,
                stateProofDigest: ownerSelectionProofDigest(
                  secret.kind === 'state-proof' ? secret.proof : '',
                ),
              }
            : {
                memberId: member,
                recoveryCodeDigest: authenticatorRecoveryCommitment(compactCode),
              },
        );
        if (!Buffer.from(request.payload).equals(Buffer.from(expected))) {
          return { kind: 'rejected', reason: 'payload' };
        }
        const authenticatedAt = Date.parse(verified.session.authenticatedAt);
        const outcome = await Effect.runPromise(
          input.resource.write((context) =>
            Effect.gen(function* () {
              const observation = yield* readTrustedTimeOnContext(context, {
                clock: input.clock,
                access: input.access,
              });
              if (observation.status !== 'trusted') {
                return { kind: 'rejected', reason: 'clock-uncertain' } as const;
              }
              const now = observation.checkpoint.wallClockMilliseconds;
              if (
                !Number.isFinite(authenticatedAt) ||
                now < authenticatedAt ||
                now - authenticatedAt > OWNER_SELECTION_PRESENCE_MILLISECONDS
              ) {
                return { kind: 'rejected', reason: 'presence-not-fresh' } as const;
              }
              const candidacy = ownerSelectionCandidacy(context, input.access, member);
              if (candidacy.kind === 'refused') {
                return { kind: 'rejected', reason: candidacy.reason } as const;
              }
              const administrator = readApprovalsAdministrator(context, input.access);
              if (administrator.kind === 'none') {
                return { kind: 'rejected', reason: 'approvals-administrator-missing' } as const;
              }
              if (administrator.kind === 'split') {
                return { kind: 'rejected', reason: 'approvals-administrator-split' } as const;
              }
              if (administrator.memberId !== String(member)) {
                return ownerSelectionCandidacy(
                  context,
                  input.access,
                  humanId(administrator.memberId),
                ).kind === 'eligible'
                  ? ({ kind: 'rejected', reason: 'not-approvals-administrator' } as const)
                  : ({ kind: 'rejected', reason: 'approvals-administrator-not-eligible' } as const);
              }
              const used =
                compactCode === undefined
                  ? useStateProofForOwnerSelection(context, {
                      access: input.access,
                      memberId: member,
                      proofMatches:
                        secret.kind === 'state-proof' &&
                        input.ownerSelectionProofs?.matches(secret.proof) === true,
                      now,
                    })
                  : useRecoveryCodeForOwnerSelection(context, {
                      access: input.access,
                      memberId: member,
                      compactCode,
                      now,
                    });
              if (used.kind === 'refused') {
                return { kind: 'rejected', reason: used.reason } as const;
              }
              const selectedAt = new Date(now).toISOString();
              const selection = commitOwnerSelection(context, {
                access: input.access,
                memberId: member,
                selectedAt,
              });
              if (selection.kind === 'refused') {
                return yield* Effect.die(
                  new Error(`owner selection refused after candidacy: ${selection.reason}`),
                );
              }
              appendAuditRecord(context, {
                persistence: audit,
                record: {
                  id: `aud_${randomBytes(16).toString('hex')}`,
                  recordedAt: selectedAt,
                  scope: 'default',
                  eventType: OWNER_ESTABLISHED_EVENT_TYPE,
                  actorId: member,
                  evidence: {
                    fact: OWNER_FACT_ID,
                    ownerId: member,
                    ownerAssociationId: selection.association.id,
                    establishedBy: 'selection',
                    ...(used.kind === 'consumed'
                      ? {
                          selectionSecret: 'recovery-code',
                          recoveryCodeSetId: used.setId,
                        }
                      : { selectionSecret: 'state-proof' }),
                  },
                },
              });
              return {
                kind: 'selected',
                ownerId: member,
                ownerAssociationId: selection.association.id,
              } as const;
            }),
          ),
        );
        if (outcome.kind === 'selected') input.ownerSelectionProofs?.consume();
        return outcome;
      },
    });
    const ceremony = async (request: IdentityCeremonyRequest) => ceremonyHandler(request);
    const authenticate = authenticateClientProtocolCredential({
      sessions,
      verifyCredential: (secret) =>
        read((transaction) =>
          credentials.verifyCredential(transaction, { secret, now: input.now() }),
        ),
      refuseAccount: (refusal) =>
        write((transaction) => {
          const recordedAt = input.now();
          appendAuditRecord(transaction, {
            persistence: audit,
            record: {
              id: `identity-credential-account-refused-${randomUUID()}`,
              recordedAt,
              scope: 'default',
              eventType: 'identity.credential.account-refused',
              actorId: refusal.principalId,
              subjectCredentialIds: [refusal.credentialId],
              evidence: {
                credentialId: refusal.credentialId,
                issuedForUid: refusal.issuedForUid ?? null,
                connectingUid:
                  refusal.connecting.kind === 'account' ? refusal.connecting.uid : null,
              },
            },
          });
        }),
    });
    return {
      identity,
      sessions,
      credentials,
      recovery,
      records,
      registry,
      dispatcher,
      ceremony,
      authenticate,
      ceremonyMethods: identityCeremonyMethods,
      scopes,
      enrollment: {
        readState: enrollment.readState,
        admit: enrollment.admit,
      },
    };
  });
