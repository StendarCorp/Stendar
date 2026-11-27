import { createHmac, timingSafeEqual } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import { canonicalJsonStringify, parseJsonAnySpelling } from '../contracts/index.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '../contracts/operation-contract.js';
import type { AuditService } from './index.js';

const isClaimsRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cursorWindowMs = 600_000;
const cursorClaimKeys = [
  'afterOrdinal',
  'credentialId',
  'expiresAt',
  'principalId',
  'profile',
  'workspaceId',
];

const identifier = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const disclosedRecordSchema = z
  .object({
    id: identifier,
    ordinal: z.number().int().positive(),
    eventType: identifier,
    recordedAt: z.string().min(1).max(64),
    scope: identifier,
    actorId: identifier.nullable(),
    subjectCredentialIds: z.array(identifier).max(32),
  })
  .strict();

const readOutputSchema = z
  .object({
    accepted: z.boolean(),
    records: z.array(disclosedRecordSchema).max(50),
    nextCursor: z.string().min(1).max(2048).nullable(),
  })
  .strict();

const rejectedRead = () => ({
  accepted: false as const,
  records: [] as {
    id: string;
    ordinal: number;
    eventType: string;
    recordedAt: string;
    scope: string;
    actorId: string | null;
    subjectCredentialIds: string[];
  }[],
  nextCursor: null,
});

const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];

export const AUDIT_READ_SCOPE = 'audit:read';
export const AUDIT_VERIFY_SCOPE = 'audit:verify';

const readAccess = (
  audience: 'human' | 'any',
  principalClass: 'verified' | 'human-session',
  disclosureProfile: string,
  requiredScopes: readonly string[] = [],
) => ({
  audience,
  principalClass,
  requiredScopes: [...requiredScopes],
  presence: 'none' as const,
  disclosureProfile,
  sizeBounds: { inputBytes: 4096, outputBytes: 65536 },
});

const immediateLifecycle = (pagination: 'opaque-cursor' | 'not-applicable') => ({
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination:
    pagination === 'opaque-cursor'
      ? {
          kind: 'opaque-cursor' as const,
          scopedToPrincipal: true as const,
          expiring: true as const,
        }
      : { kind: 'not-applicable' as const },
  freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: invocationRejectionCodes,
});

interface CursorClaims {
  readonly afterOrdinal: number;
  readonly credentialId: string | null;
  readonly expiresAt: number;
  readonly principalId: string;
  readonly profile: 'human-workspace' | 'non-human-self';
  readonly workspaceId: string;
}

const principalBinding = (
  principal: VerifiedPrincipalContext,
): Omit<CursorClaims, 'afterOrdinal' | 'expiresAt'> =>
  principal.kind === 'human-session'
    ? {
        credentialId: null,
        principalId: principal.humanId,
        profile: 'human-workspace',
        workspaceId: principal.workspaceId,
      }
    : {
        credentialId: principal.credentialId,
        principalId: principal.principalId,
        profile: 'non-human-self',
        workspaceId: principal.workspaceId,
      };

const encodeCursor = (claims: CursorClaims, key: Uint8Array): string => {
  const payload = Buffer.from(canonicalJsonStringify(claims), 'utf8').toString('hex');
  const mac = createHmac('sha256', key).update(payload).digest('hex');
  return `${payload}.${mac}`;
};

const decodeCursor = (
  token: string,
  key: Uint8Array,
  binding: Omit<CursorClaims, 'afterOrdinal' | 'expiresAt'>,
  now: number,
): number | undefined => {
  const separator = token.indexOf('.');
  if (separator <= 0 || separator !== token.lastIndexOf('.')) return undefined;
  const payload = token.slice(0, separator);
  const expected = Buffer.from(createHmac('sha256', key).update(payload).digest('hex'), 'utf8');
  const provided = Buffer.from(token.slice(separator + 1), 'utf8');
  if (provided.byteLength !== expected.byteLength || !timingSafeEqual(provided, expected)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(Buffer.from(payload, 'hex').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isClaimsRecord(parsed)) return undefined;
  const claims = parsed;
  if (Object.keys(claims).sort().join() !== cursorClaimKeys.join()) return undefined;
  const expiresAt = claims.expiresAt;
  const afterOrdinal = claims.afterOrdinal;
  if (
    typeof afterOrdinal !== 'number' ||
    !Number.isSafeInteger(afterOrdinal) ||
    afterOrdinal < 0 ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + cursorWindowMs ||
    claims.credentialId !== binding.credentialId ||
    claims.principalId !== binding.principalId ||
    claims.profile !== binding.profile ||
    claims.workspaceId !== binding.workspaceId
  ) {
    return undefined;
  }
  return Number(afterOrdinal);
};

export interface AuditReadOperationDependencies {
  readonly service: AuditService;
  readonly cursorKey: Uint8Array;
  readonly now: () => number;
}

export const makeAuditReadOperation = (dependencies: AuditReadOperationDependencies) => {
  if (dependencies.cursorKey.byteLength < 32) {
    throw new TypeError('audit read cursor key must contain at least 32 bytes');
  }
  return defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('audit.read'),
      owner: 'control.audit',
      contractVersion: 1,
      description: 'Read disclosed audit records for the verified principal',
      input: z
        .object({
          cursor: z.string().min(1).max(2048).optional(),
          limit: z.number().int().min(1).max(50),
        })
        .strict(),
      output: readOutputSchema,
      sharedEnvelopeRevisions: ['operation-reference.v1', 'pagination.v1'],
      compatibility: { kind: 'exact' },
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'read' },
      authorityEffect: { kind: 'neither' },
      access: readAccess('any', 'verified', 'audit.read.scoped', [AUDIT_READ_SCOPE]),
      lifecycle: immediateLifecycle('opaque-cursor'),
      capabilityFamily: 'audit',
    },
    handler: async (input, context) => {
      const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(context);
      if (!parsedPrincipal.success) return rejectedRead();
      const principal: VerifiedPrincipalContext = parsedPrincipal.data;
      const now = dependencies.now();
      if (!Number.isFinite(now)) return rejectedRead();
      const binding = principalBinding(principal);
      const afterOrdinal =
        input.cursor === undefined
          ? 0
          : decodeCursor(input.cursor, dependencies.cursorKey, binding, now);
      if (afterOrdinal === undefined) return rejectedRead();
      try {
        const page = await Effect.runPromise(
          dependencies.service.readDisclosed({
            afterOrdinal,
            limit: input.limit,
            principal:
              principal.kind === 'human-session'
                ? { kind: 'human', workspaceId: principal.workspaceId }
                : {
                    kind: 'non-human',
                    principalId: principal.principalId,
                    credentialIds: [principal.credentialId],
                  },
            profile: binding.profile,
          }),
        );
        const lastOrdinal = page.nextAfterOrdinal;
        return {
          accepted: true,
          records: page.records.map((record) => ({
            actorId: record.actorId ?? null,
            eventType: record.eventType,
            id: record.id,
            ordinal: record.ordinal,
            recordedAt: record.recordedAt,
            scope: record.scope,
            subjectCredentialIds: [...(record.subjectCredentialIds ?? [])],
          })),
          nextCursor:
            lastOrdinal === null
              ? null
              : encodeCursor(
                  {
                    ...binding,
                    afterOrdinal: lastOrdinal,
                    expiresAt: now + cursorWindowMs,
                  },
                  dependencies.cursorKey,
                ),
        };
      } catch {
        return rejectedRead();
      }
    },
  });
};

const verificationBreakSchema = z
  .object({
    kind: z.enum(['modified-record', 'removed-record', 'broken-link']),
    expectedOrdinal: z.number().int().positive(),
    recordOrdinal: z.number().int().positive(),
    recordId: identifier.optional(),
  })
  .strict();

export const makeAuditVerifyOperation = (dependencies: { readonly service: AuditService }) =>
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('audit.verify'),
      owner: 'control.audit',
      contractVersion: 1,
      description: 'Verify the audit chain and return safe references only',
      input: z.object({}).strict(),
      output: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('verified'),
            ok: z.literal(true),
            checkedRecords: z.number().int().nonnegative(),
          })
          .strict(),
        z
          .object({
            kind: z.literal('broken'),
            ok: z.literal(false),
            checkedRecords: z.number().int().nonnegative(),
            firstBreak: verificationBreakSchema,
          })
          .strict(),
        z.object({ kind: z.literal('verification-unavailable') }).strict(),
      ]),
      sharedEnvelopeRevisions: ['operation-reference.v1'],
      compatibility: { kind: 'exact' },
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'read' },
      authorityEffect: { kind: 'neither' },
      access: readAccess('any', 'verified', 'audit.verify.result', [AUDIT_VERIFY_SCOPE]),
      lifecycle: immediateLifecycle('not-applicable'),
      capabilityFamily: 'audit',
    },
    handler: async () => {
      try {
        const result = await Effect.runPromise(dependencies.service.verify());
        if (result.ok) {
          return {
            kind: 'verified' as const,
            ok: true as const,
            checkedRecords: result.checkedRecords,
          };
        }
        return {
          kind: 'broken' as const,
          ok: false as const,
          checkedRecords: result.checkedRecords,
          firstBreak: {
            expectedOrdinal: result.firstBreak.expectedOrdinal,
            kind: result.firstBreak.kind,
            recordOrdinal: result.firstBreak.record.ordinal,
            ...(result.firstBreak.record.id === undefined
              ? {}
              : { recordId: result.firstBreak.record.id }),
          },
        };
      } catch {
        return { kind: 'verification-unavailable' as const };
      }
    },
  });

export interface AuditExportOperationDependencies {
  readonly service: AuditService;
  readonly now: () => number;
  readonly stateLineage: string;
}

export const makeAuditExportOperation = (dependencies: AuditExportOperationDependencies) => {
  if (dependencies.stateLineage.length === 0) {
    throw new TypeError('audit export requires a state lineage');
  }
  return defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('audit.export'),
      owner: 'control.audit',
      contractVersion: 1,
      description: 'Write a signed audit export and return file references',
      input: z.object({}).strict(),
      output: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('exported'),
            exportFileReference: identifier,
            digest,
            byteCount: z.number().int().nonnegative(),
            manifestReference: identifier,
            publicKeyReference: identifier,
          })
          .strict(),
        z.object({ kind: z.literal('export-failed') }).strict(),
      ]),
      sharedEnvelopeRevisions: ['operation-reference.v1'],
      compatibility: { kind: 'exact' },
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'mutation' },
      authorityEffect: { kind: 'neither' },
      access: readAccess('human', 'human-session', 'audit.export.reference'),
      lifecycle: {
        ...immediateLifecycle('not-applicable'),
        freshness: { kind: 'not-applicable' },
      },
      capabilityFamily: 'audit',
    },
    handler: async (_input, context) => {
      const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(context);
      if (!parsedPrincipal.success || parsedPrincipal.data.kind !== 'human-session') {
        return { kind: 'export-failed' as const };
      }
      const principal = parsedPrincipal.data;
      const now = dependencies.now();
      if (!Number.isFinite(now)) return { kind: 'export-failed' as const };
      try {
        const exported = await Effect.runPromise(
          dependencies.service.exportSignedEvidence({
            caller: { kind: 'human' },
            createdAt: new Date(now).toISOString(),
            runtimeInstance: principal.runtimeInstanceId,
            scope: principal.workspaceId,
            stateLineage: dependencies.stateLineage,
          }),
        );
        return {
          kind: 'exported' as const,
          exportFileReference: exported.exportFileName,
          digest: exported.manifest.exportFile.sha256,
          byteCount: exported.manifest.exportFile.byteCount,
          manifestReference: exported.manifestFileName,
          publicKeyReference: exported.publicKeyFileName,
        };
      } catch {
        return { kind: 'export-failed' as const };
      }
    },
  });
};
