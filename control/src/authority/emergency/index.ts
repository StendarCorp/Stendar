import { z } from 'zod';
import type { EffectFacts } from '../../contracts/index.js';

declare const EmergencyRestrictionIdTypeId: unique symbol;
declare const EmergencyGrantIdTypeId: unique symbol;

export type EmergencyRestrictionId = string & {
  readonly [EmergencyRestrictionIdTypeId]: typeof EmergencyRestrictionIdTypeId;
};
export type EmergencyGrantId = string & {
  readonly [EmergencyGrantIdTypeId]: typeof EmergencyGrantIdTypeId;
};

const emergencyRestrictionIdPattern = /^emr_[0-9a-f]{32}$/u;
const emergencyGrantIdPattern = /^emg_[0-9a-f]{32}$/u;
const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);

export const EMERGENCY_SELF_PRINCIPAL_KINDS = ['agent', 'automation'] as const;
export const EMERGENCY_CAPABILITIES = ['stop', 'resume'] as const;
export const MAXIMUM_LISTED_ACTIONS = 100;

const selfScopeSchema = z
  .object({
    kind: z.literal('self'),
    principalKind: z.enum(EMERGENCY_SELF_PRINCIPAL_KINDS),
    principalId: safeToken,
  })
  .strict();

const workspaceScopeSchema = z
  .object({
    kind: z.literal('workspace'),
    workspaceId: safeToken,
  })
  .strict();

const connectorScopeSchema = z
  .object({
    kind: z.literal('connector'),
    bindingId: safeToken,
  })
  .strict();

const globalScopeSchema = z.object({ kind: z.literal('global') }).strict();

export const EmergencyScopeSchema = z.discriminatedUnion('kind', [
  selfScopeSchema,
  workspaceScopeSchema,
  connectorScopeSchema,
  globalScopeSchema,
]);

export const EmergencyCapabilitySchema = z.enum(EMERGENCY_CAPABILITIES);

export const EmergencyAuthorityProposalSchema = z
  .object({
    kind: z.literal('grant_emergency_authority'),
    capability: EmergencyCapabilitySchema,
    scope: EmergencyScopeSchema,
  })
  .strict();

export type EmergencyScope = z.infer<typeof EmergencyScopeSchema>;
export type EmergencySelfScope = z.infer<typeof selfScopeSchema>;
export type EmergencyCapability = z.infer<typeof EmergencyCapabilitySchema>;
export type EmergencyAuthorityProposal = z.infer<typeof EmergencyAuthorityProposalSchema>;

export const EmergencyRestrictionIdSchema = z.string().regex(emergencyRestrictionIdPattern);
export const EmergencyScopeKeySchema = z.string().min(1).max(256);
const listedActionIdSchema = z.string().regex(/^act_[0-9a-f]{32}$/u);
const revokedCountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const selfStopVersionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const bareResult = <const Kinds extends readonly [string, ...string[]]>(kinds: Kinds) =>
  z.object({ kind: z.enum(kinds) }).strict();

const reusedKeySchema = z
  .object({ kind: z.literal('rejected'), reason: z.literal('idempotency-mismatch') })
  .strict();

const EmergencySelfStopSettingSchema = z
  .object({
    principalKind: selfScopeSchema.shape.principalKind,
    principalId: selfScopeSchema.shape.principalId,
    enabled: z.boolean(),
    version: selfStopVersionSchema,
  })
  .strict();

export const EmergencyStopOutputSchema = z.union([
  z
    .object({
      kind: z.literal('stopped'),
      restrictionId: EmergencyRestrictionIdSchema,
      scopeKey: EmergencyScopeKeySchema,
      cancelledActionIds: z.array(listedActionIdSchema).max(MAXIMUM_LISTED_ACTIONS).nullable(),
      cancelledActionCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
      cancellationComplete: z.boolean(),
      heldActionIds: z.array(listedActionIdSchema).max(MAXIMUM_LISTED_ACTIONS).nullable(),
      heldActionCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
      replayed: z.boolean(),
    })
    .strict(),
  bareResult(['forbidden', 'unknown']),
  reusedKeySchema,
]);

export const EmergencyResumeOutputSchema = z.union([
  z
    .object({
      kind: z.literal('resumed'),
      restrictionId: EmergencyRestrictionIdSchema,
      scopeKey: EmergencyScopeKeySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('work_held'),
      scopeKey: EmergencyScopeKeySchema,
      unstartedActionIds: z
        .array(listedActionIdSchema)
        .min(1)
        .max(MAXIMUM_LISTED_ACTIONS)
        .nullable(),
      unstartedActionCount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    })
    .strict(),
  bareResult(['not_stopped', 'forbidden', 'unknown']),
  reusedKeySchema,
]);

export const EmergencySelfStopOutputSchema = z.union([
  z
    .object({
      kind: z.enum(['set', 'version_conflict']),
      setting: EmergencySelfStopSettingSchema,
    })
    .strict(),
  bareResult(['unknown']),
]);

export const EmergencyGrantRevokeOutputSchema = z.union([
  z.object({ kind: z.literal('revoked'), revokedCount: revokedCountSchema }).strict(),
  bareResult(['none_active']),
]);

export type EmergencyStopOutput = z.infer<typeof EmergencyStopOutputSchema>;
export type EmergencyResumeOutput = z.infer<typeof EmergencyResumeOutputSchema>;
export type EmergencySelfStopOutput = z.infer<typeof EmergencySelfStopOutputSchema>;
export type EmergencyGrantRevokeOutput = z.infer<typeof EmergencyGrantRevokeOutputSchema>;

export interface UnreadableField {
  readonly kind: 'unreadable';
}

export type EmergencyActionSubject = Pick<EffectFacts, 'workspaceId' | 'bindingId'> & {
  readonly principalKind: 'human' | EmergencySelfScope['principalKind'];
  readonly principalId: string;
};

export type StoredActionSubject = {
  readonly [Field in keyof EmergencyActionSubject]: EmergencyActionSubject[Field] | UnreadableField;
};

export type ScopePlacement = 'inside' | 'outside' | 'unreadable';

export type EmergencyPrincipal = Pick<EmergencyActionSubject, 'principalKind' | 'principalId'>;

export type EmergencyGrantCoverageInput =
  | {
      readonly grantScope: EmergencyScope;
      readonly targetScope: EmergencySelfScope;
      readonly principalWorkspaceId?: string;
    }
  | {
      readonly grantScope: EmergencyScope;
      readonly targetScope: Exclude<EmergencyScope, EmergencySelfScope>;
      readonly principalWorkspaceId?: undefined;
    };

const generatedId = <A extends string>(
  value: string,
  isId: (value: string) => value is A,
  name: string,
): A => {
  if (!isId(value)) {
    throw new TypeError(`${name} must match the generated identifier`);
  }
  return value;
};

const isEmergencyRestrictionId = (value: string): value is EmergencyRestrictionId =>
  emergencyRestrictionIdPattern.test(value);
export const emergencyRestrictionId = (value: string): EmergencyRestrictionId =>
  generatedId(value, isEmergencyRestrictionId, 'emergency restriction ID');

const isEmergencyGrantId = (value: string): value is EmergencyGrantId =>
  emergencyGrantIdPattern.test(value);
export const emergencyGrantId = (value: string): EmergencyGrantId =>
  generatedId(value, isEmergencyGrantId, 'emergency grant ID');

export const emergencyScopeKey = (scope: EmergencyScope): string => {
  switch (scope.kind) {
    case 'self':
      return `self:${scope.principalKind}:${scope.principalId}`;
    case 'workspace':
      return `workspace:${scope.workspaceId}`;
    case 'connector':
      return `connector:${scope.bindingId}`;
    case 'global':
      return 'global';
    default: {
      const unreachable: never = scope;
      throw new TypeError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

const isSelfScopeOf = (scope: EmergencyScope, principal: EmergencyPrincipal): boolean =>
  scope.kind === 'self' &&
  scope.principalKind === principal.principalKind &&
  scope.principalId === principal.principalId;

const placement = (
  facts: readonly (readonly [string | UnreadableField, string])[],
): ScopePlacement => {
  if (facts.some(([stored]) => typeof stored !== 'string')) return 'unreadable';
  return facts.every(([stored, scoped]) => stored === scoped) ? 'inside' : 'outside';
};

export const placeInScope = (
  scope: EmergencyScope,
  action: StoredActionSubject,
): ScopePlacement => {
  switch (scope.kind) {
    case 'global':
      return 'inside';
    case 'workspace':
      return placement([[action.workspaceId, scope.workspaceId]]);
    case 'connector':
      return placement([[action.bindingId, scope.bindingId]]);
    case 'self':
      return placement([
        [action.principalKind, scope.principalKind],
        [action.principalId, scope.principalId],
      ]);
    default: {
      const unreachable: never = scope;
      throw new TypeError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

export const restrictionAppliesTo = (
  scope: EmergencyScope,
  action: EmergencyActionSubject,
): boolean => placeInScope(scope, action) === 'inside';

export const grantCovers = (input: EmergencyGrantCoverageInput): boolean => {
  const { grantScope, targetScope } = input;
  switch (grantScope.kind) {
    case 'global':
      return true;
    case 'workspace':
      return targetScope.kind === 'workspace'
        ? targetScope.workspaceId === grantScope.workspaceId
        : targetScope.kind === 'self' && input.principalWorkspaceId === grantScope.workspaceId;
    case 'connector':
      return targetScope.kind === 'connector' && targetScope.bindingId === grantScope.bindingId;
    case 'self':
      return targetScope.kind === 'self' && isSelfScopeOf(grantScope, targetScope);
    default: {
      const unreachable: never = grantScope;
      throw new TypeError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

export const derivedSelfStopAllowed = (input: {
  readonly principal: EmergencyPrincipal;
  readonly targetScope: EmergencyScope;
  readonly selfStopEnabled: boolean;
}): boolean =>
  input.principal.principalKind !== 'human' &&
  input.selfStopEnabled &&
  isSelfScopeOf(input.targetScope, input.principal);
