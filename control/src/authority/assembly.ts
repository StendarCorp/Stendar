import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import { confirmGrantInTransaction } from '../identity/owner/assembly.js';
import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { parseJsonAnySpelling } from '../contracts/index.js';
import {
  countRegisteredHumans,
  readRegisteredHuman,
  type IdentityPersistenceAccess,
} from '../identity/assembly.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId } from '../identity/index.js';
import {
  reservedDecisionChallenge,
  type DecisionChallengeConsumed,
  type SessionTransitionReason,
  type SettlingDatabaseResource,
} from '../identity/sessions/assembly.js';
import type {
  StoredRow,
  StoredColumns,
  StoredRows,
  ProductDatabaseResource,
  TransactionContext,
} from '../resources/index.js';
import {
  APPROVAL_ROUTING_MANAGE,
  ROUTE_REMOVE_OPERATION,
  ROUTE_REPLACE_OPERATION,
  grantId,
  interpretRouteSelector,
  routeChallengeId,
  routeMutationMaterial,
  routeMutationShape,
  type ActiveRoute,
  type CanonicalRouteSelector,
  type GrantId,
  type RouteChallengeEvidence,
  type RouteChangeResult,
  type RouteFallback,
  type RouteMutation,
  type RouteRejectionReason,
  type RouteRevisionRecord,
  type RoutingGrant,
} from './index.js';

export const AUTHORITY_FACT_IDS = {
  grants: 'authority.grants',
  routes: 'authority.routes',
} as const;

export const AUTHORITY_PERSISTENCE_DEFINITIONS = [
  {
    factId: AUTHORITY_FACT_IDS.grants,
    tableName: 'stendar_authority_grants',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_grants (id TEXT PRIMARY KEY, human_id TEXT NOT NULL, permission TEXT NOT NULL CHECK (permission = 'approval_routing:manage'), scope TEXT NOT NULL CHECK (scope = 'global'), created_by_kind TEXT NOT NULL CHECK (created_by_kind = 'initial_enrollment'), revoked_at TEXT, version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0))",
  },
  {
    factId: AUTHORITY_FACT_IDS.routes,
    tableName: 'stendar_authority_route_revisions',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_route_revisions (selector_key TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), selector_json TEXT NOT NULL, mutation TEXT NOT NULL CHECK (mutation IN ('replace', 'remove')), primary_human_id TEXT, fallback_human_id TEXT, fallback_delay_ms INTEGER, actor_human_id TEXT NOT NULL, challenge_id TEXT NOT NULL, PRIMARY KEY (selector_key, revision), CHECK ((mutation = 'replace' AND primary_human_id IS NOT NULL AND ((fallback_human_id IS NULL AND fallback_delay_ms IS NULL) OR (fallback_human_id IS NOT NULL AND fallback_delay_ms IS NOT NULL AND fallback_delay_ms > 0))) OR (mutation = 'remove' AND primary_human_id IS NULL AND fallback_human_id IS NULL AND fallback_delay_ms IS NULL)))",
  },
  {
    factId: AUTHORITY_FACT_IDS.routes,
    tableName: 'stendar_authority_active_routes',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_authority_active_routes (selector_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, FOREIGN KEY (selector_key, revision) REFERENCES stendar_authority_route_revisions (selector_key, revision))',
  },
] as const;

export interface AuthorityPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

export class RouteWriteRejected extends Error {
  readonly rejection: Extract<RouteChangeResult, { readonly kind: 'rejected' }>;

  constructor(reason: RouteRejectionReason) {
    super(reason);
    this.name = 'RouteWriteRejected';
    this.rejection = { kind: 'rejected', reason };
  }
}

const identityAccess = (access: AuthorityPersistenceAccess): IdentityPersistenceAccess => access;

const recordedAtValue = (value: string): void => {
  if (value.length === 0 || value.length > 64 || !Number.isFinite(Date.parse(value))) {
    throw new RouteWriteRejected('invalid-recorded-at');
  }
};

const brandedHuman = (value: string): HumanId | undefined => {
  try {
    return humanId(value);
  } catch {
    return undefined;
  }
};

const humanState = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  value: string,
): 'active' | 'inactive' | 'missing' | 'malformed' => {
  const id = brandedHuman(value);
  if (id === undefined) return 'malformed';
  return readRegisteredHuman(context, identityAccess(access), id);
};

const sameMaterial = (
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): boolean => {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index] && Object.is(left[key], right[key]))
  );
};

const requireChallenge = (
  context: TransactionContext,
  evidence: RouteChallengeEvidence,
  mutation: RouteMutation,
): void => {
  const reserved = reservedDecisionChallenge(context);
  if (reserved === undefined) throw new RouteWriteRejected('authentication-required');
  const material = routeMutationMaterial(mutation);
  if (!('digest0' in material) || !sameMaterial(material, reserved.materialVersions)) {
    throw new RouteWriteRejected('challenge-mismatch');
  }
  if (
    reserved.challengeId !== evidence.challengeId ||
    reserved.humanId !== evidence.humanId ||
    reserved.operation !== evidence.operation ||
    reserved.operation !== mutation.operation ||
    !sameMaterial(evidence.materialVersions, material)
  ) {
    throw new RouteWriteRejected('challenge-mismatch');
  }
  routeChallengeId(evidence.challengeId);
};

const requireManager = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  managerId: HumanId,
): void => {
  if (!holdsApprovalRoutingGrant(context, access, managerId)) {
    throw new RouteWriteRejected('missing-grant');
  }
};

export type ApprovalsAdministrator =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly memberId: string }
  | { readonly kind: 'split'; readonly memberIds: readonly string[] };

export const readApprovalsAdministrator = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
): ApprovalsAdministrator => {
  const holders = access
    .queryRows(
      context,
      "SELECT human_id FROM stendar_authority_grants WHERE permission = ? AND scope = 'global' AND revoked_at IS NULL",
      [APPROVAL_ROUTING_MANAGE],
    )
    .map((row) => row.decode('authorization', ({ human_id }) => String(human_id)))
    .filter(
      (holder) =>
        readRegisteredHuman(context, identityAccess(access), humanId(holder)) === 'active',
    );
  const primaries = access
    .queryRows(
      context,
      'SELECT revisions.primary_human_id FROM stendar_authority_active_routes AS active JOIN stendar_authority_route_revisions AS revisions ON revisions.selector_key = active.selector_key AND revisions.revision = active.revision WHERE revisions.primary_human_id IS NOT NULL',
    )
    .map((row) => row.decode('route', ({ primary_human_id }) => String(primary_human_id)));
  const holder = holders.length === 1 ? holders[0] : undefined;
  if (holders.length === 0) return { kind: 'none' };
  if (holder !== undefined && primaries.every((primary) => primary === holder)) {
    return { kind: 'one', memberId: holder };
  }
  return { kind: 'split', memberIds: [...new Set([...holders, ...primaries])].sort() };
};

export const holdsApprovalRoutingGrant = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  managerId: HumanId,
): boolean => {
  if (readRegisteredHuman(context, identityAccess(access), managerId) !== 'active') return false;
  return (
    access.queryRows(
      context,
      "SELECT id FROM stendar_authority_grants WHERE human_id = ? AND permission = ? AND scope = 'global' AND revoked_at IS NULL",
      [managerId, APPROVAL_ROUTING_MANAGE],
    ).length === 1
  );
};

const activeRevisionOfRow = (row: StoredRow) =>
  row.decode('route', ({ revision }): number => {
    if (!Number.isSafeInteger(revision) || Number(revision) < 1) {
      throw new TypeError('invalid active route revision');
    }
    return Number(revision);
  });

const newestRevisionOfRow = (row: StoredRow) =>
  row.decode('count', ({ revision }): number => {
    const newest = Number(revision);
    if (!Number.isSafeInteger(newest) || newest < 0) {
      throw new TypeError('invalid route revision history');
    }
    return newest;
  });

const activeRevision = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  selectorKey: string,
): number | null => {
  const row = access.queryRows(
    context,
    'SELECT revision FROM stendar_authority_active_routes WHERE selector_key = ?',
    [selectorKey],
  ).first;
  return row === undefined ? null : activeRevisionOfRow(row);
};

const nextRevision = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  selectorKey: string,
): number => {
  const current = newestRevisionOfRow(
    access.queryRows(
      context,
      'SELECT COALESCE(MAX(revision), 0) AS revision FROM stendar_authority_route_revisions WHERE selector_key = ?',
      [selectorKey],
    ).only,
  );
  return current + 1;
};

const compareActiveRevision = (actual: number | null, expected: number | null): void => {
  if (actual !== expected) throw new RouteWriteRejected('stale-revision');
};

const requireDestination = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  primaryHumanId: string,
  fallback: RouteFallback,
): { readonly primary: HumanId; readonly fallback: RouteFallback } => {
  const primaryState = humanState(context, access, primaryHumanId);
  if (primaryState === 'malformed' || primaryState === 'missing') {
    throw new RouteWriteRejected('unknown-human');
  }
  if (primaryState === 'inactive') throw new RouteWriteRejected('inactive-human');
  const primary = humanId(primaryHumanId);
  if (fallback.kind === 'none') return { primary, fallback };
  if (fallback.humanId === primary) throw new RouteWriteRejected('fallback-equals-primary');
  if (countRegisteredHumans(context, identityAccess(access)) < 2) {
    throw new RouteWriteRejected('single-human-fallback');
  }
  const fallbackState = humanState(context, access, fallback.humanId);
  if (fallbackState === 'malformed' || fallbackState === 'missing') {
    throw new RouteWriteRejected('unknown-human');
  }
  if (fallbackState === 'inactive') throw new RouteWriteRejected('inactive-human');
  return {
    primary,
    fallback: {
      kind: 'human',
      humanId: humanId(fallback.humanId),
      delayMilliseconds: fallback.delayMilliseconds,
    },
  };
};

const insertRevision = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  revision: {
    readonly selectorKey: string;
    readonly revision: number;
    readonly canonical: CanonicalRouteSelector;
    readonly mutation: 'replace' | 'remove';
    readonly primaryHumanId: HumanId | null;
    readonly fallbackHumanId: HumanId | null;
    readonly fallbackDelay: number | null;
    readonly actorHumanId: HumanId;
    readonly challengeId: string;
  },
): void => {
  access.execute(
    context,
    'INSERT INTO stendar_authority_route_revisions (selector_key, revision, selector_json, mutation, primary_human_id, fallback_human_id, fallback_delay_ms, actor_human_id, challenge_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      revision.selectorKey,
      revision.revision,
      JSON.stringify(revision.canonical),
      revision.mutation,
      revision.primaryHumanId,
      revision.fallbackHumanId,
      revision.fallbackDelay,
      revision.actorHumanId,
      revision.challengeId,
    ],
  );
};

const countOfRow = (row: StoredRow) => row.decode('count', ({ count }) => Number(count));

const changedRows = (context: TransactionContext, access: AuthorityPersistenceAccess): number =>
  countOfRow(access.queryRows(context, 'SELECT changes() AS count').only);

export const commitEnrollmentGlobalRoute = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly choice: 'global' | 'decline';
    readonly humanId: HumanId;
    readonly attemptId: string;
  },
): void => {
  if (input.choice === 'decline') return;
  if (input.choice !== 'global') throw new TypeError('invalid enrollment route choice');
  if (readRegisteredHuman(context, identityAccess(input.access), input.humanId) !== 'active') {
    throw new TypeError('enrollment route requires one active human');
  }
  const selector = interpretRouteSelector({ kind: 'global' });
  if (selector.kind !== 'supported') throw new TypeError('global route selector is unsupported');
  if (
    input.access.queryRows(
      context,
      'SELECT selector_key FROM stendar_authority_active_routes WHERE selector_key = ?',
      [selector.selectorKey],
    ).length !== 0
  ) {
    throw new TypeError('enrollment global route already exists');
  }
  const challengeId = routeChallengeId(
    `hch_${createHash('sha256').update(input.attemptId, 'utf8').digest('hex').slice(0, 32)}`,
  );
  insertRevision(context, input.access, {
    selectorKey: selector.selectorKey,
    revision: 1,
    canonical: selector.canonical,
    mutation: 'replace',
    primaryHumanId: input.humanId,
    fallbackHumanId: null,
    fallbackDelay: null,
    actorHumanId: input.humanId,
    challengeId,
  });
  input.access.execute(
    context,
    'INSERT INTO stendar_authority_active_routes (selector_key, revision) VALUES (?, 1)',
    [selector.selectorKey],
  );
};

export const commitInitialRoutingGrant = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly grantId: GrantId;
    readonly humanId: HumanId;
  },
): void => {
  grantId(input.grantId);
  if (readRegisteredHuman(context, identityAccess(input.access), input.humanId) !== 'active') {
    throw new TypeError('initial routing grant requires one active human');
  }
  if (
    input.access.queryRows(context, 'SELECT id FROM stendar_authority_grants LIMIT 1').length !== 0
  ) {
    throw new TypeError('initial routing grant already exists');
  }
  input.access.execute(
    context,
    "INSERT INTO stendar_authority_grants (id, human_id, permission, scope, created_by_kind, revoked_at) VALUES (?, ?, 'approval_routing:manage', 'global', 'initial_enrollment', NULL)",
    [input.grantId, input.humanId],
  );
};

export class GrantChangeRejected extends Error {
  constructor() {
    super('grant change rejected');
    this.name = 'GrantChangeRejected';
  }
}

export const applyAcceptedGrantChange = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly targetHumanId: HumanId;
    readonly change: 'grant' | 'revoke';
    readonly expectedGrantVersion: number;
    readonly recordedAt: string;
  },
): void => {
  if (input.change === 'revoke') {
    input.access.execute(
      context,
      "UPDATE stendar_authority_grants SET revoked_at = ?, version = version + 1 WHERE human_id = ? AND permission = 'approval_routing:manage' AND scope = 'global' AND revoked_at IS NULL AND version = ?",
      [input.recordedAt, input.targetHumanId, input.expectedGrantVersion],
    );
  } else {
    input.access.execute(
      context,
      "UPDATE stendar_authority_grants SET revoked_at = NULL, version = version + 1 WHERE human_id = ? AND permission = 'approval_routing:manage' AND scope = 'global' AND revoked_at IS NOT NULL AND version = ?",
      [input.targetHumanId, input.expectedGrantVersion],
    );
  }
  if (changedRows(context, input.access) !== 1) throw new GrantChangeRejected();
};

const writeRoute = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly mutation: RouteMutation;
    readonly challenge: RouteChallengeEvidence;
  },
): Extract<RouteChangeResult, { readonly kind: 'replaced' | 'removed' }> => {
  const selector = interpretRouteSelector(input.mutation.selector);
  if (selector.kind !== 'supported')
    throw new TypeError('unsupported route selector reached storage');
  requireChallenge(context, input.challenge, input.mutation);
  const manager = humanId(input.challenge.humanId);
  requireManager(context, input.access, manager);
  const current = activeRevision(context, input.access, selector.selectorKey);
  compareActiveRevision(current, input.mutation.expectedRevision);
  const revision = nextRevision(context, input.access, selector.selectorKey);
  if (input.mutation.operation === ROUTE_REMOVE_OPERATION) {
    insertRevision(context, input.access, {
      selectorKey: selector.selectorKey,
      revision,
      canonical: selector.canonical,
      mutation: 'remove',
      primaryHumanId: null,
      fallbackHumanId: null,
      fallbackDelay: null,
      actorHumanId: manager,
      challengeId: input.challenge.challengeId,
    });
    input.access.execute(
      context,
      'DELETE FROM stendar_authority_active_routes WHERE selector_key = ? AND revision = ?',
      [selector.selectorKey, current],
    );
    if (changedRows(context, input.access) !== 1) {
      throw new RouteWriteRejected('stale-revision');
    }
    return { kind: 'removed', selectorKey: selector.selectorKey, revision };
  }
  const destination = requireDestination(
    context,
    input.access,
    input.mutation.primaryHumanId,
    input.mutation.fallback,
  );
  insertRevision(context, input.access, {
    selectorKey: selector.selectorKey,
    revision,
    canonical: selector.canonical,
    mutation: 'replace',
    primaryHumanId: destination.primary,
    fallbackHumanId: destination.fallback.kind === 'human' ? destination.fallback.humanId : null,
    fallbackDelay:
      destination.fallback.kind === 'human' ? destination.fallback.delayMilliseconds : null,
    actorHumanId: manager,
    challengeId: input.challenge.challengeId,
  });
  if (current === null) {
    input.access.execute(
      context,
      'INSERT INTO stendar_authority_active_routes (selector_key, revision) VALUES (?, ?)',
      [selector.selectorKey, revision],
    );
  } else {
    input.access.execute(
      context,
      'UPDATE stendar_authority_active_routes SET revision = ? WHERE selector_key = ? AND revision = ?',
      [revision, selector.selectorKey, current],
    );
    if (changedRows(context, input.access) !== 1) {
      throw new RouteWriteRejected('stale-revision');
    }
  }
  return { kind: 'replaced', selectorKey: selector.selectorKey, revision };
};

export const replaceRoute = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly mutation: Extract<
      RouteMutation,
      { readonly operation: typeof ROUTE_REPLACE_OPERATION }
    >;
    readonly challenge: RouteChallengeEvidence;
  },
): void => {
  writeRoute(context, input);
};

export const removeRoute = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly mutation: Extract<
      RouteMutation,
      { readonly operation: typeof ROUTE_REMOVE_OPERATION }
    >;
    readonly challenge: RouteChallengeEvidence;
  },
): void => {
  writeRoute(context, input);
};

const isoTimestamp = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError('invalid grant revocation timestamp');
  }
  return value;
};

const parseGrant = (row: StoredRow) =>
  row.decode('authorization', (row): RoutingGrant => {
    if (
      row.permission !== APPROVAL_ROUTING_MANAGE ||
      row.scope !== 'global' ||
      row.created_by_kind !== 'initial_enrollment' ||
      typeof row.id !== 'string' ||
      typeof row.human_id !== 'string'
    ) {
      throw new TypeError('invalid routing grant row');
    }
    return {
      id: grantId(row.id),
      humanId: humanId(row.human_id),
      permission: APPROVAL_ROUTING_MANAGE,
      scope: 'global',
      createdBy: { kind: 'initial_enrollment' },
      revokedAt: isoTimestamp(row.revoked_at),
    };
  });

const parseFallback = (row: StoredColumns): RouteFallback => {
  if (row.fallback_human_id === null && row.fallback_delay_ms === null) return { kind: 'none' };
  if (
    typeof row.fallback_human_id !== 'string' ||
    !Number.isSafeInteger(row.fallback_delay_ms) ||
    Number(row.fallback_delay_ms) < 1
  ) {
    throw new TypeError('invalid route fallback');
  }
  return {
    kind: 'human',
    humanId: humanId(row.fallback_human_id),
    delayMilliseconds: Number(row.fallback_delay_ms),
  };
};

const parseCanonical = (value: unknown): CanonicalRouteSelector => {
  if (typeof value !== 'string') throw new TypeError('invalid route selector');
  const parsed: unknown = parseJsonAnySpelling(value);
  if (typeof parsed !== 'object' || parsed === null) throw new TypeError('invalid route selector');
  const selector = interpretRouteSelector(parsed as { kind?: unknown; category?: unknown });
  if (selector.kind !== 'supported') throw new TypeError('invalid route selector');
  return selector.canonical;
};

const brokenRoute = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  primaryHumanId: HumanId,
  fallback: RouteFallback,
): boolean =>
  readRegisteredHuman(context, identityAccess(access), primaryHumanId) !== 'active' ||
  (fallback.kind === 'human' &&
    readRegisteredHuman(context, identityAccess(access), fallback.humanId) !== 'active');

interface SelectedRoute {
  readonly selectorKey: string;
  readonly revision: number;
  readonly canonical: CanonicalRouteSelector;
  readonly primaryHumanId: HumanId;
  readonly fallback: RouteFallback;
}

const selectedRouteOfRow = (row: StoredRow) =>
  row.decode('route', (row): SelectedRoute => {
    if (
      typeof row.primary_human_id !== 'string' ||
      typeof row.selector_key !== 'string' ||
      !Number.isSafeInteger(row.revision)
    ) {
      throw new TypeError('invalid active route');
    }
    const canonical = parseCanonical(row.selector_json);
    const interpreted = interpretRouteSelector(canonical);
    if (interpreted.kind !== 'supported' || interpreted.selectorKey !== row.selector_key) {
      throw new TypeError('invalid active route');
    }
    return {
      selectorKey: row.selector_key,
      revision: Number(row.revision),
      canonical,
      primaryHumanId: humanId(row.primary_human_id),
      fallback: parseFallback(row),
    };
  });

export const readActiveRouteForSelector = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  selectorKey: string,
): SelectedRoute | null => {
  const row = access.queryRows(
    context,
    'SELECT revisions.selector_key, revisions.revision, revisions.selector_json, revisions.primary_human_id, revisions.fallback_human_id, revisions.fallback_delay_ms FROM stendar_authority_active_routes AS active JOIN stendar_authority_route_revisions AS revisions ON revisions.selector_key = active.selector_key AND revisions.revision = active.revision WHERE active.selector_key = ?',
    [selectorKey],
  ).first;
  return row === undefined ? null : selectedRouteOfRow(row);
};

export const createAuthorityOwner = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: AuthorityPersistenceAccess;
}) => ({
  writeInitialGrant: (grant: {
    readonly grantId: GrantId;
    readonly humanId: HumanId;
  }): Effect.Effect<void, Error> =>
    input.resource.write((context) =>
      Effect.sync(() => {
        commitInitialRoutingGrant(context, { access: input.access, ...grant });
      }),
    ),
  readGrants: (id: HumanId): Effect.Effect<readonly RoutingGrant[], Error> =>
    input.resource.read((context) =>
      Effect.sync(() =>
        input.access
          .queryRows(
            context,
            'SELECT id, human_id, permission, scope, created_by_kind, revoked_at FROM stendar_authority_grants WHERE human_id = ? ORDER BY id',
            [id],
          )
          .map((row) => parseGrant(row)),
      ),
    ),
  listRoutes: (): Effect.Effect<readonly ActiveRoute[], Error> =>
    input.resource.read((context) =>
      Effect.sync(() =>
        input.access
          .queryRows(
            context,
            'SELECT revisions.selector_key, revisions.revision, revisions.selector_json, revisions.primary_human_id, revisions.fallback_human_id, revisions.fallback_delay_ms FROM stendar_authority_active_routes AS active JOIN stendar_authority_route_revisions AS revisions ON revisions.selector_key = active.selector_key AND revisions.revision = active.revision ORDER BY revisions.selector_key',
          )
          .map((row) =>
            row.decode('route', (row) => {
              if (
                typeof row.primary_human_id !== 'string' ||
                typeof row.selector_key !== 'string' ||
                !Number.isSafeInteger(row.revision)
              ) {
                throw new TypeError('invalid active route');
              }
              const primaryHumanId = humanId(row.primary_human_id);
              const fallback = parseFallback(row);
              const canonical = parseCanonical(row.selector_json);
              const interpreted = interpretRouteSelector(canonical);
              if (
                interpreted.kind !== 'supported' ||
                interpreted.selectorKey !== row.selector_key
              ) {
                throw new TypeError('invalid active route');
              }
              return {
                selector: canonical,
                selectorKey: row.selector_key,
                revision: Number(row.revision),
                primaryHumanId,
                fallback,
                broken: brokenRoute(context, input.access, primaryHumanId, fallback),
              };
            }),
          ),
      ),
    ),
  readRouteHistory: (
    selector: RouteMutation['selector'],
  ): Effect.Effect<
    | { readonly kind: 'history'; readonly revisions: readonly RouteRevisionRecord[] }
    | Extract<RouteChangeResult, { readonly kind: 'unsupported-selector' | 'invalid-selector' }>,
    Error
  > => {
    const interpreted = interpretRouteSelector(selector);
    if (interpreted.kind !== 'supported') return Effect.succeed(interpreted);
    return input.resource.read((context) =>
      Effect.sync(() => ({
        kind: 'history' as const,
        revisions: input.access
          .queryRows(
            context,
            'SELECT selector_key, revision, mutation, primary_human_id, fallback_human_id, fallback_delay_ms, actor_human_id, challenge_id FROM stendar_authority_route_revisions WHERE selector_key = ? ORDER BY revision',
            [interpreted.selectorKey],
          )
          .map((row) =>
            row.decode('route', (row) => {
              if (
                (row.mutation !== 'replace' && row.mutation !== 'remove') ||
                typeof row.selector_key !== 'string' ||
                typeof row.actor_human_id !== 'string' ||
                typeof row.challenge_id !== 'string' ||
                (row.primary_human_id !== null && typeof row.primary_human_id !== 'string') ||
                !Number.isSafeInteger(row.revision)
              ) {
                throw new TypeError('invalid route revision');
              }
              return {
                selectorKey: row.selector_key,
                revision: Number(row.revision),
                mutation: row.mutation,
                primaryHumanId:
                  row.primary_human_id === null ? null : humanId(row.primary_human_id),
                fallback: parseFallback(row),
                actorHumanId: humanId(row.actor_human_id),
                challengeId: routeChallengeId(row.challenge_id),
              };
            }),
          ),
      })),
    );
  },
});

export const appendAuthorityAuditWithWorkspaceCopy = <
  AuthorityRecord extends {
    readonly id: string;
    readonly scope: string;
    readonly actorId: string | null;
    readonly evidence: object;
  },
>(
  context: TransactionContext,
  input: {
    readonly appendAudit: (context: TransactionContext, record: AuthorityRecord) => void;
    readonly record: AuthorityRecord;
    readonly workspaceId: string;
  },
): void => {
  input.appendAudit(context, input.record);
  input.appendAudit(context, {
    ...input.record,
    id: `${input.record.id}-workspace`,
    scope: input.workspaceId,
    evidence: { ...input.record.evidence, authorityRecordId: input.record.id },
  });
};

export const routeAuditRecord = (input: {
  readonly result: Extract<RouteChangeResult, { readonly kind: 'replaced' | 'removed' }>;
  readonly actorHumanId: HumanId;
  readonly challengeId: string;
  readonly recordedAt: string;
}): {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly selectorKey: string;
    readonly revision: number;
    readonly actorHumanId: HumanId;
    readonly challengeId: string;
  };
} => ({
  id: `authority-route-${input.result.revision}-${input.result.selectorKey}`,
  recordedAt: input.recordedAt,
  scope: 'authority',
  eventType: input.result.kind === 'replaced' ? ROUTE_REPLACE_OPERATION : ROUTE_REMOVE_OPERATION,
  actorId: input.actorHumanId,
  evidence: {
    selectorKey: input.result.selectorKey,
    revision: input.result.revision,
    actorHumanId: input.actorHumanId,
    challengeId: input.challengeId,
  },
});

export type RouteChallengeRefusal = {
  readonly kind: 'challenge-refused';
  readonly reason: SessionTransitionReason;
};

export const runRouteChange = (input: {
  readonly routeTransaction: SettlingDatabaseResource;
  readonly access: AuthorityPersistenceAccess;
  readonly mutation: RouteMutation;
  readonly challenge: RouteChallengeEvidence;
  readonly consumeChallenge: (
    context: TransactionContext,
    evidence: RouteChallengeEvidence,
  ) => DecisionChallengeConsumed;
  readonly appendAudit: (
    context: TransactionContext,
    record: ReturnType<typeof routeAuditRecord>,
  ) => void;
  readonly recordedAt: string;
  readonly grant: OperationGrantEvidence;
}): Effect.Effect<RouteChangeResult | RouteChallengeRefusal, Error> => {
  const shape = routeMutationShape(input.mutation);
  if (shape.kind !== 'ready') return Effect.succeed(shape);
  return input.routeTransaction.write(
    (context, refuse: (value: RouteChangeResult | RouteChallengeRefusal) => never) =>
      Effect.sync((): RouteChangeResult | RouteChallengeRefusal => {
        confirmGrantInTransaction(context, { access: input.access, grant: input.grant });
        try {
          recordedAtValue(input.recordedAt);
          const consumed = input.consumeChallenge(context, input.challenge);
          if (consumed.kind === 'rejected') {
            return { kind: 'challenge-refused', reason: consumed.reason };
          }
          const result = writeRoute(context, {
            access: input.access,
            mutation: input.mutation,
            challenge: input.challenge,
          });
          const record = routeAuditRecord({
            result,
            actorHumanId: humanId(input.challenge.humanId),
            challengeId: input.challenge.challengeId,
            recordedAt: input.recordedAt,
          });
          appendAuthorityAuditWithWorkspaceCopy(context, {
            appendAudit: input.appendAudit,
            record,
            workspaceId: DEFAULT_WORKSPACE_ID,
          });
          return result;
        } catch (error) {
          if (error instanceof RouteWriteRejected) return refuse(error.rejection);
          throw error;
        }
      }),
  );
};
