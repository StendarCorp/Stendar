import { Effect } from 'effect';
import { z } from 'zod';
import { signedCursors } from '../contracts/signed-cursor.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  outcomesByAcceptedFlag,
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  type OperationContract,
  type ResultOutcomes,
} from '../contracts/operation-contract.js';
import {
  AUDIT_EXPORT_OPERATION,
  AUDIT_READ_OPERATION,
  AUDIT_VERIFICATION_BREAK_KINDS,
  AUDIT_VERIFY_OPERATION,
  AuditChainRecoverySchema,
  type AuditRecordReference,
  type AuditService,
} from './index.js';

const cursorWindowMs = 600_000;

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
    withheldRecords: z.number().int().nonnegative().optional(),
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

const CursorClaimsSchema = z
  .object({
    afterOrdinal: z.number().int().min(0),
    credentialId: z.string().nullable(),
    expiresAt: z.number().int(),
    principalId: z.string(),
    profile: z.enum(['human-workspace', 'non-human-self', 'owner-association']),
    workspaceId: z.string(),
  })
  .strict();

type CursorClaims = z.infer<typeof CursorClaimsSchema>;

const sameBinding = (
  claims: CursorClaims,
  binding: Omit<CursorClaims, 'afterOrdinal' | 'expiresAt'>,
): boolean =>
  claims.credentialId === binding.credentialId &&
  claims.principalId === binding.principalId &&
  claims.profile === binding.profile &&
  claims.workspaceId === binding.workspaceId;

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
    : principal.representing !== undefined
      ? {
          credentialId: principal.credentialId,
          principalId: principal.representing.associationId,
          profile: 'owner-association',
          workspaceId: principal.workspaceId,
        }
      : {
          credentialId: principal.credentialId,
          principalId: principal.principalId,
          profile: 'non-human-self',
          workspaceId: principal.workspaceId,
        };

export const auditReadContract = {
  operationId: OperationIdSchema.parse(AUDIT_READ_OPERATION),
  owner: 'control.audit',
  contractVersion: 2,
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
  resultOutcomes: outcomesByAcceptedFlag('rejected') satisfies ResultOutcomes<
    z.output<typeof readOutputSchema>
  >,
  stateEffect: { kind: 'read' },
  authorityEffect: { kind: 'neither' },
  access: {
    ...readAccess('any', 'verified', 'audit.read.scoped', [AUDIT_READ_SCOPE]),
    ownerView: 'workspace' as const,
  },
  lifecycle: immediateLifecycle('opaque-cursor'),
  capabilityFamily: 'audit',
} satisfies OperationContract;

export interface AuditReadOperationDependencies {
  readonly service: AuditService;
  readonly cursorKey: Uint8Array;
  readonly now: () => number;
}

export const makeAuditReadOperation = (dependencies: AuditReadOperationDependencies) => {
  if (dependencies.cursorKey.byteLength < 32) {
    throw new TypeError('audit read cursor key must contain at least 32 bytes');
  }
  const cursors = signedCursors({
    claims: CursorClaimsSchema,
    windowMilliseconds: cursorWindowMs,
    key: dependencies.cursorKey,
  });
  return defineOperation({
    contract: auditReadContract,
    handler: async (input, context) => {
      const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(context);
      if (!parsedPrincipal.success) return rejectedRead();
      const principal: VerifiedPrincipalContext = parsedPrincipal.data;
      const now = dependencies.now();
      if (!Number.isFinite(now)) return rejectedRead();
      const binding = principalBinding(principal);
      let afterOrdinal = 0;
      if (input.cursor !== undefined) {
        const opened = cursors.open(input.cursor, now);
        if (opened.kind === 'invalid' || !sameBinding(opened.claims, binding))
          return rejectedRead();
        afterOrdinal = opened.claims.afterOrdinal;
      }
      try {
        const page = await Effect.runPromise(
          dependencies.service.readDisclosed({
            afterOrdinal,
            limit: input.limit,
            principal:
              principal.kind === 'human-session'
                ? { kind: 'human', workspaceId: principal.workspaceId }
                : principal.representing !== undefined
                  ? {
                      kind: 'human',
                      workspaceId: principal.workspaceId,
                      omitActorId: principal.representing.associationId,
                    }
                  : {
                      kind: 'non-human',
                      principalId: principal.principalId,
                      credentialIds: [principal.credentialId],
                    },
            profile: binding.profile === 'owner-association' ? 'human-workspace' : binding.profile,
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
          ...(page.withheldRecords === null ? {} : { withheldRecords: page.withheldRecords }),
          nextCursor:
            lastOrdinal === null
              ? null
              : cursors.seal({
                  ...binding,
                  afterOrdinal: lastOrdinal,
                  expiresAt: now + cursorWindowMs,
                }),
        };
      } catch {
        return rejectedRead();
      }
    },
  });
};

const verificationBreakSchema = z
  .object({
    kind: z.enum(AUDIT_VERIFICATION_BREAK_KINDS),
    expectedOrdinal: z.number().int().positive(),
    recordOrdinal: z.number().int().positive(),
    recordId: identifier.optional(),
  })
  .strict();

const MAXIMUM_NAMED_RECOVERIES = 100;

const recoveriesSchema = z
  .array(
    z
      .object({
        recordOrdinal: z.number().int().positive(),
        recordId: identifier.optional(),
        afterOrdinal: z.union([z.number().int().nonnegative(), z.literal('unknown')]),
        missingRecords: AuditChainRecoverySchema.shape.missingRecords,
        lastRecord: AuditChainRecoverySchema.shape.lastRecord,
      })
      .strict(),
  )
  .max(MAXIMUM_NAMED_RECOVERIES);

export const auditVerifyContract = {
  operationId: OperationIdSchema.parse(AUDIT_VERIFY_OPERATION),
  owner: 'control.audit',
  contractVersion: 2,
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
        recoveryCount: z.number().int().nonnegative(),
        recoveries: recoveriesSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('recovered'),
        ok: z.literal(false),
        checkedRecords: z.number().int().nonnegative(),
        recoveryCount: z.number().int().positive(),
        recoveries: recoveriesSchema.min(1),
      })
      .strict(),
    z.object({ kind: z.literal('verification-unavailable') }).strict(),
  ]),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' },
  execution: { kind: 'immediate' },
  resultOutcomes: outcomesByKind({
    verified: 'succeeded' as const,
    broken: 'succeeded' as const,
    recovered: 'succeeded' as const,
    'verification-unavailable': 'refused' as const,
  }),
  stateEffect: { kind: 'read' },
  authorityEffect: { kind: 'neither' },
  access: readAccess('any', 'verified', 'audit.verify.result', [AUDIT_VERIFY_SCOPE]),
  lifecycle: immediateLifecycle('not-applicable'),
  capabilityFamily: 'audit',
} satisfies OperationContract;

const referenceTo = ({ id, ordinal }: AuditRecordReference) => ({
  recordOrdinal: ordinal,
  ...(id === undefined ? {} : { recordId: id }),
});

export const makeAuditVerifyOperation = (dependencies: { readonly service: AuditService }) =>
  defineOperation({
    contract: auditVerifyContract,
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
        const { checkedRecords, firstBreak } = result;
        const recoveryCount = result.recoveries.length;
        const recoveries = result.recoveries
          .slice(-MAXIMUM_NAMED_RECOVERIES)
          .map(({ record, ...recovery }) => ({
            ...referenceTo(record),
            ...recovery,
          }));
        return firstBreak === null
          ? {
              kind: 'recovered' as const,
              ok: false as const,
              checkedRecords,
              recoveryCount,
              recoveries,
            }
          : {
              kind: 'broken' as const,
              ok: false as const,
              checkedRecords,
              firstBreak: {
                expectedOrdinal: firstBreak.expectedOrdinal,
                kind: firstBreak.kind,
                ...referenceTo(firstBreak.record),
              },
              recoveryCount,
              recoveries,
            };
      } catch {
        return { kind: 'verification-unavailable' as const };
      }
    },
  });

export const auditExportContract = {
  operationId: OperationIdSchema.parse(AUDIT_EXPORT_OPERATION),
  owner: 'control.audit',
  contractVersion: 2,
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
        recordCount: z.number().int().positive(),
        withheldRecords: z.number().int().nonnegative(),
      })
      .strict(),
    z.object({ kind: z.literal('export-failed') }).strict(),
  ]),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' },
  execution: { kind: 'immediate' },
  resultOutcomes: outcomesByKind({
    exported: 'succeeded' as const,
    'export-failed': 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' },
  authorityEffect: { kind: 'neither' },
  access: readAccess('human', 'human-session', 'audit.export.reference'),
  lifecycle: {
    ...immediateLifecycle('not-applicable'),
    freshness: { kind: 'not-applicable' },
  },
  capabilityFamily: 'audit',
} satisfies OperationContract;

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
    contract: auditExportContract,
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
          recordCount: exported.recordCount,
          withheldRecords: exported.withheldRecords,
        };
      } catch {
        return { kind: 'export-failed' as const };
      }
    },
  });
};
