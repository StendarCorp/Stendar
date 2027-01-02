import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import { requireGrantEvidence } from '../contracts/assembly.js';
import { GROUPED_RECOVERY_CODE } from '@stendar/core/secret-forms';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  OperationIdSchema,
  SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
  SafePrincipalSummarySchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import { CREDENTIAL_ID_PATTERN } from '../contracts/index.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  reversedBy,
  outcomesByKind,
  reversedBySelf,
  type KindOutcomes,
  type OperationContract,
} from '../contracts/operation-contract.js';
import type { TransactionContext } from '../resources/index.js';
import {
  humanId,
  IDENTITY_SELF_READ_OPERATION,
  IDENTITY_PRINCIPALS_LIST_OPERATION,
  IDENTITY_CREDENTIALS_LIST_OPERATION,
  IDENTITY_CREDENTIAL_REVOKE_OPERATION,
  IDENTITY_RECOVERY_CODES_REPLACE_OPERATION,
  IDENTITY_RECOVERY_CODES_INVALIDATE_OPERATION,
  IDENTITY_SESSION_LIFETIME_READ_OPERATION,
  ListCredentialsInputSchema,
} from './index.js';
import {
  ListedCredentialsSchema,
  ListedPrincipalsSchema,
  credentialId,
  principalId,
  type CredentialOwner,
} from './credentials/assembly.js';
import {
  RECOVERY_CODE_SET_INVALIDATE_OPERATION,
  RECOVERY_CODE_SET_REPLACE_OPERATION,
  recoveryCodeCount,
  type RecoveryRejectionReason,
} from './recovery/assembly.js';
import {
  SESSION_LIFETIME_OPERATION,
  maximumSessionLifetimeMinutes,
  minimumSessionLifetimeMinutes,
  type HumanSessionService,
} from './sessions/assembly.js';

const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];
const credentialIdPattern = CREDENTIAL_ID_PATTERN;
const setIdPattern = /^rcs_[0-9a-f]{32}$/u;

const readLifecycle = {
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: invocationRejectionCodes,
};

const accessFor = (
  audience: 'human' | 'any',
  principalClass: 'verified' | 'human-session',
  disclosureProfile: string,
  presence: 'none' | 'fresh-human-presence',
) => ({
  audience,
  principalClass,
  requiredScopes: [] as string[],
  presence,
  disclosureProfile,
  sizeBounds: { inputBytes: 4096, outputBytes: 65536 },
});

const contractFor = <Input, Output, const Effect extends 'read' | 'mutation' | 'authority-change'>(
  operationId: string,
  description: string,
  input: z.ZodType<Input>,
  output: z.ZodType<Output>,
  stateEffect: Effect,
  authorityEffect: OperationContract['authorityEffect'],
  access: ReturnType<typeof accessFor>,
  sharedEnvelopeRevisions: readonly string[],
  outcomes: KindOutcomes<Output>,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.identity',
  contractVersion: 1,
  description,
  input,
  output,
  sharedEnvelopeRevisions: [...sharedEnvelopeRevisions],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind(outcomes),
  stateEffect: { kind: stateEffect },
  authorityEffect,
  access,
  lifecycle: readLifecycle,
  capabilityFamily: 'identity',
});

const emptyInput = z.object({}).strict();
const authenticationRequired = z.object({ kind: z.literal('authentication_required') }).strict();
const rejectedOutput = z
  .object({
    kind: z.literal('rejected'),
    reason: z.string().min(1).max(64),
  })
  .strict();

export const countsItsRecoveryCodes = ({
  recoveryCodeSet,
  recoveryCodeCount: counted,
}: {
  readonly recoveryCodeSet: { readonly remainingCodeCount: number } | null;
  readonly recoveryCodeCount: number | null;
}): boolean =>
  recoveryCodeSet === null
    ? counted === null || counted === 0
    : counted === recoveryCodeSet.remainingCodeCount;

export const identitySelfReadContract = contractFor(
  IDENTITY_SELF_READ_OPERATION,
  'Read the caller safe principal summary',
  emptyInput,
  z
    .object({
      kind: z.literal('self'),
      principal: z
        .object({
          revision: z.literal(SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION),
          kind: z.literal('safe-principal-summary'),
          principalId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u),
          principalKind: z.enum(['human', 'agent', 'automation', 'device', 'daemon']),
          displayName: z.string().min(1).max(256).optional(),
        })
        .strict(),
      recoveryCodeSet: z
        .object({
          setId: z.string().regex(setIdPattern),
          version: z.number().int().positive(),
          remainingCodeCount: z.number().int().nonnegative().max(recoveryCodeCount),
        })
        .strict()
        .nullable(),
      recoveryCodeCount: z.number().int().nonnegative().max(recoveryCodeCount).nullable(),
    })
    .strict(),
  'read',
  { kind: 'neither' },
  accessFor('any', 'verified', 'identity.self.summary', 'none'),
  ['operation-reference.v1', SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION],
  { self: 'succeeded' },
);

export const identityPrincipalsListContract = contractFor(
  IDENTITY_PRINCIPALS_LIST_OPERATION,
  'List non-human principals for the human',
  emptyInput,
  ListedPrincipalsSchema,
  'read',
  { kind: 'neither' },
  accessFor('human', 'human-session', 'identity.principals.list', 'none'),
  ['operation-reference.v1'],
  { principals: 'succeeded' },
);

export const identityCredentialsListContract = contractFor(
  IDENTITY_CREDENTIALS_LIST_OPERATION,
  'List credentials for the human. Given credential IDs, the list holds only those credentials. Given one agent display name with the OS account it is bound to or none, it holds only the unrevoked credentials under that name and account, and says whether any revoked credential exists there, so that a caller can read a few when the whole list would pass the output bound',
  ListCredentialsInputSchema,
  ListedCredentialsSchema,
  'read',
  { kind: 'neither' },
  accessFor('human', 'human-session', 'identity.credentials.list', 'none'),
  ['operation-reference.v1'],
  { credentials: 'succeeded', 'credentials-under-name': 'succeeded' },
);

export const identityCredentialRevokeContract = contractFor(
  IDENTITY_CREDENTIAL_REVOKE_OPERATION,
  'Revoke one credential directly',
  z.object({ credentialId: z.string().regex(credentialIdPattern) }).strict(),
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('revoked'),
        credentialId: z.string().regex(credentialIdPattern),
        revocationVersion: z.number().int().positive(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('rejected'),
        reason: z.enum(['missing', 'forbidden']),
      })
      .strict(),
  ]),
  'mutation',
  { kind: 'reduces' },
  accessFor('any', 'verified', 'identity.credential.revoke', 'none'),
  ['operation-reference.v1'],
  { revoked: 'succeeded', rejected: 'refused' },
);

const challengeFields = {
  challengeId: z.string().min(1).max(128).optional(),
  signature: z.string().min(1).max(256).optional(),
};

export const identityRecoveryCodesReplaceContract = contractFor(
  IDENTITY_RECOVERY_CODES_REPLACE_OPERATION,
  'Replace the human recovery-code set',
  z
    .object({
      expectedVersion: z.number().int().nonnegative(),
      ...challengeFields,
    })
    .strict(),
  z.discriminatedUnion('kind', [
    authenticationRequired,
    z
      .object({
        kind: z.literal('recovery-codes-replaced'),
        count: z.literal(recoveryCodeCount),
        codes: z
          .array(z.string().regex(GROUPED_RECOVERY_CODE))
          .min(recoveryCodeCount)
          .max(recoveryCodeCount),
        version: z.number().int().positive(),
      })
      .strict(),
    rejectedOutput,
  ]),
  'authority-change',
  grantsReversedBy(reversedBy(IDENTITY_RECOVERY_CODES_INVALIDATE_OPERATION)),
  accessFor('human', 'human-session', 'identity.recovery-codes.replaced', 'fresh-human-presence'),
  ['operation-reference.v1'],
  {
    authentication_required: 'refused',
    'recovery-codes-replaced': 'succeeded',
    rejected: 'refused',
  },
);

export const identityRecoveryCodesInvalidateContract = contractFor(
  IDENTITY_RECOVERY_CODES_INVALIDATE_OPERATION,
  'Invalidate the human recovery-code set',
  z
    .object({
      setId: z.string().regex(setIdPattern),
      version: z.number().int().positive(),
      ...challengeFields,
    })
    .strict(),
  z.discriminatedUnion('kind', [
    authenticationRequired,
    z
      .object({
        kind: z.literal('invalidated'),
        setId: z.string().regex(setIdPattern),
        version: z.number().int().positive(),
      })
      .strict(),
    rejectedOutput,
  ]),
  'mutation',
  { kind: 'reduces' },
  accessFor(
    'human',
    'human-session',
    'identity.recovery-codes.invalidated',
    'fresh-human-presence',
  ),
  ['operation-reference.v1'],
  {
    authentication_required: 'refused',
    invalidated: 'succeeded',
    rejected: 'refused',
  },
);

export const identitySessionLifetimeReadContract = contractFor(
  IDENTITY_SESSION_LIFETIME_READ_OPERATION,
  'Read the session lifetime setting',
  emptyInput,
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('lifetime'),
        minutes: z
          .number()
          .int()
          .min(minimumSessionLifetimeMinutes)
          .max(maximumSessionLifetimeMinutes),
        version: z.number().int().nonnegative(),
      })
      .strict(),
    rejectedOutput,
  ]),
  'read',
  { kind: 'neither' },
  accessFor('human', 'human-session', 'identity.session-lifetime.read', 'none'),
  ['operation-reference.v1'],
  { lifetime: 'succeeded', rejected: 'refused' },
);

export const identitySessionLifetimeChangeContract = contractFor(
  SESSION_LIFETIME_OPERATION,
  'Change the session lifetime for newly issued sessions',
  z
    .object({
      lifetimeMinutes: z
        .number()
        .int()
        .min(minimumSessionLifetimeMinutes)
        .max(maximumSessionLifetimeMinutes),
      expectedVersion: z.number().int().nonnegative(),
      ...challengeFields,
    })
    .strict(),
  z.discriminatedUnion('kind', [
    authenticationRequired,
    z
      .object({
        kind: z.literal('changed'),
        minutes: z
          .number()
          .int()
          .min(minimumSessionLifetimeMinutes)
          .max(maximumSessionLifetimeMinutes),
        version: z.number().int().positive(),
      })
      .strict(),
    rejectedOutput,
  ]),
  'mutation',
  grantsReversedBy(reversedBySelf),
  accessFor('human', 'human-session', 'identity.session-lifetime.change', 'fresh-human-presence'),
  ['operation-reference.v1'],
  {
    authentication_required: 'refused',
    changed: 'succeeded',
    rejected: 'refused',
  },
);

export const identityOperationScopeSources = [
  identitySelfReadContract,
  identityPrincipalsListContract,
  identityCredentialsListContract,
  identityCredentialRevokeContract,
  identityRecoveryCodesReplaceContract,
  identityRecoveryCodesInvalidateContract,
  identitySessionLifetimeReadContract,
  identitySessionLifetimeChangeContract,
] as const;

const challengeFailureReports: Readonly<
  Record<RecoveryRejectionReason, 'fresh-challenge' | 'reported'>
> = {
  missing: 'fresh-challenge',
  malformed: 'fresh-challenge',
  expired: 'fresh-challenge',
  consumed: 'fresh-challenge',
  epoch: 'fresh-challenge',
  'client-key': 'fresh-challenge',
  'invalid-signature': 'fresh-challenge',
  material: 'fresh-challenge',
  operation: 'fresh-challenge',
  human: 'fresh-challenge',
  'inactive-human': 'fresh-challenge',
  revoked: 'fresh-challenge',
  'authority-epoch': 'fresh-challenge',
  'credential-replaced': 'fresh-challenge',
  released: 'fresh-challenge',
  binding: 'fresh-challenge',
  'presented-session': 'fresh-challenge',
  'challenge-limit': 'fresh-challenge',
  'challenge-capacity': 'fresh-challenge',
  'clock-uncertain': 'reported',
  'wrong-code': 'reported',
  'credential-stale': 'reported',
  authenticator: 'reported',
  'revocation-set': 'reported',
  'attempt-binding': 'reported',
  'stale-version': 'reported',
  'dependency-failure': 'reported',
};

const freshChallengeFailures: ReadonlyMap<string, 'fresh-challenge' | 'reported'> = new Map(
  Object.entries(challengeFailureReports),
);

const signatureBytes = (value: string | undefined): Uint8Array | undefined => {
  if (value === undefined || !/^[A-Za-z0-9_-]{1,256}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength !== 64 || bytes.toString('base64url') !== value) return undefined;
  return new Uint8Array(bytes);
};

const principalOf = (
  context: unknown,
): VerifiedPrincipalContext | { readonly kind: 'unverified' } => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(context);
  return parsed.success ? parsed.data : { kind: 'unverified' };
};

const challengeRejection = (
  reason: string,
):
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'rejected'; readonly reason: string } =>
  freshChallengeFailures.get(reason) === 'fresh-challenge'
    ? { kind: 'authentication_required' }
    : { kind: 'rejected', reason };

export interface IdentityOperationDependencies {
  readonly credentials: CredentialOwner;
  readonly sessions: HumanSessionService;
  readonly readRecoveryCodeSet: (human: string) => Promise<{
    readonly setId: string;
    readonly version: number;
    readonly remainingCodeCount: number;
  } | null>;
  readonly replaceRecoveryCodes: (input: {
    readonly humanId: string;
    readonly sessionId: string;
    readonly expectedVersion: number;
    readonly challengeId: string;
    readonly signature: Uint8Array;
    readonly grant: OperationGrantEvidence;
  }) => Promise<
    | {
        readonly kind: 'replaced';
        readonly codes: readonly { reveal(): string }[];
        readonly version: number;
      }
    | { readonly kind: 'rejected'; readonly reason: string }
    | { readonly kind: 'authentication_required' }
  >;
  readonly invalidateRecoveryCodes: (input: {
    readonly humanId: string;
    readonly sessionId: string;
    readonly setId: string;
    readonly version: number;
    readonly challengeId: string;
    readonly signature: Uint8Array;
  }) => Promise<
    | { readonly kind: 'invalidated'; readonly setId: string; readonly version: number }
    | { readonly kind: 'rejected'; readonly reason: string }
    | { readonly kind: 'authentication_required' }
  >;
  readonly readHuman: (human: string) => Promise<{ readonly displayName: string } | undefined>;
  readonly readPrincipal: (
    principalId: string,
    credentialId: string,
  ) => Promise<{ readonly displayName: string; readonly kind: 'agent' | 'automation' } | undefined>;
  readonly write: <Result>(run: (context: TransactionContext) => Result) => Promise<Result>;
  readonly read: <Result>(run: (context: TransactionContext) => Result) => Promise<Result>;
  readonly now: () => string;
  readonly appendAudit: (
    context: TransactionContext,
    record: {
      readonly id: string;
      readonly recordedAt: string;
      readonly scope: string;
      readonly eventType: string;
      readonly actorId: string | null;
      readonly subjectCredentialIds?: readonly string[];
      readonly evidence: unknown;
    },
  ) => void;
}

const requireHuman = (
  context: unknown,
): Extract<VerifiedPrincipalContext, { readonly kind: 'human-session' }> | undefined => {
  const principal = principalOf(context);
  return principal.kind === 'human-session' ? principal : undefined;
};

export const createIdentityOperations = (dependencies: IdentityOperationDependencies) => {
  const withChallenge = (
    challengeId: string | undefined,
    signature: string | undefined,
  ): { readonly challengeId: string; readonly signature: Uint8Array } | undefined => {
    const bytes = signatureBytes(signature);
    if (challengeId === undefined || bytes === undefined) return undefined;
    return { challengeId, signature: bytes };
  };

  return [
    defineOperation({
      contract: identitySelfReadContract,
      handler: async (_input, context) => {
        const principal = principalOf(context);
        if (principal.kind === 'unverified')
          throw new TypeError('identity self read requires a verified principal');
        if (principal.kind === 'human-session') {
          const human = await dependencies.readHuman(principal.humanId);
          const recoveryCodeSet = await dependencies.readRecoveryCodeSet(principal.humanId);
          const summary = SafePrincipalSummarySchema.parse({
            revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
            kind: 'safe-principal-summary',
            principalId: principal.humanId,
            principalKind: 'human',
            ...(human === undefined ? {} : { displayName: human.displayName }),
          });
          return {
            kind: 'self' as const,
            principal: summary,
            recoveryCodeSet,
            recoveryCodeCount: recoveryCodeSet?.remainingCodeCount ?? 0,
          };
        }
        const listed = await dependencies.readPrincipal(
          principal.principalId,
          principal.credentialId,
        );
        const summary = SafePrincipalSummarySchema.parse({
          revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
          kind: 'safe-principal-summary',
          principalId: principal.principalId,
          principalKind: listed?.kind ?? principal.principalKind,
          ...(listed === undefined ? {} : { displayName: listed.displayName }),
        });
        return {
          kind: 'self' as const,
          principal: summary,
          recoveryCodeSet: null,
          recoveryCodeCount: null,
        };
      },
    }),
    defineOperation({
      contract: identityPrincipalsListContract,
      handler: async (_input, context) => {
        const principal = requireHuman(context);
        if (principal === undefined) throw new TypeError('principal list requires a human session');
        return dependencies.read((transaction) =>
          dependencies.credentials.listPrincipals(transaction, {
            kind: 'human',
            humanId: humanId(principal.humanId),
          }),
        );
      },
    }),
    defineOperation({
      contract: identityCredentialsListContract,
      handler: async (input, context) => {
        const principal = requireHuman(context);
        if (principal === undefined)
          throw new TypeError('credential list requires a human session');
        return dependencies.read((transaction) =>
          dependencies.credentials.listCredentials(
            transaction,
            { kind: 'human', humanId: humanId(principal.humanId) },
            input.only,
          ),
        );
      },
    }),
    defineOperation({
      contract: identityCredentialRevokeContract,
      handler: async (input, context) => {
        const principal = principalOf(context);
        if (principal.kind === 'unverified')
          return { kind: 'rejected' as const, reason: 'forbidden' as const };
        const revokedAt = dependencies.now();
        return dependencies.write((transaction) => {
          const result = dependencies.credentials.revokeCredential(transaction, {
            credentialId: credentialId(input.credentialId),
            revokedAt,
            actor:
              principal.kind === 'human-session'
                ? { kind: 'human', humanId: humanId(principal.humanId) }
                : { kind: 'principal', principalId: principalId(principal.principalId) },
          });
          if (result.kind === 'revoked') {
            const actorId =
              principal.kind === 'human-session' ? principal.humanId : principal.principalId;
            dependencies.appendAudit(transaction, {
              id: `identity-credential-revoked-${result.credentialId}-${result.revocationVersion}`,
              recordedAt: revokedAt,
              scope: 'default',
              eventType: 'identity.credential.revoked',
              actorId,
              subjectCredentialIds: [result.credentialId],
              evidence: {
                credentialId: result.credentialId,
                revocationVersion: result.revocationVersion,
              },
            });
          }
          if (result.kind === 'already-revoked') {
            return {
              kind: 'revoked' as const,
              credentialId: result.credentialId,
              revocationVersion: result.revocationVersion,
            };
          }
          return result;
        });
      },
    }),
    defineOperation({
      contract: identityRecoveryCodesReplaceContract,
      handler: async (input, context, grant) => {
        const principal = requireHuman(context);
        const challenge = withChallenge(input.challengeId, input.signature);
        if (principal === undefined || challenge === undefined) {
          return { kind: 'authentication_required' as const };
        }
        const replaced = await dependencies.replaceRecoveryCodes({
          grant: requireGrantEvidence(grant),
          humanId: principal.humanId,
          sessionId: principal.sessionId,
          expectedVersion: input.expectedVersion,
          challengeId: challenge.challengeId,
          signature: challenge.signature,
        });
        if (replaced.kind === 'authentication_required') return replaced;
        if (replaced.kind === 'rejected') return challengeRejection(replaced.reason);
        const codes = replaced.codes.map((code) => code.reveal());
        return {
          kind: 'recovery-codes-replaced' as const,
          count: recoveryCodeCount,
          codes,
          version: replaced.version,
        };
      },
    }),
    defineOperation({
      contract: identityRecoveryCodesInvalidateContract,
      handler: async (input, context) => {
        const principal = requireHuman(context);
        const challenge = withChallenge(input.challengeId, input.signature);
        if (principal === undefined || challenge === undefined) {
          return { kind: 'authentication_required' as const };
        }
        const invalidated = await dependencies.invalidateRecoveryCodes({
          humanId: principal.humanId,
          sessionId: principal.sessionId,
          setId: input.setId,
          version: input.version,
          challengeId: challenge.challengeId,
          signature: challenge.signature,
        });
        if (invalidated.kind === 'authentication_required') return invalidated;
        if (invalidated.kind === 'rejected') return challengeRejection(invalidated.reason);
        return invalidated;
      },
    }),
    defineOperation({
      contract: identitySessionLifetimeReadContract,
      handler: async () => {
        const lifetime = await Effect.runPromise(dependencies.sessions.readSessionLifetime());
        if (lifetime.kind !== 'lifetime')
          return { kind: 'rejected' as const, reason: lifetime.reason };
        return lifetime;
      },
    }),
    defineOperation({
      contract: identitySessionLifetimeChangeContract,
      handler: async (input, context, grant) => {
        const principal = requireHuman(context);
        const challenge = withChallenge(input.challengeId, input.signature);
        if (principal === undefined || challenge === undefined) {
          return { kind: 'authentication_required' as const };
        }
        const changed = await Effect.runPromise(
          dependencies.sessions.changeSessionLifetime({
            grant: requireGrantEvidence(grant),
            humanId: humanId(principal.humanId),
            sessionId: principal.sessionId,
            lifetimeMinutes: input.lifetimeMinutes,
            expectedVersion: input.expectedVersion,
            challengeId: challenge.challengeId,
            signature: challenge.signature,
          }),
        );
        if (changed.kind !== 'changed') {
          if (
            changed.kind === 'rejected' &&
            (changed.reason === 'lifetime-bounds' || changed.reason === 'stale-version')
          ) {
            return { kind: 'rejected' as const, reason: changed.reason };
          }
          return { kind: 'authentication_required' as const };
        }
        return {
          kind: 'changed' as const,
          minutes: changed.lifetimeMinutes,
          version: changed.version,
        };
      },
    }),
  ];
};

export const identityRecoveryChallengeOperations = {
  replace: RECOVERY_CODE_SET_REPLACE_OPERATION,
  invalidate: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
  sessionLifetime: SESSION_LIFETIME_OPERATION,
} as const;
