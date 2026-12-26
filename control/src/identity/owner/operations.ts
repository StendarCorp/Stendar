import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { requireGrantEvidence } from '../../contracts/assembly.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type HumanSessionPrincipalContext,
  type NonHumanCredentialPrincipalContext,
} from '../../contracts/domain-envelopes.js';
import { CREDENTIAL_ID_PATTERN, parseCanonicalJson } from '../../contracts/index.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  OUTPUT_REJECTION_CODES,
  OWNER_CONFIRMATION_REJECTION_CODE,
  OperationScopeSchema,
  outcomesByKind,
  refusalIssueCode,
  reversedBy,
  STORED_RECORD_UNREADABLE_ISSUE,
  type KindOutcomes,
  type OperationContract,
  type OperationGrantEvidence,
} from '../../contracts/operation-contract.js';
import { fitPageToBytes } from '../../contracts/page-budget.js';
import { signedCursors } from '../../contracts/signed-cursor.js';
import {
  ASSOCIATION_OFFER_ACCEPT_REFUSALS,
  ASSOCIATION_OFFER_LIST_MAXIMUM,
  UnrestrictedAssociationTermsSchema,
  type AssociationOfferAcceptRefusal,
  type AssociationOfferView,
  type UnrestrictedAssociationTerms,
} from './association-offer-programs.js';

export type { UnrestrictedAssociationTerms };
import { ASSOCIATION_OFFER_STATES, type AssociationOfferPosition } from './association-offers.js';
import type {
  CredentialAssociationListEntry,
  CredentialAssociationView,
} from './credential-association-programs.js';
import { CREDENTIAL_ASSOCIATION_SCOPES_MAXIMUM } from './credential-associations.js';
import {
  OWNER_CONFIRMATION_LIST_MAXIMUM,
  OWNER_CONFIRMATION_REFUSALS,
  type OwnerConfirmationRefusal,
} from './confirmation-programs.js';
import {
  OWNER_CONFIRMATION_STATES,
  type OwnerConfirmation,
  type OwnerConfirmationPosition,
} from './confirmations.js';

export const OWNER_ASSOCIATION_CREATE_OPERATION = 'identity.owner.association.create';
export const OWNER_ASSOCIATIONS_LIST_OPERATION = 'identity.owner.associations.list';
export const OWNER_ASSOCIATION_RESTRICT_OPERATION = 'identity.owner.association.restrict';
export const OWNER_ASSOCIATION_REVOKE_OPERATION = 'identity.owner.association.revoke';
export const OWNER_ASSOCIATION_OFFER_PREVIEW_OPERATION = 'identity.owner.association.offer.preview';
export const OWNER_ASSOCIATION_OFFER_CREATE_OPERATION = 'identity.owner.association.offer.create';
export const OWNER_ASSOCIATION_OFFER_READ_OPERATION = 'identity.owner.association.offer.read';
export const OWNER_ASSOCIATION_OFFERS_LIST_OPERATION = 'identity.owner.association.offers.list';
export const OWNER_ASSOCIATION_OFFER_WITHDRAW_OPERATION =
  'identity.owner.association.offer.withdraw';
export const OWNER_ASSOCIATION_OFFER_INSPECT_OPERATION = 'identity.owner.association.offer.inspect';
export const OWNER_ASSOCIATION_OFFER_ACCEPT_OPERATION = 'identity.owner.association.offer.accept';
export const OWNER_ASSOCIATION_OFFER_CONFIRMATIONS = ['same-computer'] as const;
export const OWNER_CONFIRMATIONS_LIST_OPERATION = 'identity.owner.confirmations.list';
export const OWNER_CONFIRMATION_CONFIRM_OPERATION = 'identity.owner.confirmation.confirm';
export const OWNER_CONFIRMATION_DECLINE_OPERATION = 'identity.owner.confirmation.decline';

const associationIdSchema = z.string().regex(/^cra_[0-9a-f]{32}$/u);
const offerIdSchema = z.string().regex(/^cao_[0-9a-f]{32}$/u);
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/u);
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

export const AssociationOfferViewSchema = z
  .object({
    offerId: offerIdSchema,
    terms: UnrestrictedAssociationTermsSchema,
    termsDigest: digestSchema,
    confirmation: z.enum(['same-computer', 'paired-device']),
    state: z.enum(ASSOCIATION_OFFER_STATES),
    createdAt: timestamp,
    offerExpiresAt: timestamp,
    resolvedAt: timestamp.nullable(),
    associationId: associationIdSchema.nullable(),
  })
  .strict();

const accessFor = (
  disclosureProfile: string,
  ownerDecision: boolean,
  presence: 'fresh-human-presence' | 'none',
) => ({
  audience: 'human' as 'human' | 'non-human',
  principalClass: 'human-session' as 'human-session' | 'agent-or-automation',
  requiredScopes: [] as string[],
  presence,
  disclosureProfile,
  sizeBounds: { inputBytes: 8192, outputBytes: 262144 },
  ...(ownerDecision ? { ownerDecision: 'required' as const } : {}),
});

export const OwnerConfirmationViewSchema = z
  .object({
    confirmationId: z.string().regex(/^oco_[0-9a-f]{32}$/u),
    operationId: OperationIdSchema,
    inputJson: z.string().min(2).max(16_384),
    inputDigest: digestSchema,
    judgedFactJson: z.string().min(1).max(16_384).nullable(),
    credentialId: z.string().min(1).max(256),
    agentId: z.string().min(1).max(256),
    associationId: associationIdSchema,
    createdAt: timestamp,
    expiresAt: timestamp,
    state: z.enum(OWNER_CONFIRMATION_STATES),
    resolvedAt: timestamp.nullable(),
  })
  .strict();

export type OwnerConfirmationView = z.infer<typeof OwnerConfirmationViewSchema>;

export const ownerConfirmationView = (confirmation: OwnerConfirmation): OwnerConfirmationView => ({
  confirmationId: confirmation.id,
  operationId: OperationIdSchema.parse(confirmation.operationId),
  inputJson: confirmation.inputJson,
  inputDigest: confirmation.inputDigest,
  judgedFactJson: confirmation.judgedFactJson,
  credentialId: confirmation.credentialId,
  agentId: confirmation.agentId,
  associationId: confirmation.associationId,
  createdAt: confirmation.createdAt,
  expiresAt: confirmation.expiresAt,
  state: confirmation.state,
  resolvedAt: confirmation.resolvedAt,
});

const OwnerConfirmedInvocationSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('succeeded'), resultKind: z.string().min(1).max(64).nullable() })
    .strict(),
  z.object({ kind: z.literal('refused'), code: z.string().min(1).max(64) }).strict(),
  z
    .object({
      kind: z.literal('rejected'),
      code: z.string().min(1).max(64),
      reason: z.enum([...OWNER_CONFIRMATION_REFUSALS, 'stored-record-unreadable']).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('failed') }).strict(),
]);

export const rejectedInvocationReason = (
  code: string,
  issueCode: string | undefined,
): OwnerConfirmationRefusal | 'stored-record-unreadable' | undefined => {
  if (code === OWNER_CONFIRMATION_REJECTION_CODE) {
    return OWNER_CONFIRMATION_REFUSALS.find((reason) => refusalIssueCode(reason) === issueCode);
  }
  return issueCode === STORED_RECORD_UNREADABLE_ISSUE ? 'stored-record-unreadable' : undefined;
};

export const confirmedChangeOutcome = (
  invocation: OwnerConfirmedInvocation,
): 'made' | 'refused' | 'unknown' | 'answer-refused' | 'not-run' => {
  switch (invocation.kind) {
    case 'succeeded':
      return 'made';
    case 'failed':
      return 'unknown';
    case 'refused':
      return (OUTPUT_REJECTION_CODES as readonly string[]).includes(invocation.code)
        ? 'unknown'
        : 'refused';
    case 'rejected':
      if (invocation.code === OWNER_CONFIRMATION_REJECTION_CODE) return 'answer-refused';
      return (OUTPUT_REJECTION_CODES as readonly string[]).includes(invocation.code)
        ? 'unknown'
        : 'not-run';
  }
};

export type OwnerConfirmedInvocation = z.infer<typeof OwnerConfirmedInvocationSchema>;

const agentAccessFor = (disclosureProfile: string) => ({
  ...accessFor(disclosureProfile, false, 'none'),
  audience: 'non-human' as const,
  principalClass: 'agent-or-automation' as const,
});

const lifecycleWith = (
  pagination:
    | { readonly kind: 'not-applicable' }
    | { readonly kind: 'opaque-cursor'; readonly scopedToPrincipal: true; readonly expiring: true },
) => ({
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination,
  freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
});

export const OWNER_ASSOCIATIONS_LIST_CURSOR_BYTES = 1_024;
const LIST_OUTPUT_BYTE_BUDGET = 240_000;
const LIST_PAGE_LIMIT = 64;
const LIST_CURSOR_WINDOW_MILLISECONDS = 10 * 60 * 1000;

const contractFor = <Input, Output>(contract: {
  readonly operationId: string;
  readonly description: string;
  readonly input: z.ZodType<Input>;
  readonly output: z.ZodType<Output>;
  readonly stateEffect: 'read' | 'mutation' | 'authority-change';
  readonly authorityEffect: OperationContract['authorityEffect'];
  readonly access: ReturnType<typeof accessFor> | ReturnType<typeof agentAccessFor>;
  readonly outcomes: KindOutcomes<Output>;
  readonly paginated?: true;
}) => ({
  operationId: OperationIdSchema.parse(contract.operationId),
  owner: 'control.identity',
  contractVersion: 1,
  description: contract.description,
  input: contract.input,
  output: contract.output,
  sharedEnvelopeRevisions:
    contract.paginated === true
      ? ['operation-reference.v1', 'pagination.v1']
      : ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind(contract.outcomes),
  stateEffect: { kind: contract.stateEffect },
  authorityEffect: contract.authorityEffect,
  access: contract.access,
  lifecycle: lifecycleWith(
    contract.paginated === true
      ? { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true }
      : { kind: 'not-applicable' },
  ),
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
  access: accessFor('identity.owner.association.created', false, 'fresh-human-presence'),
  outcomes: { created: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationsListContract = contractFor({
  operationId: OWNER_ASSOCIATIONS_LIST_OPERATION,
  description:
    "List the owner's credential associations with their effective access, oldest first, a page at a time, or one association by its ID",
  input: z
    .object({
      associationId: associationIdSchema.optional(),
      cursor: z.string().min(1).max(OWNER_ASSOCIATIONS_LIST_CURSOR_BYTES).optional(),
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('listed'),
        associations: z.array(CredentialAssociationViewSchema).max(LIST_PAGE_LIMIT),
        nextCursor: z.string().min(1).max(OWNER_ASSOCIATIONS_LIST_CURSOR_BYTES).nullable(),
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.associations.listed', true, 'none'),
  outcomes: { listed: 'succeeded', rejected: 'refused' },
  paginated: true,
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
  access: accessFor('identity.owner.association.restricted', true, 'none'),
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
  access: accessFor('identity.owner.association.revoked', true, 'none'),
  outcomes: { revoked: 'succeeded', rejected: 'refused' },
});

const offerExpirySchema = timestamp.nullable();

export const ownerAssociationOfferPreviewContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_PREVIEW_OPERATION,
  description:
    'Show the terms of an unrestricted owner association for an agent credential, with everything it would let the credential do, before the owner confirms an offer',
  input: z
    .object({
      credentialId: z.string().regex(CREDENTIAL_ID_PATTERN),
      expiresAt: offerExpirySchema,
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('previewed'),
        terms: UnrestrictedAssociationTermsSchema,
        termsDigest: digestSchema,
        confirmations: z.array(z.enum(OWNER_ASSOCIATION_OFFER_CONFIRMATIONS)).min(1),
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.association.offer.previewed', true, 'none'),
  outcomes: { previewed: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationOfferCreateContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_CREATE_OPERATION,
  description:
    'Offer an agent credential an unrestricted owner association on the confirmed terms; it takes effect only when that credential accepts the same terms within ten minutes',
  input: z
    .object({
      credentialId: z.string().regex(CREDENTIAL_ID_PATTERN),
      expiresAt: offerExpirySchema,
      termsDigest: digestSchema,
      confirmation: z.enum(OWNER_ASSOCIATION_OFFER_CONFIRMATIONS),
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('offered'), offer: AssociationOfferViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'authority-change',
  authorityEffect: grantsReversedBy(
    reversedBy(OWNER_ASSOCIATION_OFFER_WITHDRAW_OPERATION),
    reversedBy(OWNER_ASSOCIATION_REVOKE_OPERATION),
  ),
  access: accessFor('identity.owner.association.offer.created', false, 'fresh-human-presence'),
  outcomes: { offered: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationOfferReadContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_READ_OPERATION,
  description: "Read one of the owner's association offers and where it stands",
  input: z.object({ offerId: offerIdSchema }).strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('found'), offer: AssociationOfferViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.association.offer.read', true, 'none'),
  outcomes: { found: 'succeeded', rejected: 'refused' },
});

const AssociationOfferPositionSchema = z
  .object({ createdAt: timestamp, offerId: offerIdSchema })
  .strict();

export const ownerAssociationOffersListContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFERS_LIST_OPERATION,
  description:
    "List the owner's association offers that still wait for the credential to accept them, newest first, a page at a time, optionally for one credential. Pass the position a page ends at as after for the next page",
  input: z
    .object({
      credentialId: z.string().regex(CREDENTIAL_ID_PATTERN).optional(),
      after: AssociationOfferPositionSchema.optional(),
    })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('listed'),
        offers: z.array(AssociationOfferViewSchema).max(ASSOCIATION_OFFER_LIST_MAXIMUM),
        nextAfter: AssociationOfferPositionSchema.nullable(),
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.association.offers.listed', true, 'none'),
  outcomes: { listed: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationOfferWithdrawContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_WITHDRAW_OPERATION,
  description: 'Withdraw a pending association offer before the credential accepts it',
  input: z.object({ offerId: offerIdSchema }).strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('withdrawn'), offer: AssociationOfferViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'reduces' },
  access: accessFor('identity.owner.association.offer.withdrawn', true, 'none'),
  outcomes: { withdrawn: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationOfferInspectContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_INSPECT_OPERATION,
  description:
    "Read the owner's pending association offer to the calling agent credential, with its exact terms and their digest",
  input: z.object({}).strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('offered'), offer: AssociationOfferViewSchema }).strict(),
    z.object({ kind: z.literal('none') }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: agentAccessFor('identity.owner.association.offer.inspected'),
  outcomes: { offered: 'succeeded', none: 'succeeded', rejected: 'refused' },
});

export const ownerAssociationOfferAcceptContract = contractFor({
  operationId: OWNER_ASSOCIATION_OFFER_ACCEPT_OPERATION,
  description:
    "Accept the owner's pending association offer to the calling agent credential, quoting the digest of the exact terms the owner confirmed",
  input: z.object({ offerId: offerIdSchema, termsDigest: digestSchema }).strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('accepted'),
        offerId: offerIdSchema,
        associationId: associationIdSchema,
        expiresAt: timestamp.nullable(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('rejected'),
        reason: z.enum([...ASSOCIATION_OFFER_ACCEPT_REFUSALS, 'clock-uncertain']),
        retryable: z.boolean(),
      })
      .strict(),
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'uses' },
  access: agentAccessFor('identity.owner.association.offer.accepted'),
  outcomes: { accepted: 'succeeded', rejected: 'refused' },
});

const confirmationIdSchema = z.string().regex(/^oco_[0-9a-f]{32}$/u);

const OwnerConfirmationPositionSchema = z
  .object({ createdAt: timestamp, confirmationId: confirmationIdSchema })
  .strict();

export const ownerConfirmationsListContract = contractFor({
  operationId: OWNER_CONFIRMATIONS_LIST_OPERATION,
  description:
    "List the asks from the owner's linked credentials that wait for the owner to confirm them, newest first, each with the principal and credential it came from and the recorded state it was judged on. Pass the position a page ends at as after for the next page. Given a confirmation ID, the list holds only that ask, in whatever state it is in",
  input: z.union([
    z.object({ after: OwnerConfirmationPositionSchema.optional() }).strict(),
    z.object({ confirmationId: confirmationIdSchema }).strict(),
  ]),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('listed'),
        confirmations: z.array(OwnerConfirmationViewSchema).max(OWNER_CONFIRMATION_LIST_MAXIMUM),
        nextAfter: OwnerConfirmationPositionSchema.nullable(),
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'read',
  authorityEffect: { kind: 'neither' },
  access: accessFor('identity.owner.confirmations.listed', true, 'none'),
  outcomes: { listed: 'succeeded', rejected: 'refused' },
});

export const ownerConfirmationConfirmContract = contractFor({
  operationId: OWNER_CONFIRMATION_CONFIRM_OPERATION,
  description:
    "Confirm a linked credential's waiting ask, which then runs exactly as recorded as the owner's own decision, in the same step that closes the ask. If the state the ask was judged on has changed, nothing runs, the ask ends and the credential asks again. not-applied means the ask closed but the change itself was refused, or that whether it ran is unknown, in which case confirmation shows the ask as it stood before the answer. rejected with not-answered means nothing ran and the ask is as it was",
  input: z
    .object({ confirmationId: z.string().regex(/^oco_[0-9a-f]{32}$/u), inputDigest: digestSchema })
    .strict(),
  output: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('confirmed'),
        confirmation: OwnerConfirmationViewSchema,
        invocation: OwnerConfirmedInvocationSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('not-applied'),
        confirmation: OwnerConfirmationViewSchema,
        invocation: OwnerConfirmedInvocationSchema,
      })
      .strict(),
    rejectedOutput,
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'uses' },
  access: accessFor('identity.owner.confirmation.confirmed', true, 'none'),
  outcomes: { confirmed: 'succeeded', 'not-applied': 'refused', rejected: 'refused' },
});

export const ownerConfirmationDeclineContract = contractFor({
  operationId: OWNER_CONFIRMATION_DECLINE_OPERATION,
  description: "Decline a linked credential's waiting ask, so that nothing it asked for changes",
  input: z.object({ confirmationId: z.string().regex(/^oco_[0-9a-f]{32}$/u) }).strict(),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('declined'), confirmation: OwnerConfirmationViewSchema }).strict(),
    rejectedOutput,
  ]),
  stateEffect: 'mutation',
  authorityEffect: { kind: 'reduces' },
  access: accessFor('identity.owner.confirmation.declined', true, 'none'),
  outcomes: { declined: 'succeeded', rejected: 'refused' },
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
    readonly associationId?: string;
    readonly after?: CredentialAssociationListEntry['position'];
    readonly limit: number;
  }) => Promise<
    | { readonly kind: 'listed'; readonly entries: readonly CredentialAssociationListEntry[] }
    | ClockUncertain
  >;
  readonly now: () => number;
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
  readonly previewOffer: (input: {
    readonly grant: OperationGrantEvidence;
    readonly credentialId: string;
    readonly expiresAt: string | null;
  }) => Promise<
    | {
        readonly kind: 'previewed';
        readonly terms: UnrestrictedAssociationTerms;
        readonly termsDigest: string;
      }
    | Refused
    | ClockUncertain
  >;
  readonly createOffer: (input: {
    readonly grant: OperationGrantEvidence;
    readonly credentialId: string;
    readonly expiresAt: string | null;
    readonly termsDigest: string;
    readonly confirmation: (typeof OWNER_ASSOCIATION_OFFER_CONFIRMATIONS)[number];
  }) => Promise<
    { readonly kind: 'offered'; readonly offer: AssociationOfferView } | Refused | ClockUncertain
  >;
  readonly readOffer: (input: {
    readonly grant: OperationGrantEvidence;
    readonly offerId: string;
  }) => Promise<
    { readonly kind: 'found'; readonly offer: AssociationOfferView } | Refused | ClockUncertain
  >;
  readonly listOffers: (input: {
    readonly grant: OperationGrantEvidence;
    readonly credentialId?: string;
    readonly after: AssociationOfferPosition | null;
  }) => Promise<
    | {
        readonly kind: 'listed';
        readonly offers: readonly AssociationOfferView[];
        readonly nextAfter: AssociationOfferPosition | null;
      }
    | ClockUncertain
  >;
  readonly withdrawOffer: (input: {
    readonly grant: OperationGrantEvidence;
    readonly offerId: string;
  }) => Promise<
    { readonly kind: 'withdrawn'; readonly offer: AssociationOfferView } | Refused | ClockUncertain
  >;
  readonly inspectOffer: (input: {
    readonly principal: NonHumanCredentialPrincipalContext;
  }) => Promise<
    { readonly kind: 'inspected'; readonly offer: AssociationOfferView | null } | ClockUncertain
  >;
  readonly acceptOffer: (input: {
    readonly principal: NonHumanCredentialPrincipalContext;
    readonly offerId: string;
    readonly termsDigest: string;
  }) => Promise<
    | {
        readonly kind: 'accepted';
        readonly offer: AssociationOfferView;
        readonly associationId: string;
      }
    | { readonly kind: 'refused'; readonly reason: AssociationOfferAcceptRefusal }
    | ClockUncertain
  >;
  readonly listConfirmations: (input: {
    readonly grant: OperationGrantEvidence;
    readonly after: OwnerConfirmationPosition | null;
    readonly confirmationId: string | null;
  }) => Promise<
    | {
        readonly kind: 'listed';
        readonly confirmations: readonly OwnerConfirmation[];
        readonly nextAfter: OwnerConfirmationPosition | null;
      }
    | ClockUncertain
  >;
  readonly settleConfirmation: (input: {
    readonly grant: OperationGrantEvidence;
    readonly confirmationId: string;
    readonly answer:
      | { readonly kind: 'confirm'; readonly inputDigest: string }
      | { readonly kind: 'decline' };
  }) => Promise<
    | { readonly kind: 'settled'; readonly confirmation: OwnerConfirmation }
    | { readonly kind: 'answerable'; readonly confirmation: OwnerConfirmation }
    | { readonly kind: 'refused'; readonly reason: OwnerConfirmationRefusal }
    | ClockUncertain
  >;
  readonly invokeAsOwner: (input: {
    readonly authenticatedOwner: HumanSessionPrincipalContext;
    readonly operationId: string;
    readonly input: unknown;
    readonly answering: { readonly confirmationId: string };
  }) => Promise<OwnerConfirmedInvocation>;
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

const assertMemberSession: (context: unknown) => asserts context is HumanSessionPrincipalContext = (
  context,
) => {
  memberSession(context);
};

const agentCredential = (context: unknown): NonHumanCredentialPrincipalContext => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(context);
  if (
    !parsed.success ||
    parsed.data.kind !== 'non-human-credential' ||
    parsed.data.principalKind !== 'agent'
  ) {
    throw new TypeError('an association offer is read or accepted only by an agent credential');
  }
  return parsed.data;
};

const ListCursorClaimsSchema = z
  .object({
    ownerId: z.string().min(1),
    createdAt: z.string().min(1),
    id: associationIdSchema,
    expiresAt: z.number().int(),
  })
  .strict();

export const createOwnerAssociationOperations = (dependencies: OwnerAssociationDependencies) => {
  const listCursors = signedCursors({
    claims: ListCursorClaimsSchema,
    windowMilliseconds: LIST_CURSOR_WINDOW_MILLISECONDS,
  });
  return [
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
      handler: async (input, context, grant) => {
        const member = memberSession(context);
        const now = dependencies.now();
        let after: CredentialAssociationListEntry['position'] | undefined;
        if (input.cursor !== undefined) {
          const opened = listCursors.open(input.cursor, now);
          if (opened.kind === 'invalid' || opened.claims.ownerId !== member.humanId) {
            return { kind: 'rejected' as const, reason: 'invalid-cursor' };
          }
          after = { createdAt: opened.claims.createdAt, id: opened.claims.id };
        }
        const listed = await dependencies.list({
          grant: requireGrantEvidence(grant),
          ...(input.associationId === undefined ? {} : { associationId: input.associationId }),
          ...(after === undefined ? {} : { after }),
          limit: LIST_PAGE_LIMIT + 1,
        });
        if (listed.kind !== 'listed') return rejectedFor(listed);
        const cursorAfter = (entry: CredentialAssociationListEntry) =>
          listCursors.seal({
            ownerId: member.humanId,
            ...entry.position,
            expiresAt: now + LIST_CURSOR_WINDOW_MILLISECONDS,
          });
        let count = Math.min(listed.entries.length, LIST_PAGE_LIMIT);
        const page = (size: number) => {
          const last = listed.entries[size - 1];
          const more = size < listed.entries.length;
          return {
            kind: 'listed' as const,
            associations: listed.entries.slice(0, size).map((entry) => entry.view),
            nextCursor: more && last !== undefined ? cursorAfter(last) : null,
          };
        };
        while (
          count > 1 &&
          Buffer.byteLength(JSON.stringify(page(count))) > LIST_OUTPUT_BYTE_BUDGET
        ) {
          count -= 1;
        }
        return page(count);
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
    defineOperation({
      contract: ownerAssociationOfferPreviewContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const previewed = await dependencies.previewOffer({
          ...input,
          grant: requireGrantEvidence(grant),
        });
        return previewed.kind === 'previewed'
          ? {
              kind: 'previewed' as const,
              terms: previewed.terms,
              termsDigest: previewed.termsDigest,
              confirmations: [...OWNER_ASSOCIATION_OFFER_CONFIRMATIONS],
            }
          : rejectedFor(previewed);
      },
    }),
    defineOperation({
      contract: ownerAssociationOfferCreateContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const offered = await dependencies.createOffer({
          ...input,
          grant: requireGrantEvidence(grant),
        });
        return offered.kind === 'offered' ? offered : rejectedFor(offered);
      },
    }),
    defineOperation({
      contract: ownerAssociationOfferReadContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const found = await dependencies.readOffer({
          ...input,
          grant: requireGrantEvidence(grant),
        });
        return found.kind === 'found' ? found : rejectedFor(found);
      },
    }),
    defineOperation({
      contract: ownerAssociationOffersListContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const listed = await dependencies.listOffers({
          ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
          grant: requireGrantEvidence(grant),
          after:
            input.after === undefined
              ? null
              : { createdAt: input.after.createdAt, offerId: input.after.offerId },
        });
        if (listed.kind !== 'listed') return rejectedFor(listed);
        const fitted = fitPageToBytes({
          items: listed.offers,
          nextPosition: listed.nextAfter,
          positionOf: (offer) => ({ createdAt: offer.createdAt, offerId: offer.offerId }),
          encode: (offers, nextAfter) => ({ kind: 'listed', offers, nextAfter }),
          byteBudget: LIST_OUTPUT_BYTE_BUDGET,
        });
        return { kind: 'listed' as const, offers: fitted.items, nextAfter: fitted.continuation };
      },
    }),
    defineOperation({
      contract: ownerAssociationOfferWithdrawContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const withdrawn = await dependencies.withdrawOffer({
          ...input,
          grant: requireGrantEvidence(grant),
        });
        return withdrawn.kind === 'withdrawn' ? withdrawn : rejectedFor(withdrawn);
      },
    }),
    defineOperation({
      contract: ownerAssociationOfferInspectContract,
      handler: async (_input, context) => {
        const inspected = await dependencies.inspectOffer({ principal: agentCredential(context) });
        if (inspected.kind !== 'inspected') return rejectedFor(inspected);
        return inspected.offer === null
          ? ({ kind: 'none' } as const)
          : ({ kind: 'offered', offer: inspected.offer } as const);
      },
    }),
    defineOperation({
      contract: ownerAssociationOfferAcceptContract,
      handler: async (input, context) => {
        const accepted = await dependencies.acceptOffer({
          ...input,
          principal: agentCredential(context),
        });
        return accepted.kind === 'accepted'
          ? ({
              kind: 'accepted',
              offerId: accepted.offer.offerId,
              associationId: accepted.associationId,
              expiresAt: accepted.offer.terms.expiresAt,
            } as const)
          : accepted.kind === 'clock-uncertain'
            ? ({ kind: 'rejected', reason: 'clock-uncertain', retryable: true } as const)
            : ({ kind: 'rejected', reason: accepted.reason, retryable: false } as const);
      },
    }),
    defineOperation({
      contract: ownerConfirmationsListContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const listed = await dependencies.listConfirmations({
          grant: requireGrantEvidence(grant),
          after:
            'after' in input && input.after !== undefined
              ? { createdAt: input.after.createdAt, confirmationId: input.after.confirmationId }
              : null,
          confirmationId: 'confirmationId' in input ? input.confirmationId : null,
        });
        if (listed.kind !== 'listed') return rejectedFor(listed);
        const fitted = fitPageToBytes({
          items: listed.confirmations.map(ownerConfirmationView),
          nextPosition: listed.nextAfter,
          positionOf: (ask) => ({ createdAt: ask.createdAt, confirmationId: ask.confirmationId }),
          encode: (confirmations, nextAfter) => ({ kind: 'listed', confirmations, nextAfter }),
          byteBudget: LIST_OUTPUT_BYTE_BUDGET,
        });
        return {
          kind: 'listed' as const,
          confirmations: fitted.items,
          nextAfter: fitted.continuation,
        };
      },
    }),
    defineOperation({
      contract: ownerConfirmationConfirmContract,
      handler: async (input, context, grant) => {
        assertMemberSession(context);
        const authenticatedOwner = context;
        const evidence = requireGrantEvidence(grant);
        const checked = await dependencies.settleConfirmation({
          grant: evidence,
          confirmationId: input.confirmationId,
          answer: { kind: 'confirm', inputDigest: input.inputDigest },
        });
        if (checked.kind === 'settled') return { kind: 'rejected', reason: 'not-pending' } as const;
        if (checked.kind !== 'answerable') return rejectedFor(checked);
        const invocation = await dependencies.invokeAsOwner({
          authenticatedOwner,
          operationId: checked.confirmation.operationId,
          input: parseCanonicalJson(checked.confirmation.inputJson),
          answering: { confirmationId: checked.confirmation.id },
        });
        const outcome = confirmedChangeOutcome(invocation);
        if (outcome === 'answer-refused') {
          return {
            kind: 'rejected',
            reason:
              invocation.kind === 'rejected'
                ? (invocation.reason ?? 'not-answered')
                : 'not-answered',
          } as const;
        }
        if (outcome === 'not-run') {
          return {
            kind: 'rejected',
            reason:
              invocation.kind === 'rejected' && invocation.reason === 'stored-record-unreadable'
                ? invocation.reason
                : 'not-answered',
          } as const;
        }
        const asked = ownerConfirmationView(checked.confirmation);
        const confirmation: OwnerConfirmationView =
          outcome === 'unknown' ? asked : { ...asked, state: 'confirmed' };
        return {
          kind: outcome === 'made' ? ('confirmed' as const) : ('not-applied' as const),
          confirmation,
          invocation,
        };
      },
    }),
    defineOperation({
      contract: ownerConfirmationDeclineContract,
      handler: async (input, context, grant) => {
        memberSession(context);
        const settled = await dependencies.settleConfirmation({
          grant: requireGrantEvidence(grant),
          confirmationId: input.confirmationId,
          answer: { kind: 'decline' },
        });
        if (settled.kind === 'settled') {
          return {
            kind: 'declined' as const,
            confirmation: ownerConfirmationView(settled.confirmation),
          };
        }
        return settled.kind === 'answerable'
          ? ({ kind: 'rejected', reason: 'not-pending' } as const)
          : rejectedFor(settled);
      },
    }),
  ];
};

export const ownerAssociationOperationScopeSources = [
  ownerAssociationCreateContract,
  ownerAssociationsListContract,
  ownerAssociationRestrictContract,
  ownerAssociationRevokeContract,
  ownerAssociationOfferPreviewContract,
  ownerAssociationOfferCreateContract,
  ownerAssociationOfferReadContract,
  ownerAssociationOffersListContract,
  ownerAssociationOfferWithdrawContract,
  ownerAssociationOfferInspectContract,
  ownerAssociationOfferAcceptContract,
  ownerConfirmationsListContract,
  ownerConfirmationConfirmContract,
  ownerConfirmationDeclineContract,
] as const;
