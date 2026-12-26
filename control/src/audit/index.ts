import { Data } from 'effect';
import type { Effect } from 'effect';
import { z } from 'zod';
import { SIGNED_ARTIFACT_V1_CANONICAL_VECTORS } from '../contracts/index.js';
import type {
  ProtectedSecretMissing,
  ResourceUnavailable,
  StorageTransactionError,
  TransactionContext,
} from '../resources/index.js';

export const AUDIT_READ_OPERATION = 'audit.read' as const;
export const AUDIT_VERIFY_OPERATION = 'audit.verify' as const;
export const AUDIT_EXPORT_OPERATION = 'audit.export' as const;

export {
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
} from '../contracts/index.js';
export { SIGNED_ARTIFACT_V1_CANONICAL_VECTORS };
export type { SignedArtifactCanonicalizationVector } from '../contracts/index.js';

declare const AuditRecordIdTypeId: unique symbol;

export const AUDIT_FACT_IDS = {
  chainRecords: 'audit.chain-records',
  evidenceManifests: 'audit.evidence-manifests',
  evidenceSigningLineage: 'audit.evidence-signing-lineage',
} as const;

export const AUDIT_EVIDENCE_MANIFEST_SCHEMA_VERSION = 1 as const;
export const AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX =
  'stendar:signed-artifact:v1:audit-evidence-manifest:v1' as const;
export const AUDIT_DISCLOSURE_PROFILES = ['human-workspace', 'non-human-self'] as const;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const boundedIdentitySchema = z.string().min(1).max(256);

export const AuditEvidenceSourceSchema = z.discriminatedUnion('family', [
  z
    .object({
      byteCount: z.number().int().nonnegative(),
      family: z.literal('audit-chain-export'),
      sha256: sha256Schema,
    })
    .strict(),
]);

export const AuditEvidenceManifestBodySchema = z
  .object({
    auditHead: z
      .object({
        ordinal: z.number().int().positive(),
        hash: sha256Schema,
      })
      .strict(),
    createdAt: z.string().min(1).max(64),
    exportFile: z
      .object({
        sha256: sha256Schema,
        byteCount: z.number().int().nonnegative(),
      })
      .strict(),
    lineage: z
      .object({
        keyId: sha256Schema,
        generation: z.literal(1),
      })
      .strict(),
    runtimeInstance: boundedIdentitySchema,
    schemaVersion: z.literal(AUDIT_EVIDENCE_MANIFEST_SCHEMA_VERSION),
    scope: boundedIdentitySchema,
    sources: z.array(AuditEvidenceSourceSchema).max(8),
    stateLineage: boundedIdentitySchema,
  })
  .strict();

export const AuditEvidenceManifestSchema = AuditEvidenceManifestBodySchema.extend({
  signature: z.string().min(1).max(1024),
}).strict();

export const AUDIT_CHAIN_RECOVERY_EVENT = 'audit.chain-recovered' as const;
export const AUDIT_CHAIN_RECOVERY_ID = 'audit-recovery-' as const;

export const isChainRecovery = ({
  id,
  eventType,
}: Pick<AuditDisclosureRecord, 'id' | 'eventType'>): boolean =>
  eventType === AUDIT_CHAIN_RECOVERY_EVENT || id.startsWith(AUDIT_CHAIN_RECOVERY_ID);

const heldValueSchema = z.union([
  z.number().int(),
  sha256Schema,
  z.null(),
  z.object({ unreadable: z.enum(['text', 'number', 'bytes']), sha256: sha256Schema }).strict(),
]);

export const AuditChainRecoverySchema = z.object({
  continuesFrom: z
    .object({
      ordinal: z.union([z.number().int().positive(), z.literal('unknown')]),
      recordHash: heldValueSchema,
    })
    .strict()
    .nullable(),
  chainStateHeld: z
    .object({ nextOrdinal: heldValueSchema, headHash: heldValueSchema })
    .strict()
    .nullable(),
  missingRecords: z.union([z.literal(0), z.literal('unknown')]),
  lastRecord: z.enum(['as-named', 'not-as-named', 'unknown']),
});

export type AuditHeldValue = z.infer<typeof heldValueSchema>;
export type AuditChainRecovery = z.infer<typeof AuditChainRecoverySchema>;

export type AuditEvidenceSource = z.infer<typeof AuditEvidenceSourceSchema>;
export type AuditEvidenceManifestBody = z.infer<typeof AuditEvidenceManifestBodySchema>;
export type AuditEvidenceManifest = z.infer<typeof AuditEvidenceManifestSchema>;

export interface EvidenceSigningLineageRecord {
  readonly keyId: string;
  readonly purpose: 'evidence-signing';
  readonly generation: 1;
  readonly createdAt: string;
  readonly publicKeyPem: string;
}

export interface EvidenceManifestWriteInterface {
  readonly writeEvidenceManifest: (
    context: TransactionContext,
    manifest: AuditEvidenceManifest,
  ) => void;
}

export interface EvidenceSigningLineageWriteInterface {
  readonly writeEvidenceSigningLineage: (
    context: TransactionContext,
    lineageRecord: EvidenceSigningLineageRecord,
  ) => void;
}

export type AuditDisclosureProfileName = (typeof AUDIT_DISCLOSURE_PROFILES)[number];

export interface AuditDisclosureRecord {
  readonly id: string;
  readonly scope: string;
  readonly eventType: string;
  readonly actorId: string | null;
  readonly subjectCredentialIds: readonly string[];
}

export type AuditDisclosurePrincipal =
  | {
      readonly kind: 'human';
      readonly workspaceId: string;
      readonly omitActorId?: string;
    }
  | {
      readonly kind: 'non-human';
      readonly principalId: string;
      readonly credentialIds: readonly string[];
    };

export const selectDisclosedAuditRecords = <Candidate extends AuditDisclosureRecord>(
  profile: AuditDisclosureProfileName,
  principal: AuditDisclosurePrincipal,
  records: readonly Candidate[],
): readonly Candidate[] => {
  if (profile === 'human-workspace') {
    return principal.kind === 'human'
      ? records.filter(
          (record) =>
            (record.scope === principal.workspaceId || isChainRecovery(record)) &&
            (principal.omitActorId === undefined || record.actorId !== principal.omitActorId),
        )
      : [];
  }
  if (principal.kind !== 'non-human') {
    return [];
  }
  const credentialIds = new Set(principal.credentialIds);
  return records.filter(
    (record) =>
      (record.actorId !== null && record.actorId === principal.principalId) ||
      record.subjectCredentialIds.some((credentialId) => credentialIds.has(credentialId)),
  );
};

export type AuditExportCaller = { readonly kind: 'human' } | { readonly kind: 'non-human' };

export const AUDIT_EXPORT_DIRECTORY_NAME = 'audit-exports' as const;

export interface AuditExportDirectory {
  readonly runExclusive: <A, E>(
    operation: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | AuditExportError>;
  readonly acquire: () => Effect.Effect<void, AuditExportError>;
  readonly writeBytes: (name: string, bytes: Uint8Array) => Effect.Effect<void, AuditExportError>;
  readonly readBytes: (name: string) => Effect.Effect<Uint8Array, AuditExportError>;
  readonly remove: (name: string) => Effect.Effect<void, AuditExportError>;
}

export interface SignedAuditExport {
  readonly manifest: AuditEvidenceManifest;
  readonly recordCount: number;
  readonly withheldRecords: number;
  readonly exportFileName: string;
  readonly manifestFileName: string;
  readonly publicKeyFileName: string;
  readonly publicKeyPem: string;
}

export type AuditRecordId = string & {
  readonly [AuditRecordIdTypeId]: typeof AuditRecordIdTypeId;
};

export type AuditRecordKind = 'transactional' | 'informational';

export interface AuditRecordInput {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly evidence: unknown;
  readonly actorId: string | null;
  readonly subjectCredentialIds?: readonly string[];
}

export interface AuditRecord {
  readonly id: AuditRecordId;
  readonly ordinal: number;
  readonly kind: AuditRecordKind;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly evidence: unknown;
  readonly previousHash: string | null;
  readonly hash: string;
  readonly actorId?: string | null;
  readonly subjectCredentialIds?: readonly string[];
}

export interface AuditRecordReference {
  readonly id?: AuditRecordId;
  readonly ordinal: number;
}

export const AUDIT_VERIFICATION_BREAK_KINDS = [
  'modified-record',
  'removed-record',
  'broken-link',
  'unmatched-end',
] as const;

export type AuditVerificationBreakKind = (typeof AUDIT_VERIFICATION_BREAK_KINDS)[number];

export interface AuditRecoveryReference {
  readonly record: AuditRecordReference;
  readonly afterOrdinal: number | 'unknown';
  readonly missingRecords: AuditChainRecovery['missingRecords'];
  readonly lastRecord: AuditChainRecovery['lastRecord'];
}

export type AuditVerificationResult =
  | {
      readonly ok: true;
      readonly checkedRecords: number;
    }
  | {
      readonly ok: false;
      readonly checkedRecords: number;
      readonly firstBreak: {
        readonly kind: AuditVerificationBreakKind;
        readonly expectedOrdinal: number;
        readonly record: AuditRecordReference;
      } | null;
      readonly recoveries: readonly AuditRecoveryReference[];
    };

export interface AuditReadRequest {
  readonly scope: string;
  readonly afterOrdinal?: number;
  readonly limit: number;
}

export interface AuditReadResult {
  readonly records: readonly AuditRecord[];
  readonly nextAfterOrdinal: number | null;
}

export interface DisclosedAuditReadResult extends AuditReadResult {
  readonly withheldRecords: number | null;
}

export interface AuditChainPageRequest {
  readonly afterOrdinal: number;
  readonly limit: number;
}

export interface DisclosedAuditReadRequest {
  readonly profile: AuditDisclosureProfileName;
  readonly principal: AuditDisclosurePrincipal;
  readonly afterOrdinal: number;
  readonly limit: number;
}

export interface AuditExportResult {
  readonly recordCount: number;
  readonly byteCount: number;
}

export interface AuditExportPageRequest {
  readonly scope: string;
  readonly afterPlace: number;
  readonly throughPlace: number;
}

export interface AuditExportRow {
  readonly place: number;
  readonly record: AuditRecord | null;
}

export interface AuditExportSink<E> {
  readonly scope: string;
  readonly write: (bytes: Buffer) => Effect.Effect<void, E>;
}

export class AuditInputError extends Data.TaggedError('AuditInputError')<{
  readonly field:
    | 'id'
    | 'recordedAt'
    | 'scope'
    | 'eventType'
    | 'evidence'
    | 'read'
    | 'lineage'
    | 'export'
    | 'attribution';
  readonly cause?: unknown;
}> {}

export class AuditExportError extends Data.TaggedError('AuditExportError')<{
  readonly cause: unknown;
}> {}

export class AuditStateError extends Data.TaggedError('AuditStateError')<{
  readonly record: AuditRecordReference;
  readonly cause?: unknown;
}> {}

export class EvidenceSigningRotationUnsupported extends Data.TaggedError(
  'EvidenceSigningRotationUnsupported',
)<{
  readonly generation: number;
}> {}

export class EvidenceSigningLineageMissing extends Data.TaggedError(
  'EvidenceSigningLineageMissing',
)<{
  readonly purpose: 'evidence-signing';
}> {}

export class AuditExportForbidden extends Data.TaggedError('AuditExportForbidden')<{
  readonly caller: 'non-human';
}> {}

export interface AuditPersistence {
  readonly append: (
    context: TransactionContext,
    record: AuditRecordInput,
    kind: AuditRecordKind,
  ) => number;
  readonly read: (
    request: AuditReadRequest,
  ) => Effect.Effect<AuditReadResult, StorageTransactionError | AuditStateError>;
  readonly lastStoredPlace: () => Effect.Effect<number, StorageTransactionError>;
  readonly readExportPage: (
    request: AuditExportPageRequest,
  ) => Effect.Effect<readonly AuditExportRow[], StorageTransactionError | AuditStateError>;
  readonly readChain: (
    request: AuditChainPageRequest,
  ) => Effect.Effect<readonly AuditRecord[], StorageTransactionError | AuditStateError>;
  readonly verify: () => Effect.Effect<AuditVerificationResult, StorageTransactionError>;
  readonly readEvidenceSigningLineage: () => Effect.Effect<
    EvidenceSigningLineageRecord | null,
    StorageTransactionError | AuditStateError
  >;
  readonly writeEvidenceSigningLineage: (
    context: TransactionContext,
    record: EvidenceSigningLineageRecord,
  ) => void;
  readonly readEvidenceManifests: (
    scope: string,
  ) => Effect.Effect<readonly AuditEvidenceManifest[], StorageTransactionError | AuditStateError>;
  readonly writeEvidenceManifest: (
    context: TransactionContext,
    manifest: AuditEvidenceManifest,
  ) => void;
}

export interface AuditService {
  readonly appendInformational: (
    record: AuditRecordInput,
  ) => Effect.Effect<void, StorageTransactionError | AuditInputError>;
  readonly read: (
    request: AuditReadRequest,
  ) => Effect.Effect<AuditReadResult, StorageTransactionError | AuditInputError | AuditStateError>;
  readonly readDisclosed: (
    request: DisclosedAuditReadRequest,
  ) => Effect.Effect<
    DisclosedAuditReadResult,
    StorageTransactionError | AuditInputError | AuditStateError
  >;
  readonly verify: () => Effect.Effect<AuditVerificationResult, StorageTransactionError>;
  readonly deriveJsonl: <E>(
    sink: AuditExportSink<E>,
  ) => Effect.Effect<
    AuditExportResult,
    StorageTransactionError | AuditInputError | AuditStateError | AuditExportError
  >;
  readonly exportSignedEvidence: (input: {
    readonly caller: AuditExportCaller;
    readonly scope: string;
    readonly runtimeInstance: string;
    readonly stateLineage: string;
    readonly createdAt: string;
  }) => Effect.Effect<
    SignedAuditExport,
    | StorageTransactionError
    | AuditInputError
    | AuditStateError
    | AuditExportError
    | AuditExportForbidden
    | EvidenceSigningLineageMissing
    | EvidenceSigningRotationUnsupported
    | ResourceUnavailable
    | ProtectedSecretMissing
  >;
}
