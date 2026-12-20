import { z } from 'zod';
import { requireGrantEvidence } from '../../contracts/assembly.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '../../contracts/domain-envelopes.js';
import { CREDENTIAL_ID_PATTERN } from '../../contracts/index.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  OperationScopeSchema,
  outcomesByKind,
  reversedBy,
  type KindOutcomes,
  type OperationContract,
  type OperationGrantEvidence,
} from '../../contracts/operation-contract.js';
import type { CredentialAssociationView } from './credential-association-programs.js';
import { CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM } from './credential-associations.js';

export const OWNER_ASSOCIATION_CREATE_OPERATION = 'identity.owner.association.create';
export const OWNER_ASSOCIATIONS_LIST_OPERATION = 'identity.owner.associations.list';
export const OWNER_ASSOCIATION_RESTRICT_OPERATION = 'identity.owner.association.restrict';
export const OWNER_ASSOCIATION_REVOKE_OPERATION = 'identity.owner.association.revoke';

const associationIdSchema = z.string().regex(/^cra_[0-9a-f]{32}$/u);
const timestamp = z.iso.datetime({ offset: true });
const scopesSchema = z
  .array(OperationScopeSchema)
  .min(1)
  .max(CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM);

export const CredentialAssociationViewSchema = z
  .object({
    associationId: associationIdSchema,
    credentialId: z.string().min(1).max(256),
    agentId: z.string().min(1).max(256).nullable(),
    access: z.enum(['limited', 'unrestricted']),
    scopes: z.array(z.string()).max(CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM).nullable(),
    effectiveScopes: z.array(z.string()).max(CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM),
    expiresAt: timestamp.nullable(),
    effectiveExpiresAt: z.string().nullable(),
    state: z.enum(['active', 'expired', 'revoked', 'credential-ended']),
    sharedAccess: z.array(OperationIdSchema).max(128),
    revocationRoute: z.literal('stendar owner associations revoke'),
    version: z.number().int().positive(),
    createdAt: timestamp,
    updatedAt: timestamp,
    revokedAt: timestamp.nullable(),
  })
  .strict();

const rejectedOutput = z
  .object({ kind: z.literal('rejected'), reason: z.string().min(1).max(64) })
  .strict();

const accessFor = (disclosureProfile: string, ownerDecision: boolean) => ({
  audience: 'human' as const,
  principalClass: 'human-session' as const,
  requiredScopes: [] as string[],
  presence: 'fresh-human-presence' as const,
  disclosureProfile,
  sizeBounds: { inputBytes: 8192, outputBytes: 262144 },
  ...(ownerDecision ? { ownerDecision: 'required' as const } : {}),
});

const lifecycle = {
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
};

const contractFor = <Input, Output>(contract: {
  readonly operationId: string;
  readonly description: string;
  readonly input: z.ZodType<Input>;
  readonly output: z.ZodType<Output>;
  readonly stateEffect: 'read' | 'mutation' | 'authority-change';
  readonly authorityEffect: OperationContract['authorityEffect'];
  readonly access: ReturnType<typeof accessFor>;
  readonly outcomes: KindOutcomes<Output>;
}) => ({
  operationId: OperationIdSchema.parse(contract.operationId),
  owner: 'control.identity',
  contractVersion: 1,
  description: contract.description,
  input: contract.input,
  output: contract.output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind(contract.outcomes),
  stateEffect: { kind: contract.stateEffect },
  authorityEffect: contract.authorityEffect,
  access: contract.access,
  lifecycle,
  capabilityFamily: 'identity',
});

export const ownerAssociationCreateContract = contractFor({
  operationId: OWNER_ASSOCIATION_CREATE_OPERATION,
  description:
    "Associate an agent credential with the owner, so that it reads the owner's view within the given scopes until the expiry",
  input: z
    .object({
      credentialId: z.string().regex(CREDENTIAL_ID_PATTERN),
      scopes: scopesSchema,
      expiresAt: timestamp,
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('created'), association: CredentialAssociationViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'authority-change',
  authorityEffect: grantsReversedBy(reversedBy(OWNER_ASSOCIATION_REVOKE_OPERATION)),
  access: accessFor('identity.owner.association.created', false),
  outcomes: { created: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationsListContract = contractFor({
  operationId: OWNER_ASSOCIATIONS_LIST_OPERATION,
  description: "List the owner's credential associations with their effective access",
  input: z.object({}).strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('listed'),
        associations: z.array(CredentialAssociationViewSchema).max(512),
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.associations.listed', true),
  outcomes: { listed: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationRestrictContract = contractFor({
  operationId: OWNER_ASSOCIATION_RESTRICT_OPERATION,
  description: "Narrow a credential association's scopes or expiry",
  input: z
    .object({
      associationId: associationIdSchema,
      expectedVersion: z.number().int().positive(),
      scopes: scopesSchema.optional(),
      expiresAt: timestamp.optional(),
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({ kind: z.literal('restricted'), association: CredentialAssociationViewSchema })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'reduces' },
  access: accessFor('identity.owner.association.restricted', true),
  outcomes: { restricted: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationRevokeContract = contractFor({
  operationId: OWNER_ASSOCIATION_REVOKE_OPERATION,
  description: 'Revoke a credential association for good',
  input: z
    .object({ associationId: associationIdSchema, expectedVersion: z.number().int().positive() })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('revoked'), association: CredentialAssociationViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'reduces' },
  access: accessFor('identity.owner.association.revoked', true),
  outcomes: { revoked: 'succeeded', rejected: 'refused' },
});

type Refused = { readonly kind: 'refused'; readonly reason: string };
type ClockUncertain = { readonly kind: 'clock-uncertain' };

export interface OwnerAssociationDependencies {
  readonly create: (input: {
    readonly grant: OperationGrantEvidence;
    readonly credentialId: string;
    readonly scopes: readonly string[];
    readonly expiresAt: string;
  }) => Promise<
    | { readonly kind: 'created'; readonly association: CredentialAssociationView }
    | Refused
    | ClockUncertain
  >;
  readonly list: (input: {
    readonly grant: OperationGrantEvidence;
  }) => Promise<
    | { readonly kind: 'listed'; readonly associations: readonly CredentialAssociationView[] }
    | ClockUncertain
  >;
  readonly restrict: (input: {
    readonly grant: OperationGrantEvidence;
    readonly associationId: string;
    readonly expectedVersion: number;
    readonly scopes?: readonly string[];
    readonly expiresAt?: string;
  }) => Promise<
    | { readonly kind: 'restricted'; readonly association: CredentialAssociationView }
    | Refused
    | ClockUncertain
  >;
  readonly revoke: (input: {
    readonly grant: OperationGrantEvidence;
    readonly associationId: string;
    readonly expectedVersion: number;
  }) => Promise<
    | { readonly kind: 'revoked'; readonly association: CredentialAssociationView }
    | Refused
    | ClockUncertain
  >;
}

const rejectedFor = (result: Refused | ClockUncertain) =>
  ({
    kind: 'rejected',
    reason: result.kind === 'clock-uncertain' ? 'clock-uncertain' : result.reason,
  }) as const;

const memberSession = (context: unknown) => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(context);
  if (!parsed.success || parsed.data.kind !== 'human-session') {
    throw new TypeError('an owner association operation runs only for a member session');
  }
  return parsed.data;
};

export const createOwnerAssociationOperations = (dependencies: OwnerAssociationDependencies) => [
  defineOperation({
    contract: ownerAssociationCreateContract,
    handler: async (input, context, grant) => {
      memberSession(context);
      const created = await dependencies.create({ ...input, grant: requireGrantEvidence(grant) });
      return created.kind === 'created' ? created : rejectedFor(created);
    },
  }),
  defineOperation({
    contract: ownerAssociationsListContract,
    handler: async (_input, context, grant) => {
      memberSession(context);
      const listed = await dependencies.list({ grant: requireGrantEvidence(grant) });
      return listed.kind === 'listed' ? listed : rejectedFor(listed);
    },
  }),
  defineOperation({
    contract: ownerAssociationRestrictContract,
    handler: async (input, context, grant) => {
      memberSession(context);
      if (input.scopes === undefined && input.expiresAt === undefined) {
        return { kind: 'rejected', reason: 'not-narrower' } as const;
      }
      const restricted = await dependencies.restrict({
        grant: requireGrantEvidence(grant),
        associationId: input.associationId,
        expectedVersion: input.expectedVersion,
        ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      });
      return restricted.kind === 'restricted' ? restricted : rejectedFor(restricted);
    },
  }),
  defineOperation({
    contract: ownerAssociationRevokeContract,
    handler: async (input, context, grant) => {
      memberSession(context);
      const revoked = await dependencies.revoke({ ...input, grant: requireGrantEvidence(grant) });
      return revoked.kind === 'revoked' ? revoked : rejectedFor(revoked);
    },
  }),
];

export const ownerAssociationOperationScopeSources = [
  ownerAssociationCreateContract,
  ownerAssociationsListContract,
  ownerAssociationRestrictContract,
  ownerAssociationRevokeContract,
] as const;
