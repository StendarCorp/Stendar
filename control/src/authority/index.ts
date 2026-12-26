import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonStringify, RefusedValueError } from '../contracts/index.js';
import { humanId, type HumanId } from '../identity/index.js';

export const ROUTING_RETRY_OPERATION = 'authority.routing.retry' as const;
export const ROUTES_LIST_OPERATION = 'authority.routes.list' as const;
export const ROUTES_HISTORY_OPERATION = 'authority.routes.history' as const;
export const ROUTES_REPLACE_OPERATION = 'authority.routes.replace' as const;
export const GRANTS_READ_OPERATION = 'authority.grants.read' as const;

export const EMERGENCY_LIST_OPERATION = 'authority.emergency.list' as const;
export const EMERGENCY_SELF_STOP_ENABLE_OPERATION = 'authority.emergency.self-stop.enable' as const;
export const EMERGENCY_SELF_STOP_DISABLE_OPERATION =
  'authority.emergency.self-stop.disable' as const;
export const EMERGENCY_GRANT_REVOKE_OPERATION = 'authority.emergency.grant.revoke' as const;
export const POLICY_READ_OPERATION = 'authority.policy.read' as const;

declare const GrantIdTypeId: unique symbol;
declare const ChallengeIdTypeId: unique symbol;

export const APPROVAL_ROUTING_MANAGE = 'approval_routing:manage' as const;
export const ROUTE_REPLACE_OPERATION = 'authority.route.replace' as const;
export const ROUTE_REMOVE_OPERATION = 'authority.route.remove' as const;

export const CONTROL_CHANGE_CATEGORIES = [
  'financial_authority',
  'policy',
  'human_security',
  'integration_access',
  'execution_controls',
] as const;

export type ControlChangeCategory = (typeof CONTROL_CHANGE_CATEGORIES)[number];
export type GrantId = string & { readonly [GrantIdTypeId]: typeof GrantIdTypeId };
export type RouteChallengeId = string & { readonly [ChallengeIdTypeId]: typeof ChallengeIdTypeId };
export type HumanIdValue = HumanId;

const maximumIdentifierCharacters = 128;
const digestKeyCount = 8;

const isGrantId = (value: string): value is GrantId =>
  value.length > 0 &&
  value.length <= maximumIdentifierCharacters &&
  !/[\u0000-\u001f\u007f]/u.test(value);

export const grantId = (value: string): GrantId => {
  if (!isGrantId(value)) {
    throw new RefusedValueError(
      'grant ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

const isRouteChallengeId = (value: string): value is RouteChallengeId =>
  /^hch_[0-9a-f]{32}$/u.test(value);

export const routeChallengeId = (value: string): RouteChallengeId => {
  if (!isRouteChallengeId(value)) {
    throw new RefusedValueError('route challenge ID must match the generated challenge identifier');
  }
  return value;
};

export const authorityHumanId = humanId;

export type GrantCreatedBy = { readonly kind: 'initial_enrollment' };

export interface RoutingGrant {
  readonly id: GrantId;
  readonly humanId: HumanId;
  readonly permission: typeof APPROVAL_ROUTING_MANAGE;
  readonly scope: 'global';
  readonly createdBy: GrantCreatedBy;
  readonly revokedAt: string | null;
}

export type RouteFallback =
  | { readonly kind: 'none' }
  | { readonly kind: 'human'; readonly humanId: HumanId; readonly delayMilliseconds: number };

const routeSelectorId = z.string().min(1).max(256);
const globalRouteSelector = z.object({ kind: z.literal('global') }).strict();
const categoryRouteSelector = z
  .object({
    kind: z.literal('control_change_category'),
    category: z.enum(CONTROL_CHANGE_CATEGORIES),
  })
  .strict();

export const UNSUPPORTED_ROUTE_SELECTOR_KINDS = [
  'account',
  'connector',
  'effect_type',
  'workspace',
] as const;

export const CanonicalRouteSelectorSchema = z.discriminatedUnion('kind', [
  globalRouteSelector,
  categoryRouteSelector,
]);

export const RouteSelectorSchema = z.discriminatedUnion('kind', [
  globalRouteSelector,
  categoryRouteSelector,
  z.object({ kind: z.literal('account'), accountId: routeSelectorId }).strict(),
  z.object({ kind: z.literal('connector'), connectorInstallationId: routeSelectorId }).strict(),
  z.object({ kind: z.literal('effect_type'), effectType: routeSelectorId }).strict(),
  z.object({ kind: z.literal('workspace'), workspaceId: routeSelectorId }).strict(),
]);

export type RouteSelector = z.infer<typeof RouteSelectorSchema>;
export type UnsupportedSelectorKind = (typeof UNSUPPORTED_ROUTE_SELECTOR_KINDS)[number];
export type CanonicalRouteSelector = z.infer<typeof CanonicalRouteSelectorSchema>;

export type RouteSelectorInterpretation =
  | {
      readonly kind: 'supported';
      readonly selectorKey: string;
      readonly canonical: CanonicalRouteSelector;
    }
  | { readonly kind: 'unsupported-selector'; readonly selectorKind: UnsupportedSelectorKind }
  | { readonly kind: 'invalid-selector' };

export type RouteMutation =
  | {
      readonly operation: typeof ROUTE_REPLACE_OPERATION;
      readonly selector: RouteSelector;
      readonly expectedRevision: number | null;
      readonly primaryHumanId: string;
      readonly fallback: RouteFallback;
    }
  | {
      readonly operation: typeof ROUTE_REMOVE_OPERATION;
      readonly selector: RouteSelector;
      readonly expectedRevision: number;
    };

export type RouteRejectionReason =
  | 'authentication-required'
  | 'challenge-mismatch'
  | 'missing-grant'
  | 'inactive-human'
  | 'unknown-human'
  | 'fallback-equals-primary'
  | 'single-human-fallback'
  | 'stale-revision'
  | 'invalid-delay'
  | 'invalid-revision'
  | 'invalid-recorded-at';

export type RouteChangeResult =
  | {
      readonly kind: 'replaced' | 'removed';
      readonly selectorKey: string;
      readonly revision: number;
    }
  | { readonly kind: 'unsupported-selector'; readonly selectorKind: UnsupportedSelectorKind }
  | { readonly kind: 'invalid-selector' }
  | { readonly kind: 'rejected'; readonly reason: RouteRejectionReason };

export interface ActiveRoute {
  readonly selector: CanonicalRouteSelector;
  readonly selectorKey: string;
  readonly revision: number;
  readonly primaryHumanId: HumanId;
  readonly fallback: RouteFallback;
  readonly broken: boolean;
}

export interface RouteRevisionRecord {
  readonly selectorKey: string;
  readonly revision: number;
  readonly mutation: 'replace' | 'remove';
  readonly primaryHumanId: HumanId | null;
  readonly fallback: RouteFallback;
  readonly actorHumanId: HumanId;
  readonly challengeId: RouteChallengeId;
}

export interface RouteChallengeEvidence {
  readonly challengeId: string;
  readonly humanId: HumanId;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
}

const isUnsupportedSelectorKind = (value: unknown): value is UnsupportedSelectorKind =>
  UNSUPPORTED_ROUTE_SELECTOR_KINDS.some((kind) => kind === value);

const isControlChangeCategory = (value: unknown): value is ControlChangeCategory =>
  CONTROL_CHANGE_CATEGORIES.some((category) => category === value);

export const interpretRouteSelector = (selector: {
  readonly kind?: unknown;
  readonly category?: unknown;
}): RouteSelectorInterpretation => {
  if (selector.kind === 'global') {
    return { kind: 'supported', selectorKey: 'global', canonical: { kind: 'global' } };
  }
  if (selector.kind === 'control_change_category') {
    const category = selector.category;
    if (!isControlChangeCategory(category)) {
      return { kind: 'invalid-selector' };
    }
    return {
      kind: 'supported',
      selectorKey: `control_change_category:${category}`,
      canonical: { kind: 'control_change_category', category },
    };
  }
  if (isUnsupportedSelectorKind(selector.kind)) {
    return {
      kind: 'unsupported-selector',
      selectorKind: selector.kind,
    };
  }
  return { kind: 'invalid-selector' };
};

const positiveRevision = (value: number | null): boolean =>
  value === null || (Number.isSafeInteger(value) && value > 0);

export const routeMutationShape = (
  mutation: RouteMutation,
):
  | { readonly kind: 'ready' }
  | { readonly kind: 'invalid-selector' }
  | { readonly kind: 'unsupported-selector'; readonly selectorKind: UnsupportedSelectorKind }
  | { readonly kind: 'rejected'; readonly reason: 'invalid-delay' | 'invalid-revision' } => {
  const selector = interpretRouteSelector(mutation.selector);
  if (selector.kind !== 'supported') return selector;
  if (mutation.operation === ROUTE_REMOVE_OPERATION) {
    return Number.isSafeInteger(mutation.expectedRevision) && mutation.expectedRevision > 0
      ? { kind: 'ready' }
      : { kind: 'rejected', reason: 'invalid-revision' };
  }
  if (!positiveRevision(mutation.expectedRevision)) {
    return { kind: 'rejected', reason: 'invalid-revision' };
  }
  if (
    mutation.fallback.kind === 'human' &&
    (!Number.isSafeInteger(mutation.fallback.delayMilliseconds) ||
      mutation.fallback.delayMilliseconds < 1)
  ) {
    return { kind: 'rejected', reason: 'invalid-delay' };
  }
  return { kind: 'ready' };
};

const mutationBody = (
  mutation: RouteMutation,
  canonical: CanonicalRouteSelector,
): {
  readonly operation: string;
  readonly selector: CanonicalRouteSelector;
  readonly expectedRevision: number | null;
  readonly primaryHumanId: string | null;
  readonly fallbackHumanId: string | null;
  readonly fallbackDelayMilliseconds: number | null;
} => ({
  operation: mutation.operation,
  selector: canonical,
  expectedRevision: mutation.expectedRevision,
  primaryHumanId: mutation.operation === ROUTE_REPLACE_OPERATION ? mutation.primaryHumanId : null,
  fallbackHumanId:
    mutation.operation === ROUTE_REPLACE_OPERATION && mutation.fallback.kind === 'human'
      ? mutation.fallback.humanId
      : null,
  fallbackDelayMilliseconds:
    mutation.operation === ROUTE_REPLACE_OPERATION && mutation.fallback.kind === 'human'
      ? mutation.fallback.delayMilliseconds
      : null,
});

export const routeMutationMaterial = (
  mutation: RouteMutation,
):
  | Readonly<Record<string, number>>
  | Extract<
      ReturnType<typeof routeMutationShape>,
      { readonly kind: 'invalid-selector' | 'unsupported-selector' | 'rejected' }
    > => {
  const shape = routeMutationShape(mutation);
  if (shape.kind !== 'ready') return shape;
  const selector = interpretRouteSelector(mutation.selector);
  if (selector.kind !== 'supported') return selector;
  const digest = createHash('sha256')
    .update(canonicalJsonStringify(mutationBody(mutation, selector.canonical)))
    .digest();
  const material: Record<string, number> = {};
  for (let index = 0; index < digestKeyCount; index += 1) {
    material[`digest${index}`] = digest.readUInt32BE(index * 4);
  }
  return material;
};
