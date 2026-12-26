import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';

import {
  AUDIT_CHAIN_RECOVERY_EVENT,
  AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX,
  AuditChainRecoverySchema,
  AuditEvidenceManifestSchema,
  SIGNED_ARTIFACT_V1_CANONICAL_VECTORS,
} from '@stendar/control/audit';
import type { AuditChainRecovery, AuditEvidenceManifest } from '@stendar/control/audit';

export { SIGNED_ARTIFACT_V1_CANONICAL_VECTORS };

export interface OfflineEvidenceManifestVerificationInput {
  readonly manifest: unknown;
  readonly publicKeyPem: string;
  readonly exportFileBytes: Uint8Array;
}

export interface OfflineEvidenceManifestVerificationResult {
  readonly valid: boolean;
  readonly auditHead: AuditEvidenceManifest['auditHead'] | null;
  readonly issues: readonly string[];
  readonly recoveries: readonly ExportedRecovery[];
}

interface ExportedRecovery {
  readonly recordOrdinal: number;
  readonly afterOrdinal: number | 'unknown';
  readonly missingRecords: AuditChainRecovery['missingRecords'];
  readonly lastRecord: AuditChainRecovery['lastRecord'];
}

const compareKeyByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const canonicalizeForHash = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => compareKeyByCodeUnit(left, right))
        .map(([key, entryValue]) => [key, canonicalizeForHash(entryValue)]),
    );
  }
  return value;
};

export const canonicalJsonStringify = (value: unknown): string =>
  JSON.stringify(canonicalizeForHash(value));

export const hashCanonicalPayload = (value: unknown): string =>
  createHash('sha256').update(canonicalJsonStringify(value)).digest('hex');

const manifestBody = (manifest: AuditEvidenceManifest): unknown => {
  const { signature: _signature, ...body } = manifest;
  return body;
};

const publicKeyId = (publicKeyPem: string): string | null => {
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') {
      return null;
    }
    return createHash('sha256')
      .update(key.export({ format: 'der', type: 'spki' }))
      .digest('hex');
  } catch {
    return null;
  }
};

const signatureMatches = (manifest: AuditEvidenceManifest, publicKeyPem: string): boolean => {
  try {
    const payload = Buffer.concat([
      Buffer.from(`${AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX}\n`, 'utf8'),
      Buffer.from(canonicalJsonStringify(manifestBody(manifest)), 'utf8'),
    ]);
    return verifySignature(
      null,
      payload,
      createPublicKey(publicKeyPem),
      Buffer.from(manifest.signature, 'base64'),
    );
  } catch {
    return false;
  }
};

interface ExportedRecordLine {
  readonly ordinal: number;
  readonly hash: string;
  readonly previousHash: string | null;
  readonly hashInput: Readonly<Record<string, unknown>>;
}

type ParsedRecordLine =
  | { readonly kind: 'record'; readonly record: ExportedRecordLine }
  | { readonly kind: 'malformed' };

const malformedLine: ParsedRecordLine = { kind: 'malformed' };

const parseExportedRecordLine = (line: string): ParsedRecordLine => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return malformedLine;
  }
  if (!isRecord(parsed)) {
    return malformedLine;
  }
  const { hash, ...hashInput } = parsed;
  const { ordinal, previousHash } = hashInput;
  if (
    typeof hash !== 'string' ||
    typeof ordinal !== 'number' ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 1 ||
    (previousHash !== null && typeof previousHash !== 'string')
  ) {
    return malformedLine;
  }
  return { kind: 'record', record: { hash, hashInput, ordinal, previousHash } };
};

interface CheckedRecords {
  readonly issue: string | null;
  readonly recoveries: readonly ExportedRecovery[];
}

const checkExportRecords = (
  exportFileBytes: Uint8Array,
  auditHead: AuditEvidenceManifest['auditHead'],
): CheckedRecords => {
  const recoveries: ExportedRecovery[] = [];
  const stoppedBy = (issue: string): CheckedRecords => ({ issue, recoveries });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(exportFileBytes);
  } catch {
    return stoppedBy('export file is not valid UTF-8');
  }
  const lines = text.split('\n');
  if (lines.pop() !== '') {
    return stoppedBy(`export record malformed at line ${lines.length + 1}`);
  }
  let previous: ExportedRecordLine | null = null;
  for (const [index, line] of lines.entries()) {
    const parsedLine = parseExportedRecordLine(line);
    if (parsedLine.kind === 'malformed') {
      return stoppedBy(`export record malformed at line ${index + 1}`);
    }
    const record = parsedLine.record;
    if (hashCanonicalPayload(record.hashInput) !== record.hash) {
      return stoppedBy(`record hash mismatch at ordinal ${record.ordinal}`);
    }
    if (
      previous !== null &&
      record.ordinal === previous.ordinal + 1 &&
      record.previousHash !== previous.hash
    ) {
      return stoppedBy(`broken link at ordinal ${record.ordinal}`);
    }
    if (record.hashInput['eventType'] === AUDIT_CHAIN_RECOVERY_EVENT) {
      const recovery = AuditChainRecoverySchema.safeParse(record.hashInput['evidence']);
      if (!recovery.success) return stoppedBy(`recovery malformed at ordinal ${record.ordinal}`);
      recoveries.push({
        recordOrdinal: record.ordinal,
        afterOrdinal: recovery.data.continuesFrom?.ordinal ?? 0,
        missingRecords: recovery.data.missingRecords,
        lastRecord: recovery.data.lastRecord,
      });
    }
    previous = record;
  }
  if (
    previous === null ||
    previous.ordinal !== auditHead.ordinal ||
    previous.hash !== auditHead.hash
  ) {
    return stoppedBy(`audit head mismatch at ordinal ${previous?.ordinal ?? auditHead.ordinal}`);
  }
  return { issue: null, recoveries };
};

export const verifyEvidenceManifestOffline = (
  input: OfflineEvidenceManifestVerificationInput,
): OfflineEvidenceManifestVerificationResult => {
  const parsed = AuditEvidenceManifestSchema.safeParse(input.manifest);
  if (!parsed.success) {
    return {
      auditHead: null,
      issues: ['evidence manifest failed schema validation'],
      recoveries: [],
      valid: false,
    };
  }
  const manifest = parsed.data;
  const issues: string[] = [];
  const keyId = publicKeyId(input.publicKeyPem);
  if (
    keyId === null ||
    keyId !== manifest.lineage.keyId ||
    !signatureMatches(manifest, input.publicKeyPem)
  ) {
    issues.push('signature failure');
  }
  const exportSha256 = createHash('sha256').update(input.exportFileBytes).digest('hex');
  const exportSource = manifest.sources.find((source) => source.family === 'audit-chain-export');
  if (
    exportSha256 !== manifest.exportFile.sha256 ||
    input.exportFileBytes.byteLength !== manifest.exportFile.byteCount ||
    exportSource === undefined ||
    exportSource.sha256 !== manifest.exportFile.sha256 ||
    exportSource.byteCount !== manifest.exportFile.byteCount
  ) {
    issues.push('export digest mismatch');
  }
  const records = checkExportRecords(input.exportFileBytes, manifest.auditHead);
  if (records.issue !== null) {
    issues.push(records.issue);
  }
  return {
    auditHead: manifest.auditHead,
    issues,
    recoveries: records.recoveries,
    valid: issues.length === 0,
  };
};
