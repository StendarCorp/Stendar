import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { Effect, Logger, References } from 'effect';
import { z } from 'zod';
import { canonicalJsonSha256, parseJsonAnySpelling } from './canonical-json.js';
import {
  containsSecretMaterial,
  containsSubmittedSecret,
  ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
  secretMaterialPaths,
  submittedSecretPaths,
  submittedSecretValues,
  type SecretMaterialPath,
} from './secret-material.js';
import {
  DISCLOSURE_DIAGNOSTIC_REVISION,
  DisclosureDiagnosticSchema,
  DisclosureFailureSchema,
  InvocationRejectedSchema,
  MAX_DIAGNOSTIC_ERROR_TYPE_LENGTH,
  MAX_FIELD_ISSUE_PATH_SEGMENT_LENGTH,
  MAX_FIELD_ISSUE_PATH_SEGMENTS,
  MAX_FIELD_ISSUES,
  NormalizedInvocationResultSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  type DisclosureDiagnostic,
  type DurableRecordReference,
  type InvocationDispatcher,
  type InvocationDispatchRequest,
  type InvocationDispatchResult,
  type OperationReference,
  type RecordVersion,
  type NonHumanCredentialPrincipalContext,
  type OwnerRepresentation,
  type TraceCorrelation,
  type VerifiedPrincipalContext,
} from './domain-envelopes.js';
import {
  assessOperationAvailability,
  principalCanSeeOperation,
  type CapabilityActivationRecord,
  type OperationAvailabilityBlocker,
  type OperationAvailabilityDecision,
} from './availability.js';
export { assessOperationAvailability, principalCanSeeOperation };
export type {
  CapabilityActivationRecord,
  OperationAvailabilityBlocker,
  OperationAvailabilityDecision,
};
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  OWNER_CONFIRMATION_REJECTION_CODE,
  OperationContractBoundarySchema,
  invocationOutcome,
  ownerAnswerRefused,
  ownerConfirmationNeeded,
  refusalIssueCode,
  STORED_RECORD_UNREADABLE_ISSUE,
  storedRecordUnreadable,
  type OwnerConfirmationNeeded,
  recoversByIdempotencyKey,
  type InvocationOutcome,
  type OperationContract,
  type OperationDefinition,
  type OperationGrantEvidence,
} from './operation-contract.js';
export { requireGrantEvidence } from './operation-contract.js';
import { annotateLog, DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION } from '../resources/log-annotations.js';
import { defectOnRejection } from '../resources/rejection.js';

export { DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION } from '../resources/log-annotations.js';

export type ReportedDisclosureDiagnostic =
  | { readonly kind: 'absent' }
  | { readonly kind: 'diagnostic'; readonly diagnostic: DisclosureDiagnostic }
  | { readonly kind: 'invalid' };

export const reportedDisclosureDiagnostic = (
  annotations: Readonly<Record<string, unknown>>,
): ReportedDisclosureDiagnostic => {
  const reported = annotations[DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION];
  if (reported === undefined) return { kind: 'absent' };
  const parsed = DisclosureDiagnosticSchema.safeParse(reported);
  return parsed.success ? { kind: 'diagnostic', diagnostic: parsed.data } : { kind: 'invalid' };
};

export const disclosureDiagnosticLogger = (record: (diagnostic: DisclosureDiagnostic) => void) =>
  Logger.make(({ fiber }) => {
    const reported = reportedDisclosureDiagnostic(fiber.getRef(References.CurrentLogAnnotations));
    if (reported.kind === 'diagnostic') record(reported.diagnostic);
  });

const READ_SCOPE_SUFFIX = ':read';

const REDACTED_DIAGNOSTIC_TEXT = '[redacted]';

const JsonSchemaNodeSchema = z
  .object({
    properties: z.record(z.string(), z.unknown()).optional(),
    additionalProperties: z.unknown().optional(),
    items: z.unknown().optional(),
    prefixItems: z.array(z.unknown()).optional(),
    anyOf: z.array(z.unknown()).optional(),
    oneOf: z.array(z.unknown()).optional(),
    allOf: z.array(z.unknown()).optional(),
  })
  .loose();

type JsonSchemaNode = z.infer<typeof JsonSchemaNodeSchema>;

const schemaBranches = (schema: unknown): readonly JsonSchemaNode[] => {
  if (typeof schema !== 'object' || schema === null) return [];
  const node = JsonSchemaNodeSchema.parse(schema);
  return [
    node,
    ...[...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])].flatMap(
      schemaBranches,
    ),
  ];
};

const safeDiagnosticText = (
  text: string,
  maximumLength: number,
  submittedSecrets: readonly string[] = [],
): boolean =>
  text.length > 0 &&
  text.length <= maximumLength &&
  !containsSecretMaterial(text) &&
  !containsSubmittedSecret(text, submittedSecrets);

const diagnosticFieldPath =
  (outputJsonSchema: unknown, submittedSecrets: readonly string[] = []) =>
  (path: SecretMaterialPath): SecretMaterialPath => {
    let schemas: readonly unknown[] = [outputJsonSchema];
    const segments = path.map((segment) => {
      const branches = schemas.flatMap(schemaBranches);
      if (typeof segment === 'number') {
        schemas = branches.map((branch) => branch.prefixItems?.[segment] ?? branch.items);
        return segment;
      }
      const declared = branches.flatMap((branch) =>
        branch.properties !== undefined && Object.hasOwn(branch.properties, segment)
          ? [branch.properties[segment]]
          : [],
      );
      schemas =
        declared.length > 0 ? declared : branches.map((branch) => branch.additionalProperties);
      return declared.length > 0 &&
        safeDiagnosticText(segment, MAX_FIELD_ISSUE_PATH_SEGMENT_LENGTH, submittedSecrets)
        ? segment
        : REDACTED_DIAGNOSTIC_TEXT;
    });
    return ['output', ...segments].slice(0, MAX_FIELD_ISSUE_PATH_SEGMENTS);
  };

const readableErrorType = (thrown: unknown): string | null => {
  if (thrown === null || thrown === undefined) return null;
  const value: object = new Object(thrown);
  const tag: unknown = Reflect.get(value, '_tag');
  if (typeof tag === 'string') return tag;
  const constructor: unknown = Reflect.get(value, 'constructor');
  if (typeof constructor !== 'function') return null;
  const name: unknown = Reflect.get(constructor, 'name');
  return typeof name === 'string' ? name : null;
};

const diagnosticErrorType = (thrown: unknown): string | null => {
  let type: string | null;
  try {
    type = readableErrorType(thrown);
  } catch {
    return null;
  }
  if (type === null) return null;
  return safeDiagnosticText(type, MAX_DIAGNOSTIC_ERROR_TYPE_LENGTH)
    ? type
    : REDACTED_DIAGNOSTIC_TEXT;
};

type OperationId = z.infer<typeof OperationIdSchema>;
const CatalogRevisionSchema = z
  .string()
  .regex(/^catalog(?:[_-][A-Za-z0-9][A-Za-z0-9._-]{0,255})$/)
  .brand<'CatalogRevision'>();
type CatalogRevision = z.infer<typeof CatalogRevisionSchema>;
type OperationRegistryRule =
  | 'aliases-forbidden'
  | 'linked-credential-read-invalid'
  | 'authority-change-must-grant'
  | 'compatibility-range-invalid'
  | 'duplicate-operation-id'
  | 'duplicate-required-scope'
  | 'duplicate-shared-envelope-revision'
  | 'duplicate-stable-rejection-code'
  | 'durable-bounded-wait-requires-recovery'
  | 'grant-requires-human-audience'
  | 'handler-required'
  | 'human-decision-must-declare-authority'
  | 'human-decision-requires-human-audience'
  | 'human-principal-audience-conflict'
  | 'malformed-contract'
  | 'missing-dispatcher-rejection-code'
  | 'non-human-principal-audience-conflict'
  | 'owner-conflict'
  | 'owner-decision-requires-human-session'
  | 'owner-view-requires-scoped-agent-read'
  | 'owner-decision-through-association-invalid'
  | 'owner-confirmation-code-mismatch'
  | 'presence-requires-human-audience'
  | 'read-must-be-immediate'
  | 'read-must-declare-neither'
  | 'read-scope-requires-read-effect'
  | 'result-outcomes-mismatch'
  | 'secret-input-field-not-string'
  | 'secret-input-field-unknown'
  | 'single-reveal-contract-invalid'
  | 'unsupported-input-schema'
  | 'unsupported-output-schema';

export interface PublishedOperationContract {
  readonly operationId: OperationId;
  readonly owner: string;
  readonly contractVersion: number;
  readonly inputDigest: string;
  readonly outputDigest: string;
  readonly contractDigest: string;
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  readonly outputJsonSchema: Readonly<Record<string, unknown>>;
  readonly artifact: Readonly<Record<string, unknown>>;
}

export interface PublishedOperationRegistration {
  readonly operationId: OperationId;
  readonly owner: string;
  readonly contractVersion: number;
  readonly inputDigest: string;
  readonly outputDigest: string;
  readonly contractDigest: string;
}

export interface OperationRegistrySnapshot {
  readonly catalogRevision: CatalogRevision;
  readonly operations: readonly PublishedOperationRegistration[];
}

export interface OperationRegistry {
  readonly snapshot: OperationRegistrySnapshot;
  readonly describe: (operationId: string) => PublishedOperationContract | undefined;
  readonly resolve: (operationId: string) => Readonly<OperationDefinition> | undefined;
}

export class OperationRegistryValidationError extends Error {
  readonly operationId: string;
  readonly rule: OperationRegistryRule;

  constructor(operationId: string, rule: OperationRegistryRule, message: string) {
    super(`${operationId}: ${message}`);
    this.name = 'OperationRegistryValidationError';
    this.operationId = operationId;
    this.rule = rule;
  }
}

const registryError = (
  operationId: string,
  rule: OperationRegistryRule,
  message: string,
): never => {
  throw new OperationRegistryValidationError(operationId, rule, message);
};

const isUnknownRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const hasLossySchemaBehavior = (schema: z.ZodType, seen = new Set<object>()): boolean => {
  if (seen.has(schema)) return false;
  seen.add(schema);
  const definition: unknown = schema._zod.def;
  if (!isUnknownRecord(definition)) return false;
  if (
    definition.coerce === true ||
    definition.type === 'transform' ||
    definition.type === 'catch' ||
    definition.type === 'pipe' ||
    definition.type === 'default' ||
    definition.type === 'prefault'
  ) {
    return true;
  }
  const checks = Array.isArray(definition.checks) ? definition.checks : [];
  if (
    checks.some((check) => {
      if (!isUnknownRecord(check)) return false;
      const internals = check._zod;
      const checkDefinition =
        isUnknownRecord(internals) && isUnknownRecord(internals.def) ? internals.def : undefined;
      return (
        checkDefinition?.check === 'custom' ||
        checkDefinition?.check === 'overwrite' ||
        checkDefinition?.normalize !== undefined
      );
    })
  ) {
    return true;
  }
  const children: z.ZodType[] = [];
  const collectSchemas = (value: unknown): void => {
    if (value instanceof z.ZodType) {
      children.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(collectSchemas);
      return;
    }
    if (typeof value === 'object' && value !== null) {
      Object.values(value).forEach(collectSchemas);
    }
  };
  Object.values(definition).forEach(collectSchemas);
  return children.some((child) => hasLossySchemaBehavior(child, seen));
};

const schemaArtifact = (
  operationId: string,
  schema: z.ZodType,
  direction: 'input' | 'output',
): Readonly<Record<string, unknown>> => {
  if (hasLossySchemaBehavior(schema)) {
    return registryError(
      operationId,
      `unsupported-${direction}-schema`,
      `${direction} schema contains a custom refinement that JSON Schema cannot preserve`,
    );
  }
  try {
    return z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      unrepresentable: 'throw',
      reused: 'inline',
      cycles: 'throw',
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'schema conversion failed';
    return registryError(
      operationId,
      `unsupported-${direction}-schema`,
      `${direction} schema has no lossless restricted JSON Schema form: ${detail}`,
    );
  }
};

const KindPropertySchema = z
  .object({
    const: z.string().optional(),
    enum: z.array(z.string()).optional(),
  })
  .loose();

const OutputBranchSchema = z
  .object({
    properties: z.record(z.string(), z.unknown()).default({}),
    required: z.array(z.string()).default([]),
  })
  .loose();

type OutputKinds =
  | { readonly kind: 'kinds'; readonly kinds: ReadonlySet<string> }
  | { readonly kind: 'unclassifiable'; readonly reason: string };

type DeclaredKind =
  | { readonly kind: 'literal'; readonly values: readonly string[] }
  | { readonly kind: 'open' };

const declaredKind = (kindSchema: unknown): DeclaredKind => {
  const kind = KindPropertySchema.safeParse(kindSchema);
  if (!kind.success) return { kind: 'open' };
  if (kind.data.const !== undefined) return { kind: 'literal', values: [kind.data.const] };
  return kind.data.enum === undefined
    ? { kind: 'open' }
    : { kind: 'literal', values: kind.data.enum };
};

const outputLeaves = (outputJsonSchema: unknown) =>
  schemaBranches(outputJsonSchema).flatMap((branch) =>
    branch.anyOf === undefined && branch.oneOf === undefined && branch.allOf === undefined
      ? [OutputBranchSchema.parse(branch)]
      : [],
  );

const outputKinds = (outputJsonSchema: unknown): OutputKinds => {
  const leaves = outputLeaves(outputJsonSchema);
  const kinded = leaves.filter((branch) => branch.properties.kind !== undefined);
  if (kinded.length === 0) return { kind: 'kinds', kinds: new Set() };
  if (kinded.length < leaves.length) {
    return {
      kind: 'unclassifiable',
      reason: 'every output shape must have a kind when any output shape has one',
    };
  }
  if (kinded.some((branch) => !branch.required.includes('kind'))) {
    return { kind: 'unclassifiable', reason: 'every output kind must be required' };
  }
  const declared = kinded.map((branch) => declaredKind(branch.properties.kind));
  const literals = declared.flatMap((kind) => (kind.kind === 'literal' ? [kind.values] : []));
  if (literals.length < declared.length) {
    return {
      kind: 'unclassifiable',
      reason: 'every output kind must be a literal so that result outcomes can classify it',
    };
  }
  return { kind: 'kinds', kinds: new Set(literals.flat()) };
};

const AcceptedFlagPropertySchema = z.object({ type: z.literal('boolean') }).loose();

const requiresAcceptedFlag = (outputJsonSchema: unknown): boolean =>
  outputLeaves(outputJsonSchema).every(
    (branch) =>
      branch.required.includes('accepted') &&
      AcceptedFlagPropertySchema.safeParse(branch.properties.accepted).success,
  );

const declaresAcceptedFlag = (outputJsonSchema: unknown): boolean =>
  outputLeaves(outputJsonSchema).some((branch) => Object.hasOwn(branch.properties, 'accepted'));

const validateResultOutcomes = (
  contract: OperationContract,
  outputJsonSchema: Readonly<Record<string, unknown>>,
): void => {
  const output = outputKinds(outputJsonSchema);
  if (output.kind === 'unclassifiable') {
    registryError(contract.operationId, 'result-outcomes-mismatch', output.reason);
    return;
  }
  const declared = contract.resultOutcomes;
  if (output.kinds.size === 0) {
    if (declared.kind === 'by-result-kind') {
      registryError(
        contract.operationId,
        'result-outcomes-mismatch',
        'an output without a kind must be classified as always succeeded or by its accepted flag',
      );
    }
    if (declared.kind === 'always-succeeded' && declaresAcceptedFlag(outputJsonSchema)) {
      registryError(
        contract.operationId,
        'result-outcomes-mismatch',
        'an output with an accepted field must be classified by its accepted flag',
      );
    }
    if (declared.kind === 'by-accepted-flag' && !requiresAcceptedFlag(outputJsonSchema)) {
      registryError(
        contract.operationId,
        'result-outcomes-mismatch',
        'an output classified by its accepted flag must require a boolean accepted field',
      );
    }
    return;
  }
  if (declared.kind !== 'by-result-kind') {
    registryError(
      contract.operationId,
      'result-outcomes-mismatch',
      'an output with kinds must be classified by its result kind',
    );
    return;
  }
  const classified = Object.keys(declared.outcomes);
  const unclassified = [...output.kinds].filter((kind) => !classified.includes(kind));
  const extra = classified.filter((kind) => !output.kinds.has(kind));
  if (unclassified.length > 0 || extra.length > 0) {
    registryError(
      contract.operationId,
      'result-outcomes-mismatch',
      `result outcomes must classify exactly the output kinds (unclassified: ${unclassified.join(', ') || 'none'}; not an output kind: ${extra.join(', ') || 'none'})`,
    );
  }
};

const markSecretInputFields = (
  inputJsonSchema: Readonly<Record<string, unknown>>,
  secretInputFields: readonly string[] | undefined,
): Readonly<Record<string, unknown>> => {
  if (secretInputFields === undefined) return inputJsonSchema;
  const properties = JsonSchemaNodeSchema.parse(inputJsonSchema).properties ?? {};
  return {
    ...inputJsonSchema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, property]) => [
        name,
        secretInputFields.includes(name)
          ? { ...JsonSchemaNodeSchema.parse(property), writeOnly: true }
          : property,
      ]),
    ),
  };
};

const deepFreeze = <Value>(value: Value): Value => {
  if (value instanceof z.ZodType) return value;
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
  }
  return value;
};

const normativeArtifact = (
  contract: OperationContract,
  inputJsonSchema: Readonly<Record<string, unknown>>,
  outputJsonSchema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({
  operationId: contract.operationId,
  owner: contract.owner,
  contractVersion: contract.contractVersion,
  inputSchema: inputJsonSchema,
  outputSchema: outputJsonSchema,
  sharedEnvelopeRevisions: [...contract.sharedEnvelopeRevisions].sort(),
  compatibility: contract.compatibility,
  execution: contract.execution,
  stateEffect: contract.stateEffect,
  authorityEffect: contract.authorityEffect,
  access: {
    ...contract.access,
    requiredScopes: [...contract.access.requiredScopes].sort(),
    ...(contract.access.secretInputFields === undefined
      ? {}
      : { secretInputFields: [...contract.access.secretInputFields].sort() }),
  },
  lifecycle: {
    ...contract.lifecycle,
    stableInvocationRejectionCodes: [...contract.lifecycle.stableInvocationRejectionCodes].sort(),
  },
  ...(typeof contract.capabilityFamily === 'string'
    ? { capabilityFamily: contract.capabilityFamily }
    : {}),
});

const validateCombination = (contract: OperationContract): void => {
  const rejectDuplicates = (
    values: readonly string[],
    rule: OperationRegistryRule,
    label: string,
  ): void => {
    if (new Set(values).size !== values.length) {
      registryError(contract.operationId, rule, `${label} must not contain duplicates`);
    }
  };
  rejectDuplicates(
    contract.sharedEnvelopeRevisions,
    'duplicate-shared-envelope-revision',
    'shared envelope revisions',
  );
  rejectDuplicates(contract.access.requiredScopes, 'duplicate-required-scope', 'required scopes');
  rejectDuplicates(
    contract.lifecycle.stableInvocationRejectionCodes,
    'duplicate-stable-rejection-code',
    'stable invocation rejection codes',
  );
  const missingDispatcherCode = DISPATCHER_INVOCATION_REJECTION_CODES.find(
    (code) => !contract.lifecycle.stableInvocationRejectionCodes.includes(code),
  );
  if (missingDispatcherCode !== undefined) {
    registryError(
      contract.operationId,
      'missing-dispatcher-rejection-code',
      `stable invocation rejection codes must include ${missingDispatcherCode}`,
    );
  }
  const asksOwner = contract.access.ownerDecisionThrough !== undefined;
  if (
    asksOwner !==
    contract.lifecycle.stableInvocationRejectionCodes.includes(OWNER_CONFIRMATION_REJECTION_CODE)
  ) {
    registryError(
      contract.operationId,
      'owner-confirmation-code-mismatch',
      `stable invocation rejection codes include ${OWNER_CONFIRMATION_REJECTION_CODE} exactly when the owner confirms the operation through a linked credential`,
    );
  }
  if (
    contract.compatibility.kind === 'reviewed-range' &&
    contract.compatibility.minimumVersion > contract.compatibility.maximumVersion
  ) {
    registryError(
      contract.operationId,
      'compatibility-range-invalid',
      'reviewed compatibility minimum must not exceed its maximum',
    );
  }
  if (contract.stateEffect.kind === 'read' && contract.execution.kind !== 'immediate') {
    registryError(
      contract.operationId,
      'read-must-be-immediate',
      'read operations must use immediate execution',
    );
  }
  const readScope = contract.access.requiredScopes.find((scope) =>
    scope.endsWith(READ_SCOPE_SUFFIX),
  );
  if (readScope !== undefined && contract.stateEffect.kind !== 'read') {
    registryError(
      contract.operationId,
      'read-scope-requires-read-effect',
      `only a read operation may require the read scope ${readScope}`,
    );
  }
  if (
    contract.execution.kind === 'durable' &&
    contract.lifecycle.wait.kind === 'bounded-record-observation' &&
    !recoversByIdempotencyKey(contract.lifecycle)
  ) {
    registryError(
      contract.operationId,
      'durable-bounded-wait-requires-recovery',
      'durable operations with a bounded record wait require idempotency-binding recovery',
    );
  }
  if (contract.stateEffect.kind === 'human-decision' && contract.access.audience !== 'human') {
    registryError(
      contract.operationId,
      'human-decision-requires-human-audience',
      'human-decision operations require a human audience',
    );
  }
  if (
    contract.access.principalClass === 'human-session' &&
    contract.access.audience === 'non-human'
  ) {
    registryError(
      contract.operationId,
      'human-principal-audience-conflict',
      'human session principals cannot use a non-human audience',
    );
  }
  if (
    contract.access.principalClass === 'agent-or-automation' &&
    contract.access.audience === 'human'
  ) {
    registryError(
      contract.operationId,
      'non-human-principal-audience-conflict',
      'agent or automation principals cannot use a human audience',
    );
  }
  if (
    contract.access.ownerDecisionThrough !== undefined &&
    (contract.authorityEffect.kind !== 'grants' ||
      contract.access.presence !== 'none' ||
      contract.access.audience !== 'any' ||
      contract.access.principalClass !== 'verified' ||
      contract.access.requiredScopes.length !== 1 ||
      contract.access.ownerView !== undefined)
  ) {
    registryError(
      contract.operationId,
      'owner-decision-through-association-invalid',
      'an owner decision through an unrestricted association is declared only on a grant that needs no fresh presence and that both the owner and a linked credential can call',
    );
  }
  if (
    contract.access.linkedAgentRead !== undefined &&
    (contract.stateEffect.kind !== 'read' ||
      contract.access.audience !== 'any' ||
      contract.access.principalClass !== 'verified' ||
      contract.access.requiredScopes.length === 0 ||
      contract.access.ownerView !== undefined)
  ) {
    registryError(
      contract.operationId,
      'linked-credential-read-invalid',
      "a read that a linked credential makes only through the owner's unrestricted association is a scoped read that both the owner and a linked credential can call",
    );
  }
  if (
    contract.access.ownerDecision === 'required' &&
    (contract.access.audience !== 'human' || contract.access.principalClass !== 'human-session')
  ) {
    registryError(
      contract.operationId,
      'owner-decision-requires-human-session',
      'an operation that requires the owner decision is for a member session',
    );
  }
  if (
    contract.access.ownerView === 'workspace' &&
    (contract.access.audience === 'human' ||
      contract.access.principalClass === 'human-session' ||
      contract.stateEffect.kind !== 'read' ||
      contract.authorityEffect.kind !== 'neither' ||
      contract.access.requiredScopes.length === 0 ||
      contract.access.ownerDecision === 'required')
  ) {
    registryError(
      contract.operationId,
      'owner-view-requires-scoped-agent-read',
      'an owner view is declared only on a scoped read that agents can call and that grants nothing',
    );
  }
  if (contract.access.presence === 'fresh-human-presence' && contract.access.audience !== 'human') {
    registryError(
      contract.operationId,
      'presence-requires-human-audience',
      'fresh human presence requires a human audience',
    );
  }
  if (
    contract.access.disclosureProfile === ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE &&
    (contract.access.audience !== 'human' ||
      contract.access.principalClass !== 'human-session' ||
      contract.execution.kind !== 'immediate' ||
      contract.lifecycle.recovery.kind !== 'not-applicable' ||
      contract.lifecycle.wait.kind !== 'not-applicable')
  ) {
    registryError(
      contract.operationId,
      'single-reveal-contract-invalid',
      'single-reveal disclosure requires an immediate human session with recovery and wait not applicable',
    );
  }
};

type AuthorityEffectKind = OperationContract['authorityEffect']['kind'];

const AUTHORITY_EFFECT_RULES: readonly {
  readonly rule: OperationRegistryRule;
  readonly message: string;
  readonly breaks: (contract: OperationContract, authority: AuthorityEffectKind) => boolean;
}[] = [
  {
    rule: 'read-must-declare-neither',
    message: 'a read operation must declare the authority effect neither',
    breaks: (contract, authority) =>
      contract.stateEffect.kind === 'read' && authority !== 'neither',
  },
  {
    rule: 'human-decision-must-declare-authority',
    message: 'a human-decision operation must declare grants, uses or reduces, never neither',
    breaks: (contract, authority) =>
      contract.stateEffect.kind === 'human-decision' && authority === 'neither',
  },
  {
    rule: 'authority-change-must-grant',
    message: 'an authority-change operation must declare the authority effect grants',
    breaks: (contract, authority) =>
      contract.stateEffect.kind === 'authority-change' && authority !== 'grants',
  },
  {
    rule: 'grant-requires-human-audience',
    message:
      'only a human-audience operation, or one the owner decides through a linked credential, may declare the authority effect grants',
    breaks: (contract, authority) =>
      authority === 'grants' &&
      contract.access.audience !== 'human' &&
      contract.access.ownerDecisionThrough === undefined,
  },
];

const validateAuthorityEffect = (contract: OperationContract): void => {
  const authority = contract.authorityEffect.kind;
  const broken = AUTHORITY_EFFECT_RULES.find(({ breaks }) => breaks(contract, authority));
  if (broken !== undefined) registryError(contract.operationId, broken.rule, broken.message);
};

const validateSecretInputFields = (contract: OperationContract): void => {
  for (const name of contract.access.secretInputFields ?? []) {
    const property: unknown =
      contract.input instanceof z.ZodObject && Object.hasOwn(contract.input.shape, name)
        ? contract.input.shape[name]
        : undefined;
    if (property === undefined) {
      return registryError(
        contract.operationId,
        'secret-input-field-unknown',
        `secret input field is not a property of the object input schema: ${name}`,
      );
    }
    const required: unknown = property instanceof z.ZodOptional ? property.unwrap() : property;
    if (!(required instanceof z.ZodString)) {
      return registryError(
        contract.operationId,
        'secret-input-field-not-string',
        `secret input field must be a string property: ${name}`,
      );
    }
  }
};

const accept = (
  definition: OperationDefinition,
): {
  readonly contract: OperationContract;
  readonly published: PublishedOperationContract;
} => {
  const candidate = definition as OperationDefinition & {
    readonly contract?: unknown;
    readonly handler?: unknown;
  };
  const rawOperationId =
    typeof candidate.contract === 'object' &&
    candidate.contract !== null &&
    'operationId' in candidate.contract &&
    typeof candidate.contract.operationId === 'string'
      ? candidate.contract.operationId
      : '<unknown-operation>';
  const parsed = OperationContractBoundarySchema.safeParse(candidate.contract);
  if (!parsed.success) {
    return registryError(
      rawOperationId,
      'malformed-contract',
      'contract failed boundary validation',
    );
  }
  const contract = parsed.data;
  if (contract.aliases !== undefined) {
    registryError(contract.operationId, 'aliases-forbidden', 'operation aliases are forbidden');
  }
  if (typeof candidate.handler !== 'function') {
    registryError(contract.operationId, 'handler-required', 'operation handler is required');
  }
  validateCombination(contract);
  validateAuthorityEffect(contract);
  validateSecretInputFields(contract);
  const inputJsonSchema = markSecretInputFields(
    schemaArtifact(contract.operationId, contract.input, 'input'),
    contract.access.secretInputFields,
  );
  const outputJsonSchema = schemaArtifact(contract.operationId, contract.output, 'output');
  validateResultOutcomes(contract, outputJsonSchema);
  const artifact = normativeArtifact(contract, inputJsonSchema, outputJsonSchema);
  const published = {
    operationId: contract.operationId,
    owner: contract.owner,
    contractVersion: contract.contractVersion,
    inputDigest: canonicalJsonSha256(inputJsonSchema),
    outputDigest: canonicalJsonSha256(outputJsonSchema),
    contractDigest: canonicalJsonSha256(artifact),
    inputJsonSchema,
    outputJsonSchema,
    artifact,
  };
  OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId: published.operationId,
    contractVersion: published.contractVersion,
    inputDigest: published.inputDigest,
    outputDigest: published.outputDigest,
    contractDigest: published.contractDigest,
  });
  return {
    contract,
    published: deepFreeze(published),
  };
};

export const makeOperationRegistry = (
  definitions: readonly OperationDefinition[],
  options: {
    readonly mintCatalogRevision?: () => string;
  } = {},
): OperationRegistry => {
  const byId = new Map<string, Readonly<OperationDefinition>>();
  const descriptions = new Map<string, PublishedOperationContract>();
  const owners = new Map<OperationId, string>();
  const published: PublishedOperationRegistration[] = [];
  for (const definition of definitions) {
    const accepted = accept(definition);
    const entry = accepted.published;
    const existing = byId.get(entry.operationId);
    if (existing !== undefined) {
      const rule =
        owners.get(entry.operationId) === accepted.contract.owner
          ? 'duplicate-operation-id'
          : 'owner-conflict';
      registryError(entry.operationId, rule, 'operation ID must have exactly one owner');
    }
    byId.set(
      entry.operationId,
      deepFreeze({ contract: accepted.contract, handler: definition.handler }),
    );
    owners.set(entry.operationId, accepted.contract.owner);
    descriptions.set(entry.operationId, entry);
    published.push(
      deepFreeze({
        operationId: entry.operationId,
        owner: entry.owner,
        contractVersion: entry.contractVersion,
        inputDigest: entry.inputDigest,
        outputDigest: entry.outputDigest,
        contractDigest: entry.contractDigest,
      }),
    );
  }
  published.sort((left, right) => left.operationId.localeCompare(right.operationId));
  const snapshot = deepFreeze({
    catalogRevision: CatalogRevisionSchema.parse(
      options.mintCatalogRevision?.() ?? `catalog_${randomUUID()}`,
    ),
    operations: published,
  });
  return {
    snapshot,
    describe: (operationId) => descriptions.get(operationId),
    resolve: (operationId) => byId.get(operationId),
  };
};

const operationReference = (contract: PublishedOperationContract): OperationReference =>
  OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId: contract.operationId,
    contractVersion: contract.contractVersion,
    inputDigest: contract.inputDigest,
    outputDigest: contract.outputDigest,
    contractDigest: contract.contractDigest,
  });

const queryRequestFieldPath = (
  path: readonly (string | number)[],
): readonly (string | number)[] => {
  if (path.length === 1 && path[0] === 'input') return ['arguments'];
  if (path.length === 1 && path[0] === 'operation') return ['queryKind'];
  return path;
};

const withQueryRequestFields = (result: InvocationDispatchResult): InvocationDispatchResult => {
  if (result.kind !== 'invocation-rejected') return result;
  return InvocationRejectedSchema.parse({
    revision: result.revision,
    kind: result.kind,
    code: result.code,
    retryable: result.retryable,
    fieldIssues: result.fieldIssues.map((issue) => ({
      revision: issue.revision,
      kind: issue.kind,
      path: [...queryRequestFieldPath(issue.path)],
      code: issue.code,
      message: issue.message,
    })),
    ...(result.currentContract === undefined ? {} : { currentContract: result.currentContract }),
    nextActions: result.nextActions,
    trace: result.trace,
  });
};

const reject = (input: {
  readonly trace: TraceCorrelation;
  readonly code: string;
  readonly issueCode?: string;
  readonly path: readonly (string | number)[];
  readonly message: string;
  readonly currentContract?: OperationReference;
  readonly inspect?: { readonly recordType: string; readonly recordId: string };
}): InvocationDispatchResult =>
  InvocationRejectedSchema.parse({
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code: input.code,
    retryable: false,
    fieldIssues: [
      {
        revision: 'field-issue.v1',
        kind: 'field-issue',
        path: [...input.path],
        code: input.issueCode ?? input.code,
        message: input.message,
      },
    ],
    currentContract: input.currentContract,
    nextActions: [
      ...(input.currentContract === undefined
        ? []
        : [
            {
              revision: 'safe-next-action.v1',
              kind: 'refresh-contract',
              operation: input.currentContract,
            },
          ]),
      ...(input.inspect === undefined
        ? []
        : [
            {
              revision: 'safe-next-action.v1',
              kind: 'inspect-record',
              record: {
                revision: 'durable-record-reference.v1',
                kind: 'durable-record-reference',
                recordType: input.inspect.recordType,
                recordId: input.inspect.recordId,
              },
            },
          ]),
    ],
    trace: input.trace,
  });

export type DisclosureProfileBuilder = (
  output: unknown,
  principal: VerifiedPrincipalContext,
) => unknown;

export type RecordVersionWaitResult =
  | {
      readonly kind: 'record-changed';
      readonly record: DurableRecordReference;
      readonly version: RecordVersion;
    }
  | {
      readonly kind: 'record-unchanged';
      readonly record: DurableRecordReference;
      readonly version: RecordVersion;
      readonly continuationAfterMs: number;
    };

export interface OperationDispatcher extends InvocationDispatcher {
  readonly answerOwnerConfirmation: (
    request: InvocationDispatchRequest,
    answering: { readonly confirmationId: string },
  ) => Effect.Effect<InvocationDispatchResult>;
  readonly admits: (principal: VerifiedPrincipalContext) => boolean;
  readonly describe: (
    operationId: string,
    principal: VerifiedPrincipalContext,
  ) => PublishedOperationContract | undefined;
  readonly waitForRecordVersion: <E>(input: {
    readonly record: DurableRecordReference;
    readonly lastObservedVersion: RecordVersion;
    readonly durationMs: number;
    readonly observe: Effect.Effect<number | RecordVersion, E>;
  }) => Effect.Effect<RecordVersionWaitResult, E>;
  readonly invocationExecutionShape: (
    operation: OperationReference,
    principal: VerifiedPrincipalContext,
  ) => 'immediate' | 'durable' | 'contract-mismatch' | undefined;
  readonly invocationOutcome: (operationId: string, output: unknown) => InvocationOutcome;
  readonly query: (request: {
    readonly principal: VerifiedPrincipalContext;
    readonly queryKind: string;
    readonly contractVersion: number;
    readonly contractDigest: string;
    readonly arguments: unknown;
    readonly cursor?: string;
    readonly trace: TraceCorrelation;
  }) => Effect.Effect<InvocationDispatchResult>;
}

const queryHandlerInput = (
  queryArguments: unknown,
  cursor: string | undefined,
  pagination: OperationContract['lifecycle']['pagination']['kind'],
):
  | { readonly kind: 'accepted'; readonly input: unknown }
  | { readonly kind: 'rejected'; readonly path: readonly string[]; readonly message: string } => {
  if (cursor === undefined) return { kind: 'accepted', input: queryArguments };
  if (pagination !== 'opaque-cursor') {
    return {
      kind: 'rejected',
      path: ['cursor'],
      message: 'query cursor requires opaque-cursor pagination',
    };
  }
  if (
    typeof queryArguments !== 'object' ||
    queryArguments === null ||
    Array.isArray(queryArguments)
  ) {
    return {
      kind: 'rejected',
      path: ['arguments'],
      message: 'query arguments must be an object to carry a cursor',
    };
  }
  if (Object.hasOwn(queryArguments, 'cursor')) {
    return {
      kind: 'rejected',
      path: ['arguments', 'cursor'],
      message: 'query arguments must not carry a cursor field',
    };
  }
  return { kind: 'accepted', input: { ...queryArguments, cursor } };
};

const asVersion = (value: number | RecordVersion): RecordVersion =>
  typeof value === 'number'
    ? {
        revision: 'record-version.v1',
        kind: 'record-version',
        value,
      }
    : value;

export type GrantAuthorization = (
  request: {
    readonly principal: VerifiedPrincipalContext;
    readonly operationId: string;
    readonly inputDigest: string;
    readonly throughAssociation?: {
      readonly requiredScopes: readonly string[];
      readonly ownerConfirms: boolean;
      readonly listedAs: 'always' | 'when-it-widens';
    };
  },
  invocation?: { readonly input: unknown; readonly judgedFactJson?: string },
) => Promise<
  | {
      readonly kind: 'owner-decision';
      readonly operationId: string;
      readonly inputDigest: string;
      readonly ownerId?: string;
    }
  | {
      readonly kind: 'owner-confirmation-requested';
      readonly operationId: string;
      readonly inputDigest: string;
      readonly record: { readonly recordType: string; readonly recordId: string };
      readonly expiresAt: string;
    }
  | { readonly kind: 'refused'; readonly reason: string }
>;

export type GrantEvidence = OperationGrantEvidence;

export type OwnerRepresentationCheck = (request: {
  readonly principal: NonHumanCredentialPrincipalContext;
  readonly operationId: string;
  readonly requiredScopes: readonly string[];
  readonly unrestrictedOnly?: boolean;
}) => Promise<OwnerRepresentation | null>;

const ownCredential = (
  principal: NonHumanCredentialPrincipalContext,
): NonHumanCredentialPrincipalContext => {
  if (principal.representing === undefined) return principal;
  const { representing: _ignored, ...own } = principal;
  return own;
};

const withoutRepresentation = (principal: VerifiedPrincipalContext): VerifiedPrincipalContext =>
  principal.kind === 'non-human-credential' ? ownCredential(principal) : principal;

const refuseEveryGrant: GrantAuthorization = () =>
  Promise.resolve({ kind: 'refused', reason: 'no-owner-decision' });

export const makeOperationDispatcher = (input: {
  readonly registry: OperationRegistry;
  readonly waitPollIntervalMs?: number;
  readonly diagnosticReference?: () => string;
  readonly now?: () => number;
  readonly handlerContext?: (request: InvocationDispatchRequest) => unknown;
  readonly admitsPrincipal?: (principal: VerifiedPrincipalContext) => boolean;
  readonly disclosureProfiles: Readonly<Record<string, DisclosureProfileBuilder>>;
  readonly capabilityActivations?: readonly CapabilityActivationRecord[];
  readonly grantAuthorization?: GrantAuthorization;
  readonly ownerRepresentation?: OwnerRepresentationCheck;
}): OperationDispatcher => {
  for (const operation of input.registry.snapshot.operations) {
    const definition = input.registry.resolve(operation.operationId);
    if (
      definition !== undefined &&
      input.disclosureProfiles[definition.contract.access.disclosureProfile] === undefined
    ) {
      throw new Error(
        `disclosure profile is not registered: ${definition.contract.access.disclosureProfile}`,
      );
    }
  }
  const admits = (principal: VerifiedPrincipalContext): boolean =>
    input.admitsPrincipal?.(principal) !== false;
  const admittedAndVisible = (
    principal: VerifiedPrincipalContext,
    contract: OperationContract,
  ): boolean => admits(principal) && principalCanSeeOperation(principal, contract);
  const describe = (
    operationId: string,
    principal: VerifiedPrincipalContext,
  ): PublishedOperationContract | undefined => {
    const definition = input.registry.resolve(operationId);
    if (definition === undefined || !admittedAndVisible(principal, definition.contract)) {
      return undefined;
    }
    return input.registry.describe(operationId);
  };

  const now = input.now ?? Date.now;
  const disclosureFailure = (failure: {
    readonly request: InvocationDispatchRequest;
    readonly published: PublishedOperationContract;
    readonly definition: Readonly<OperationDefinition>;
    readonly entry:
      | { readonly phase: 'handler'; readonly thrown: unknown }
      | {
          readonly phase: Exclude<DisclosureDiagnostic['phase'], 'handler'>;
          readonly fieldPaths: readonly SecretMaterialPath[];
        };
    readonly record: (diagnostic: DisclosureDiagnostic) => void;
  }): InvocationDispatchResult => {
    const diagnosticReference =
      input.diagnosticReference?.() ?? `diagnostic_${randomUUID().replaceAll('-', '')}`;
    failure.record(
      DisclosureDiagnosticSchema.parse({
        revision: DISCLOSURE_DIAGNOSTIC_REVISION,
        diagnosticReference,
        operationId: failure.published.operationId,
        contractVersion: failure.published.contractVersion,
        disclosureProfile: failure.definition.contract.access.disclosureProfile,
        outputDigest: failure.published.outputDigest,
        ...(failure.entry.phase === 'handler'
          ? {
              phase: failure.entry.phase,
              fieldPaths: [],
              recordedAt: new Date(now()).toISOString(),
              errorType: diagnosticErrorType(failure.entry.thrown),
            }
          : { phase: failure.entry.phase, fieldPaths: failure.entry.fieldPaths }),
      }),
    );
    return DisclosureFailureSchema.parse({
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference,
      trace: failure.request.trace,
    });
  };

  const execute = async (
    request: InvocationDispatchRequest,
    published: PublishedOperationContract,
    definition: Readonly<OperationDefinition>,
    record: (diagnostic: DisclosureDiagnostic) => void,
    answering?: { readonly confirmationId: string },
  ): Promise<InvocationDispatchResult> => {
    if (answering !== undefined && request.principal.kind !== 'human-session') {
      return reject({
        trace: request.trace,
        code: 'OPERATION_UNAVAILABLE',
        path: ['operation'],
        message: 'only the installation owner answers an ask',
      });
    }
    if (input.capabilityActivations !== undefined) {
      const availability = assessOperationAvailability(
        request.principal,
        definition.contract,
        input.capabilityActivations,
      );
      if (availability.kind === 'hidden') {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNKNOWN',
          path: ['operation'],
          message: 'operation is not available',
        });
      }
      if (availability.kind === 'unavailable') {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNAVAILABLE',
          path: ['operation'],
          message: availability.blocker?.message ?? 'operation is unavailable',
        });
      }
    }
    const missingScope = definition.contract.access.requiredScopes.find(
      (scope) => !request.principal.scopes.some((candidate) => candidate === scope),
    );
    if (missingScope !== undefined) {
      return reject({
        trace: request.trace,
        code: 'MISSING_SCOPE',
        path: ['principal', 'scopes'],
        message: `required scope is missing: ${missingScope}`,
      });
    }
    let encodedInput: string;
    try {
      const serialized = JSON.stringify(request.input);
      if (serialized === undefined) {
        return reject({
          trace: request.trace,
          code: 'INPUT_INVALID',
          path: ['input'],
          message: 'operation input cannot be encoded',
        });
      }
      encodedInput = serialized;
    } catch {
      return reject({
        trace: request.trace,
        code: 'INPUT_INVALID',
        path: ['input'],
        message: 'operation input cannot be encoded',
      });
    }
    const inputBytes = Buffer.byteLength(encodedInput);
    if (inputBytes > definition.contract.access.sizeBounds.inputBytes) {
      return reject({
        trace: request.trace,
        code: 'INPUT_TOO_LARGE',
        path: ['input'],
        message: 'operation input exceeds its size bound',
      });
    }
    const inputSnapshot: unknown = parseJsonAnySpelling(encodedInput);
    const parsedInput = definition.contract.input.safeParse(inputSnapshot);
    if (!parsedInput.success) {
      return reject({
        trace: request.trace,
        code: 'INPUT_INVALID',
        path: ['input'],
        message: 'operation input does not match the accepted contract',
      });
    }
    let grant: GrantEvidence | undefined;
    const ownerRefusal = async (evidence: GrantEvidence, needed?: OwnerConfirmationNeeded) => {
      const judgedFactJson = needed?.judgedFactJson;
      let authorized: Awaited<ReturnType<GrantAuthorization>>;
      try {
        authorized = await (input.grantAuthorization ?? refuseEveryGrant)(evidence, {
          input: inputSnapshot,
          ...(judgedFactJson === undefined ? {} : { judgedFactJson }),
        });
      } catch {
        authorized = { kind: 'refused', reason: 'owner-decision-unavailable' };
      }
      if (
        authorized.kind === 'owner-confirmation-requested' &&
        authorized.operationId === evidence.operationId &&
        authorized.inputDigest === evidence.inputDigest
      ) {
        return reject({
          trace: request.trace,
          code: OWNER_CONFIRMATION_REJECTION_CODE,
          path: ['operation'],
          message: `${needed?.message ?? 'the installation owner confirms this'}: ask ${authorized.record.recordId} waits for the owner's answer until ${authorized.expiresAt}, and nothing changes unless they confirm it`,
          inspect: authorized.record,
        });
      }
      if (
        authorized.kind === 'owner-decision' &&
        authorized.operationId === evidence.operationId &&
        authorized.inputDigest === evidence.inputDigest &&
        (evidence.principal.kind !== 'non-human-credential' || authorized.ownerId !== undefined)
      ) {
        return authorized.ownerId;
      }
      return reject({
        trace: request.trace,
        code: 'OPERATION_UNAVAILABLE',
        path: ['operation'],
        message: `${
          definition.contract.authorityEffect.kind === 'grants'
            ? 'only the installation owner can grant authority'
            : 'only the installation owner can do this'
        }${authorized.kind === 'refused' ? ` (${authorized.reason})` : ''}`,
      });
    };
    if (answering !== undefined && definition.contract.access.ownerDecisionThrough === undefined) {
      return reject({
        trace: request.trace,
        code: 'OPERATION_UNAVAILABLE',
        path: ['operation'],
        message: 'no linked credential asks the owner for this operation',
      });
    }
    if (
      definition.contract.authorityEffect.kind === 'grants' ||
      definition.contract.access.ownerDecision === 'required'
    ) {
      grant = Object.freeze({
        principal: request.principal,
        operationId: definition.contract.operationId,
        inputDigest: canonicalJsonSha256(inputSnapshot),
        ...(definition.contract.access.ownerDecisionThrough === undefined
          ? {}
          : {
              throughAssociation: Object.freeze({
                requiredScopes: Object.freeze([...definition.contract.access.requiredScopes]),
                ownerConfirms: false,
                listedAs: definition.contract.access.ownerDecisionThrough.ownerConfirms,
              }),
            }),
        ...(answering === undefined ? {} : { answering: Object.freeze({ ...answering }) }),
      });
      const admitted = await ownerRefusal(grant);
      if (typeof admitted === 'object') return admitted;
      if (grant.principal.kind === 'non-human-credential' && admitted !== undefined) {
        grant = Object.freeze({ ...grant, decidedForOwnerId: admitted });
      }
    }
    if (
      definition.contract.access.linkedAgentRead !== undefined &&
      request.principal.kind === 'non-human-credential'
    ) {
      let linked: OwnerRepresentation | null = null;
      try {
        linked =
          (await input.ownerRepresentation?.({
            principal: ownCredential(request.principal),
            operationId: definition.contract.operationId,
            requiredScopes: definition.contract.access.requiredScopes,
            unrestrictedOnly: true,
          })) ?? null;
      } catch {
        linked = null;
      }
      if (linked === null) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNAVAILABLE',
          path: ['operation'],
          message:
            "a linked credential reads this only through the owner's live unrestricted association",
        });
      }
    }
    let principal = withoutRepresentation(request.principal);
    if (
      definition.contract.access.ownerView === 'workspace' &&
      principal.kind === 'non-human-credential' &&
      input.ownerRepresentation !== undefined
    ) {
      let representing: OwnerRepresentation | null;
      try {
        representing = await input.ownerRepresentation({
          principal,
          operationId: definition.contract.operationId,
          requiredScopes: definition.contract.access.requiredScopes,
        });
      } catch {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNAVAILABLE',
          path: ['operation'],
          message: "the owner's association with this credential cannot be checked",
        });
      }
      if (representing !== null) principal = { ...principal, representing };
    }
    const handled = principal === request.principal ? request : { ...request, principal };
    let output: unknown;
    try {
      output = await definition.handler(
        parsedInput.data,
        input.handlerContext?.(handled) ?? handled.principal,
        grant,
      );
    } catch (thrown) {
      const refusedAnswer = answering === undefined ? undefined : ownerAnswerRefused(thrown);
      if (refusedAnswer !== undefined) {
        return reject({
          trace: request.trace,
          code: OWNER_CONFIRMATION_REJECTION_CODE,
          issueCode: refusalIssueCode(refusedAnswer.reason),
          path: ['operation'],
          message: refusedAnswer.message,
        });
      }
      const unreadableRecord = storedRecordUnreadable(thrown);
      if (unreadableRecord !== undefined) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNAVAILABLE',
          issueCode: STORED_RECORD_UNREADABLE_ISSUE,
          path: ['operation'],
          message: unreadableRecord.message,
        });
      }
      if (grant !== undefined) {
        const raised = grant.throughAssociation;
        const needed = ownerConfirmationNeeded(thrown);
        const withdrawn =
          raised !== undefined && !raised.ownerConfirms && needed !== undefined
            ? await ownerRefusal(
                Object.freeze({
                  ...grant,
                  throughAssociation: Object.freeze({ ...raised, ownerConfirms: true }),
                }),
                needed,
              )
            : await ownerRefusal(grant);
        if (typeof withdrawn === 'object') return withdrawn;
      }
      return disclosureFailure({
        request,
        published,
        definition,
        entry: { phase: 'handler', thrown },
        record,
      });
    }
    let shapedOutput: unknown;
    try {
      shapedOutput = input.disclosureProfiles[definition.contract.access.disclosureProfile]?.(
        output,
        request.principal,
      );
    } catch {
      return disclosureFailure({
        request,
        published,
        definition,
        entry: { phase: 'disclosure-profile', fieldPaths: [] },
        record,
      });
    }
    const parsedOutput = definition.contract.output.safeParse(shapedOutput);
    if (!parsedOutput.success) {
      return reject({
        trace: request.trace,
        code: 'OUTPUT_INVALID',
        path: ['output'],
        message: 'operation output does not match the accepted contract',
      });
    }
    const secretPaths = secretMaterialPaths(
      parsedOutput.data,
      definition.contract.access.disclosureProfile,
    );
    if (secretPaths.length > 0) {
      return disclosureFailure({
        request,
        published,
        definition,
        entry: {
          phase: 'secret-scan',
          fieldPaths: secretPaths
            .slice(0, MAX_FIELD_ISSUES)
            .map(diagnosticFieldPath(published.outputJsonSchema)),
        },
        record,
      });
    }
    const submittedSecrets = submittedSecretValues(
      definition.contract.access.secretInputFields,
      parsedInput.data,
    );
    const echoedSecretPaths = submittedSecretPaths(parsedOutput.data, submittedSecrets);
    if (echoedSecretPaths.length > 0) {
      return disclosureFailure({
        request,
        published,
        definition,
        entry: {
          phase: 'secret-scan',
          fieldPaths: echoedSecretPaths
            .slice(0, MAX_FIELD_ISSUES)
            .map(diagnosticFieldPath(published.outputJsonSchema, submittedSecrets)),
        },
        record,
      });
    }
    if (
      (() => {
        try {
          return (
            Buffer.byteLength(JSON.stringify(parsedOutput.data)) >
            definition.contract.access.sizeBounds.outputBytes
          );
        } catch {
          return true;
        }
      })()
    ) {
      return reject({
        trace: request.trace,
        code: 'OUTPUT_TOO_LARGE',
        path: ['output'],
        message: 'operation output exceeds its size bound',
      });
    }
    return NormalizedInvocationResultSchema.parse({
      revision: 'normalized-invocation-result.v1',
      kind: 'normalized-result',
      output: parsedOutput.data,
      trace: request.trace,
    });
  };

  const emittingDiagnostics = <A>(
    run: (record: (diagnostic: DisclosureDiagnostic) => void) => Promise<A>,
  ): Effect.Effect<A> =>
    Effect.suspend(() => {
      const recorded: DisclosureDiagnostic[] = [];
      return defectOnRejection(() =>
        run((diagnostic) => {
          recorded.push(diagnostic);
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.forEach(
            recorded,
            (diagnostic) =>
              Effect.logWarning('disclosure failed').pipe(
                annotateLog({ [DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION]: diagnostic }),
              ),
            { discard: true },
          ),
        ),
      );
    });

  const dispatchAnswering = (
    request: InvocationDispatchRequest,
    answering?: { readonly confirmationId: string },
  ): Effect.Effect<InvocationDispatchResult> =>
    emittingDiagnostics(async (record) => {
      const published = input.registry.describe(request.operation.operationId);
      const definition = input.registry.resolve(request.operation.operationId);
      if (
        published === undefined ||
        definition === undefined ||
        !admittedAndVisible(request.principal, definition.contract)
      ) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNKNOWN',
          path: ['operation'],
          message: 'operation is not available',
        });
      }
      const currentContract = operationReference(published);
      if (request.operation.contractVersion !== currentContract.contractVersion) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_VERSION_STALE',
          path: ['operation', 'contractVersion'],
          message: 'operation contract version is stale',
          currentContract,
        });
      }
      if (
        request.operation.contractDigest !== currentContract.contractDigest ||
        request.operation.inputDigest !== currentContract.inputDigest ||
        request.operation.outputDigest !== currentContract.outputDigest
      ) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_DIGEST_STALE',
          path: ['operation', 'contractDigest'],
          message: 'operation contract digest is stale',
          currentContract,
        });
      }
      return execute(request, published, definition, record, answering);
    });

  const dispatch = (request: InvocationDispatchRequest): Effect.Effect<InvocationDispatchResult> =>
    dispatchAnswering(request);

  const query: OperationDispatcher['query'] = (request) =>
    emittingDiagnostics(async (record) => {
      const published = input.registry.describe(request.queryKind);
      const definition = input.registry.resolve(request.queryKind);
      if (
        published === undefined ||
        definition === undefined ||
        !admittedAndVisible(request.principal, definition.contract) ||
        definition.contract.stateEffect.kind !== 'read'
      ) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_UNKNOWN',
          path: ['queryKind'],
          message: 'query kind is not available',
        });
      }
      const currentContract = operationReference(published);
      if (request.contractVersion !== currentContract.contractVersion) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_VERSION_STALE',
          path: ['contractVersion'],
          message: 'query contract version is stale',
          currentContract,
        });
      }
      if (request.contractDigest !== currentContract.contractDigest) {
        return reject({
          trace: request.trace,
          code: 'OPERATION_DIGEST_STALE',
          path: ['contractDigest'],
          message: 'query contract digest is stale',
          currentContract,
        });
      }
      const handlerInput = queryHandlerInput(
        request.arguments,
        request.cursor,
        definition.contract.lifecycle.pagination.kind,
      );
      if (handlerInput.kind === 'rejected') {
        return reject({
          trace: request.trace,
          code: 'INPUT_INVALID',
          path: handlerInput.path,
          message: handlerInput.message,
        });
      }
      return withQueryRequestFields(
        await execute(
          {
            principal: request.principal,
            operation: currentContract,
            input: handlerInput.input,
            trace: request.trace,
          },
          published,
          definition,
          record,
        ),
      );
    });

  const waitForRecordVersion = <E>(waitInput: {
    readonly record: DurableRecordReference;
    readonly lastObservedVersion: RecordVersion;
    readonly durationMs: number;
    readonly observe: Effect.Effect<number | RecordVersion, E>;
  }): Effect.Effect<RecordVersionWaitResult, E> =>
    Effect.gen(function* () {
      const last = waitInput.lastObservedVersion.value;
      const observed = Effect.flatMap(waitInput.observe, (value) => {
        const version = asVersion(value);
        return version.value < last
          ? Effect.die(new Error('record version observer returned a regressed version'))
          : Effect.succeed(version);
      });
      const startedAt = Date.now();
      const interval = input.waitPollIntervalMs ?? 10;
      let current = yield* observed;
      while (current.value <= last && Date.now() - startedAt < waitInput.durationMs) {
        yield* Effect.sleep(Math.min(interval, waitInput.durationMs));
        current = yield* observed;
      }
      const result: RecordVersionWaitResult =
        current.value > last
          ? { kind: 'record-changed', record: waitInput.record, version: current }
          : {
              kind: 'record-unchanged',
              record: waitInput.record,
              version: current,
              continuationAfterMs: waitInput.durationMs,
            };
      return result;
    });

  const invocationExecutionShape = (
    operation: OperationReference,
    principal: VerifiedPrincipalContext,
  ): 'immediate' | 'durable' | 'contract-mismatch' | undefined => {
    const definition = input.registry.resolve(operation.operationId);
    const published = input.registry.describe(operation.operationId);
    if (
      definition === undefined ||
      published === undefined ||
      !admittedAndVisible(principal, definition.contract)
    ) {
      return undefined;
    }
    const current = operationReference(published);
    if (
      operation.contractVersion !== current.contractVersion ||
      operation.inputDigest !== current.inputDigest ||
      operation.outputDigest !== current.outputDigest ||
      operation.contractDigest !== current.contractDigest
    ) {
      return 'contract-mismatch';
    }
    return definition.contract.execution.kind;
  };

  const outcomeOf = (operationId: string, output: unknown): InvocationOutcome => {
    const definition = input.registry.resolve(operationId);
    return definition === undefined
      ? { kind: 'refused', code: 'OPERATION_UNKNOWN' }
      : invocationOutcome(definition.contract.resultOutcomes, output);
  };

  return {
    admits,
    describe,
    dispatch,
    answerOwnerConfirmation: dispatchAnswering,
    invocationExecutionShape,
    invocationOutcome: outcomeOf,
    query,
    waitForRecordVersion,
  };
};

export interface ScopedOperationDescription {
  readonly operationId: OperationId;
  readonly availability: Exclude<OperationAvailabilityDecision['kind'], 'hidden'>;
  readonly restoringUnit: string | null;
  readonly blocker: OperationAvailabilityDecision['blocker'];
  readonly published: PublishedOperationContract;
}

export const describeScopedOperation = (
  registry: OperationRegistry,
  operationId: string,
  principal: VerifiedPrincipalContext,
  activations: readonly CapabilityActivationRecord[],
): ScopedOperationDescription | undefined => {
  const definition = registry.resolve(operationId);
  const published = registry.describe(operationId);
  if (definition === undefined || published === undefined) return undefined;
  const availability = assessOperationAvailability(principal, definition.contract, activations);
  if (availability.kind === 'hidden') return undefined;
  return {
    operationId: definition.contract.operationId,
    availability: availability.kind,
    restoringUnit: availability.restoringUnit,
    blocker: availability.blocker,
    published,
  };
};

export const listScopedOperations = (
  registry: OperationRegistry,
  principal: VerifiedPrincipalContext,
  activations: readonly CapabilityActivationRecord[],
): readonly ScopedOperationDescription[] =>
  registry.snapshot.operations.flatMap((operation) => {
    const described = describeScopedOperation(
      registry,
      operation.operationId,
      principal,
      activations,
    );
    return described === undefined ? [] : [described];
  });

export type ContractsAssembly = OperationRegistry & OperationDispatcher;
