import { RefusedValueError } from '../../contracts/index.js';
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
const EMERGENCY_NEW_STOP_REASONS = ['lifted', 'unreadable', 'unconfirmed'] as const;
export const MAXIMUM_LISTED_CANCELLED_ACTIONS = 1_000;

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
export type EmergencyNewStopReason = (typeof EMERGENCY_NEW_STOP_REASONS)[number];
export type EmergencyAuthorityProposal = z.infer<typeof EmergencyAuthorityProposalSchema>;

export const EmergencyRestrictionIdSchema = z.string().regex(emergencyRestrictionIdPattern);
export const EmergencyScopeKeySchema = z.string().min(1).max(256);
const cancelledActionIdSchema = z.string().regex(/^act_[0-9a-f]{32}$/u);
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
      cancelledActionIds: z
        .array(cancelledActionIdSchema)
        .max(MAXIMUM_LISTED_CANCELLED_ACTIONS)
        .nullable(),
      cancelledActionCount: z.number().int().nonnegative().nullable(),
      replayed: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('needs_new_stop'),
      scopeKey: EmergencyScopeKeySchema,
      reason: z.enum(EMERGENCY_NEW_STOP_REASONS),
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

export type EmergencyActionSubject = Pick<EffectFacts, 'workspaceId'> & {
  readonly bindingId: string | null;
  readonly principalKind: 'human' | EmergencySelfScope['principalKind'];
  readonly principalId: string;
};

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
    throw new RefusedValueError(`${name} must match the generated identifier`);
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
      throw new RefusedValueError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

export type StoredEmergencyScope = EmergencyScope | 'unreadable';

export const emergencyScopeFromKey = (key: unknown): StoredEmergencyScope => {
  if (typeof key !== 'string') return 'unreadable';
  const [kind, ...rest] = key.split(':');
  const [principalKind, ...principalId] = rest;
  const scope = EmergencyScopeSchema.safeParse(
    {
      global: { kind },
      workspace: { kind, workspaceId: rest.join(':') },
      connector: { kind, bindingId: rest.join(':') },
      self: { kind, principalKind, principalId: principalId.join(':') },
    }[kind ?? ''],
  );
  return scope.success && emergencyScopeKey(scope.data) === key ? scope.data : 'unreadable';
};

const isSelfScopeOf = (scope: EmergencyScope, principal: EmergencyPrincipal): boolean =>
  scope.kind === 'self' &&
  scope.principalKind === principal.principalKind &&
  scope.principalId === principal.principalId;

export const restrictionAppliesTo = (
  scope: EmergencyScope,
  action: EmergencyActionSubject,
): boolean => {
  switch (scope.kind) {
    case 'global':
      return true;
    case 'workspace':
      return scope.workspaceId === action.workspaceId;
    case 'connector':
      return scope.bindingId === action.bindingId;
    case 'self':
      return isSelfScopeOf(scope, action);
    default: {
      const unreachable: never = scope;
      throw new TypeError(`unknown emergency scope ${String(unreachable)}`);
    }
  }
};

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
