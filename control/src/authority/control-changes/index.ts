import { z } from 'zod';
import {
  InstantSchema,
  OffsetDateTimeSchema,
  canonicalJsonSha256,
  secretMaterialPaths,
} from '../../contracts/index.js';
import {
  FIELD_ISSUE_ENVELOPE_REVISION,
  MAX_FIELD_ISSUES,
  type FieldIssue,
} from '../../contracts/domain-envelopes.js';
import { humanId, OsAccountSchema, type HumanId, type OsAccount } from '../../identity/index.js';
import {
  CapabilityControlsChangeDocumentSchema,
  CapabilityControlsChangeDocumentWireSchema,
  CapabilityControlsDecisionNotesShape,
  ConnectionBindingIdSchema,
} from '../capability-controls/index.js';
import { EmergencyAuthorityProposalSchema } from '../emergency/index.js';
import type { ControlChangeCategory, RouteFallback } from '../index.js';
import { PolicyRevisionDocumentSchema, PolicyRevisionDocumentWireSchema } from '../policy/index.js';
import {
  StandingAuthorizationDocumentSchema,
  StandingAuthorizationStoredDocumentSchema,
  StandingAuthorizationDocumentWireSchema,
  canonicalStandingAuthorizationDocument,
} from '../standing-authorizations/index.js';

export const CONTROL_CHANGE_READ_OPERATION = 'authority.control-change.read' as const;
export const CONTROL_CHANGE_LIST_OPERATION = 'authority.control-change.list' as const;
export const CONTROL_CHANGE_WITHDRAW_OPERATION = 'authority.control-change.withdraw' as const;
export const CONTROL_CHANGE_SAME_TERMS_OPERATION = 'authority.control-change.same-terms' as const;
export const CONTROL_CHANGE_CREDENTIAL_RECEIPT_OPERATION =
  'authority.control-change.credential-receipt' as const;
export const ISSUANCE_SECRET_REVEAL_OPERATION = 'authority.issuance-secret.reveal' as const;

declare const ControlChangeRequestIdTypeId: unique symbol;

export const CONTROL_CHANGE_CREATE_OPERATION = 'authority.control-change.create' as const;
export const CONTROL_CHANGE_REQUEST_LIFETIME_MILLISECONDS = 86_400_000;
export const CONTROL_CHANGE_PRINCIPAL_PENDING_LIMIT = 8;
export const CONTROL_CHANGE_CREDENTIAL_PENDING_LIMIT = 4;
export const CONTROL_CHANGE_SAME_TERMS_LIMIT = 64;

export type ControlChangeRequestId = string & {
  readonly [ControlChangeRequestIdTypeId]: typeof ControlChangeRequestIdTypeId;
};

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const safeInteger = z.number().int().positive();
const scope = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[.:_-][a-z0-9]+)*$/u)
  .max(64);
const scopesWire = z.array(scope).min(1).max(16);
const scopes = scopesWire.refine((values) => new Set(values).size === values.length);
const displayNameBound = z.string().max(256);
const displayNameWire = displayNameBound.min(1);
const displayName = displayNameBound
  .trim()
  .min(1)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const registeredHuman = safeToken
  .refine((value) => {
    try {
      humanId(value);
      return true;
    } catch {
      return false;
    }
  })
  .transform(humanId);

const issueCredentialWire = z
  .object({
    kind: z.literal('issue_credential'),
    principalKind: z.enum(['agent', 'automation']),
    displayName: displayNameWire,
    scopes: scopesWire,
    expiresAt: OffsetDateTimeSchema,
    osAccount: OsAccountSchema.optional(),
  })
  .strict();

const issueCredentialRequestWire = issueCredentialWire.extend({
  expiresAt: OffsetDateTimeSchema.optional(),
});

const changeCredentialScopesWire = z
  .object({
    kind: z.literal('change_credential_scopes'),
    credentialId: safeToken,
    scopes: scopesWire,
    expectedCredentialVersion: safeInteger,
  })
  .strict();

const changeRouteManagementGrantWire = z
  .object({
    kind: z.literal('change_route_management_grant'),
    targetHumanId: safeToken,
    change: z.enum(['grant', 'revoke']),
    expectedGrantVersion: safeInteger,
  })
  .strict();

export const ControlChangeProposalWireSchema = z.discriminatedUnion('kind', [
  issueCredentialWire,
  changeCredentialScopesWire,
  changeRouteManagementGrantWire,
]);

const issueCredential = issueCredentialWire.extend({ displayName, scopes });
const issueCredentialRequest = issueCredentialRequestWire.extend({
  displayName,
  scopes,
  expiresAt: InstantSchema.optional(),
});
const changeCredentialScopes = changeCredentialScopesWire.extend({ scopes });
const changeRouteManagementGrant = changeRouteManagementGrantWire.extend({
  targetHumanId: registeredHuman,
});

const createStandingAuthorizationWire = z
  .object({
    kind: z.literal('create_standing_authorization'),
    document: StandingAuthorizationDocumentWireSchema,
  })
  .strict();

const changePolicyWire = z
  .object({
    kind: z.literal('change_policy'),
    expectedRevision: safeInteger,
    document: PolicyRevisionDocumentWireSchema,
  })
  .strict();

const changeValuationSettings = z
  .object({
    kind: z.literal('change_valuation_settings'),
    setting: z
      .object({
        asset: z.literal('USDC'),
        connectorId: z.literal('coinbase-advanced-trade'),
        enabled: z.literal(true),
      })
      .strict(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

const changeCapabilityControlsWire = z
  .object({
    kind: z.literal('change_capability_controls'),
    bindingId: ConnectionBindingIdSchema,
    document: CapabilityControlsChangeDocumentWireSchema,
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

const changeCapabilityControls = changeCapabilityControlsWire.extend({
  document: CapabilityControlsChangeDocumentSchema,
});

const createStandingAuthorization = createStandingAuthorizationWire.extend({
  document: StandingAuthorizationStoredDocumentSchema,
});
const createStandingAuthorizationRequest = createStandingAuthorizationWire.extend({
  document: StandingAuthorizationDocumentSchema,
});
const changePolicy = changePolicyWire.extend({ document: PolicyRevisionDocumentSchema });

const SECRET_MATERIAL_SHAPED_REASON = 'secret-material-shaped' as const;
export const SECRET_MATERIAL_SHAPED_CODE = 'SECRET_MATERIAL_SHAPED' as const;
const SECRET_MATERIAL_SHAPED_MESSAGE =
  'value looks like a credential, key, or recovery code' as const;

const flagSecretMaterial = (proposal: unknown, context: z.RefinementCtx): void => {
  for (const path of secretMaterialPaths(proposal)) {
    context.addIssue({
      code: 'custom',
      path: [...path],
      message: SECRET_MATERIAL_SHAPED_MESSAGE,
      params: { reason: SECRET_MATERIAL_SHAPED_REASON },
    });
  }
};

const inScopeOrder = <
  Proposal extends { readonly kind: string; readonly scopes?: readonly string[] },
>(
  proposal: Proposal,
): Proposal =>
  proposal.scopes === undefined ? proposal : { ...proposal, scopes: proposal.scopes.toSorted() };

export type SecretMaterialFieldIssues = readonly [FieldIssue, ...FieldIssue[]];

export const secretMaterialFieldIssues = (
  error: z.ZodError,
): SecretMaterialFieldIssues | undefined => {
  const [first, ...rest] = error.issues
    .flatMap((issue) =>
      issue.code === 'custom' && issue.params?.reason === SECRET_MATERIAL_SHAPED_REASON
        ? [
            {
              revision: FIELD_ISSUE_ENVELOPE_REVISION,
              kind: 'field-issue' as const,
              path: issue.path.filter((segment) => typeof segment !== 'symbol'),
              code: SECRET_MATERIAL_SHAPED_CODE,
              message: issue.message,
            },
          ]
        : [],
    )
    .slice(0, MAX_FIELD_ISSUES);
  return first === undefined ? undefined : [first, ...rest];
};

export const ControlChangeProposalSchema = z
  .discriminatedUnion('kind', [issueCredential, changeCredentialScopes, changeRouteManagementGrant])
  .superRefine(flagSecretMaterial);

const plainNonIssueV2WireVariants = [
  changeCredentialScopesWire,
  changeRouteManagementGrantWire,
  createStandingAuthorizationWire,
  changePolicyWire,
  EmergencyAuthorityProposalSchema,
  changeValuationSettings,
] as const;

const plainNonIssueV2Variants = [
  changeCredentialScopes,
  changeRouteManagementGrant,
  createStandingAuthorization,
  changePolicy,
  EmergencyAuthorityProposalSchema,
  changeValuationSettings,
] as const;

const nonIssueV2WireVariants = [
  ...plainNonIssueV2WireVariants,
  changeCapabilityControlsWire,
] as const;

const nonIssueV2Variants = [...plainNonIssueV2Variants, changeCapabilityControls] as const;

const nonIssueV2RequestVariants = [
  changeCredentialScopes,
  changeRouteManagementGrant,
  createStandingAuthorizationRequest,
  changePolicy,
  EmergencyAuthorityProposalSchema,
  changeValuationSettings,
  changeCapabilityControls,
] as const;

export const ControlChangeProposalV2WireSchema = z.discriminatedUnion('kind', [
  issueCredentialWire,
  ...nonIssueV2WireVariants,
]);

export const ControlChangeProposalV2Schema = z
  .discriminatedUnion('kind', [issueCredential, ...nonIssueV2Variants])
  .superRefine(flagSecretMaterial);

export const ControlChangeCreateProposalWireSchema = z.discriminatedUnion('kind', [
  issueCredentialRequestWire,
  ...nonIssueV2WireVariants,
]);

export const ControlChangeCreateProposalV2Schema = z
  .discriminatedUnion('kind', [issueCredentialRequest, ...nonIssueV2RequestVariants])
  .superRefine(flagSecretMaterial)
  .transform((proposal) => inScopeOrder(proposal));

export const ControlChangeDecisionMaterialWireSchema = z.discriminatedUnion('kind', [
  issueCredentialWire,
  ...plainNonIssueV2WireVariants,
  changeCapabilityControlsWire.extend(CapabilityControlsDecisionNotesShape),
]);

export const ControlChangeDecisionMaterialSchema = z
  .discriminatedUnion('kind', [
    issueCredential,
    ...plainNonIssueV2Variants,
    changeCapabilityControls.extend(CapabilityControlsDecisionNotesShape),
  ])
  .superRefine(flagSecretMaterial);

export const proposesTheSameChange = (
  asked: unknown,
  recorded: z.output<typeof ControlChangeProposalV2WireSchema>,
): boolean => {
  const proposal = ControlChangeCreateProposalV2Schema.parse(asked);
  if (recorded.kind !== proposal.kind) return false;
  const completed =
    proposal.kind === 'change_capability_controls' && recorded.kind === proposal.kind
      ? {
          document: {
            ...proposal.document,
            worstPriceMargin:
              proposal.document.worstPriceMargin ?? recorded.document.worstPriceMargin,
          },
        }
      : proposal.kind === 'issue_credential' && recorded.kind === proposal.kind
        ? { expiresAt: proposal.expiresAt ?? recorded.expiresAt }
        : {};
  return canonicalJsonSha256({ ...proposal, ...completed }) === canonicalJsonSha256(recorded);
};

const createInputShape = {
  idempotencyKey: safeToken,
  callerRequestId: safeToken,
  operationId: z.literal(CONTROL_CHANGE_CREATE_OPERATION),
  operationContractDigest: digest,
};

export const ControlChangeCreateInputSchema = z
  .object({ ...createInputShape, proposal: ControlChangeProposalSchema })
  .strict();

export const ControlChangeCreateInputV2Schema = z
  .object({ ...createInputShape, proposal: ControlChangeCreateProposalV2Schema })
  .strict();

export const ControlChangeRecoveryInputSchema = z
  .object({
    operationId: z.literal(CONTROL_CHANGE_CREATE_OPERATION),
    idempotencyKey: safeToken,
  })
  .strict();

export const ControlChangeRetryInputSchema = z
  .object({
    requestId: z.string().regex(/^ccr_[0-9a-f]{32}$/u),
    expectedRecordVersion: safeInteger,
    expectedRevisionDigest: digest,
  })
  .strict();

export type ControlChangeProposal = z.infer<typeof ControlChangeProposalSchema>;
export type ControlChangeProposalV2 = z.infer<typeof ControlChangeProposalV2Schema>;
export type ControlChangeDecisionMaterial = z.infer<typeof ControlChangeDecisionMaterialSchema>;
export type ControlChangeCreateInput = z.infer<typeof ControlChangeCreateInputSchema>;
export type ControlChangeCreateProposalV2 = z.infer<typeof ControlChangeCreateProposalV2Schema>;
export type ControlChangeCreateInputV2 = z.infer<typeof ControlChangeCreateInputV2Schema>;
export type ControlChangeRecoveryInput = z.infer<typeof ControlChangeRecoveryInputSchema>;
export type ControlChangeRetryInput = z.infer<typeof ControlChangeRetryInputSchema>;
export type ControlChangeKind = ControlChangeProposal['kind'];
export type ControlChangeKindV2 = ControlChangeProposalV2['kind'];

const isControlChangeRequestId = (value: string): value is ControlChangeRequestId =>
  /^ccr_[0-9a-f]{32}$/u.test(value);

export const controlChangeRequestId = (value: string): ControlChangeRequestId => {
  if (!isControlChangeRequestId(value)) {
    throw new TypeError('control-change request ID must match the generated identifier');
  }
  return value;
};

export const categoryForControlChangeKind = (kind: ControlChangeKind): ControlChangeCategory => {
  switch (kind) {
    case 'issue_credential':
    case 'change_credential_scopes':
      return 'integration_access';
    case 'change_route_management_grant':
      return 'financial_authority';
    default: {
      const unreachable: never = kind;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

export const categoryForControlChangeKindV2 = (
  kind: ControlChangeKindV2,
): ControlChangeCategory => {
  switch (kind) {
    case 'issue_credential':
    case 'change_credential_scopes':
    case 'change_route_management_grant':
      return categoryForControlChangeKind(kind);
    case 'create_standing_authorization':
      return 'financial_authority';
    case 'change_policy':
      return 'policy';
    case 'grant_emergency_authority':
      return 'execution_controls';
    case 'change_valuation_settings':
      return 'financial_authority';
    case 'change_capability_controls':
      return 'execution_controls';
    default: {
      const unreachable: never = kind;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

export const controlChangeRevisionDigest = (proposal: ControlChangeCreateProposalV2): string =>
  canonicalJsonSha256(proposal);

export const controlChangeDisclosure = <Proposal extends ControlChangeProposalV2>(
  proposal: Proposal,
): { readonly category: ControlChangeCategory; readonly proposal: Proposal } => ({
  category: categoryForControlChangeKindV2(proposal.kind),
  proposal,
});

export const controlChangeDisclosureDigest = (proposal: ControlChangeProposalV2): string =>
  canonicalJsonSha256(controlChangeDisclosure(proposal));

export interface ControlChangeAssignment {
  readonly version: 1;
  readonly requestVersion: number;
  readonly revisionDigest: string;
  readonly decisionEpoch: number;
  readonly selectorKey: string;
  readonly routeRevision: number;
  readonly assignedHumanId: HumanId;
  readonly humanAuthorityEpoch: number;
  readonly fallback: RouteFallback;
  readonly runtimeInstanceId: string;
  readonly cause: 'initial_resolution' | 'retry_routing';
  readonly assignedAt: string;
  readonly status: 'active' | 'invalidated';
}

export interface ControlChangeRequest<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> {
  readonly id: ControlChangeRequestId;
  readonly requester: {
    readonly kind: 'human' | 'agent' | 'automation';
    readonly id: string;
  };
  readonly requesterDisplayName: string | null;
  readonly workspaceId: string;
  readonly category: ControlChangeCategory;
  readonly proposal: Proposal;
  readonly revisionDigest: string;
  readonly disclosureDigest: string;
  readonly expiresAt: string;
  readonly state: ControlChangeRequestState;
  readonly pendingReason: 'approval_destination_unavailable' | null;
  readonly decisionEpoch: number;
  readonly recordVersion: number;
  readonly callerRequestId: string;
  readonly assignment: ControlChangeAssignment | null;
}

export type ControlChangeRequestV2 = ControlChangeRequest<ControlChangeProposalV2>;

export type ControlChangeCreateResult<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'accepted'; readonly request: ControlChangeRequest<Proposal> }
  | {
      readonly kind: 'rejected';
      readonly reason: 'invalid-request' | 'idempotency-mismatch' | 'clock-uncertain';
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'invalid-request';
      readonly fieldIssues: SecretMaterialFieldIssues;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: 'admission-limited';
      readonly limit: 'principal' | 'credential';
    };

export type ControlChangeReadResult<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'visible'; readonly request: ControlChangeRequest<Proposal> };

type ProposalOf<Kind extends ControlChangeKindV2> = Extract<
  ControlChangeProposalV2,
  { readonly kind: Kind }
>;

export type ControlChangeGrantTerms =
  | Pick<ProposalOf<'create_standing_authorization'>, 'kind' | 'document'>
  | (Pick<ProposalOf<'grant_emergency_authority'>, 'kind' | 'capability' | 'scope'> & {
      readonly holderHumanId: string;
    })
  | (Pick<ProposalOf<'issue_credential'>, 'kind' | 'principalKind' | 'displayName'> & {
      readonly scopes: readonly string[];
      readonly osAccount: OsAccount | null;
    });

export const controlChangeGrantTerms = (
  request: Pick<ControlChangeRequestV2, 'requester'> & {
    readonly proposal: ControlChangeProposalV2 | ControlChangeCreateProposalV2;
  },
): ControlChangeGrantTerms | null => {
  const { proposal } = request;
  switch (proposal.kind) {
    case 'create_standing_authorization':
      return {
        kind: proposal.kind,
        document: canonicalStandingAuthorizationDocument(proposal.document),
      };
    case 'grant_emergency_authority':
      return request.requester.kind === 'human'
        ? {
            kind: proposal.kind,
            capability: proposal.capability,
            scope: proposal.scope,
            holderHumanId: request.requester.id,
          }
        : null;
    case 'issue_credential':
      return {
        kind: proposal.kind,
        principalKind: proposal.principalKind,
        displayName: proposal.displayName,
        scopes: proposal.scopes.toSorted(),
        osAccount: proposal.osAccount ?? null,
      };
    case 'change_credential_scopes':
    case 'change_route_management_grant':
    case 'change_policy':
    case 'change_valuation_settings':
    case 'change_capability_controls':
      return null;
    default: {
      const unreachable: never = proposal;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

export const controlChangeGrantTermsDigest = (
  request: Parameters<typeof controlChangeGrantTerms>[0],
): string | null => {
  const terms = controlChangeGrantTerms(request);
  return terms === null ? null : canonicalJsonSha256(terms);
};

export const CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE = {
  create_standing_authorization: true,
  grant_emergency_authority: true,
  issue_credential: false,
} as const satisfies Readonly<Record<ControlChangeGrantTerms['kind'], boolean>>;

export const ControlChangeSameTermsWireSchema = z
  .object({
    active: z.array(z.string().min(1).max(256)).max(CONTROL_CHANGE_SAME_TERMS_LIMIT),
    pending: z.array(z.string().min(1).max(256)).max(CONTROL_CHANGE_SAME_TERMS_LIMIT),
    refusesWhileActive: z.boolean(),
  })
  .strict();

export type ControlChangeSameTerms = z.infer<typeof ControlChangeSameTermsWireSchema>;

export type ControlChangeSameTermsPreview =
  | { readonly kind: 'invalid-request' }
  | { readonly kind: 'previewed'; readonly sameTerms: ControlChangeSameTerms | null };

export type ControlChangeCredentialReceipt =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'issued'; readonly credentialId: string }
  | {
      readonly kind: 'not-issued';
      readonly state: Exclude<ControlChangeRequest['state'], 'pending'>;
    };

export type ControlChangeListResult<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'invalid-request' }
  | { readonly kind: 'listed'; readonly requests: readonly ControlChangeRequest<Proposal>[] };

export interface ControlChangeListCursor {
  readonly phase: 'pending' | 'terminal';
  readonly afterRowid: number | null;
  readonly limit: number;
}

export type ControlChangeVisiblePage<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'invalid-request' }
  | {
      readonly kind: 'listed';
      readonly entries: readonly {
        readonly request: ControlChangeRequest<Proposal>;
        readonly rowid: number;
        readonly phase: 'pending' | 'terminal';
      }[];
      readonly continuation: {
        readonly phase: 'pending' | 'terminal';
        readonly afterRowid: number | null;
      } | null;
    };

export type ControlChangeRecoveryResult =
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'recovered';
      readonly requestId: ControlChangeRequestId;
      readonly recordVersion: number;
    };

export type ControlChangeRequestState =
  | 'pending'
  | 'requester_withdrawn'
  | 'approval_expired'
  | 'accepted'
  | 'rejected';

export type ControlChangeWithdrawalResult<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'already_decided'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'approval_expired'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'requester_withdrawn'; readonly request: ControlChangeRequest<Proposal> };

export type ControlChangeRetryResult<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'invalid-request' }
  | { readonly kind: 'already_decided'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'approval_expired'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'requester_withdrawn'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'assignment-exists'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'stale'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'unavailable'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'assigned'; readonly request: ControlChangeRequest<Proposal> };

export type ControlChangeAcceptanceGate<
  Proposal extends ControlChangeProposalV2 = ControlChangeProposal,
> =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'already_decided'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'approval_expired'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'requester_withdrawn'; readonly request: ControlChangeRequest<Proposal> }
  | { readonly kind: 'decision-required'; readonly request: ControlChangeRequest<Proposal> };
