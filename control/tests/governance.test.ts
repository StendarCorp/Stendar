import { describe, expect, it } from 'vitest';
import type { AuditRecordInput } from '@stendar/control/audit';
import { GovernanceAcknowledgmentInputError } from '@stendar/control/governance';
import {
  commitEnrollmentAcknowledgments,
  recordAcknowledgment,
} from '@stendar/control/governance/assembly';
import type { TransactionContext } from '@stendar/control/resources';

const context = {} as TransactionContext;

const captureWrites = (firstOrdinal = 1) => {
  const parameters: unknown[][] = [];
  const audits: AuditRecordInput[] = [];
  return {
    parameters,
    audits,
    access: {
      queryRows: () => [],
      execute: (_context: TransactionContext, _sql: string, values?: readonly unknown[]) => {
        parameters.push([...(values ?? [])]);
      },
    },
    appendAudit: (_context: TransactionContext, auditRecord: AuditRecordInput) => {
      audits.push(auditRecord);
      return firstOrdinal + audits.length - 1;
    },
  };
};

const record = (
  acknowledgment: {
    readonly id: unknown;
    readonly humanId: unknown;
    readonly recordedAt: unknown;
    readonly subject: unknown;
  },
  writes = captureWrites(),
) => {
  recordAcknowledgment(context, {
    access: writes.access,
    appendAudit: writes.appendAudit,
    acknowledgment,
  });
  return writes.parameters;
};

describe('governance acknowledgment writes', () => {
  it('writes the SHA-256 of each M2 subject canonical JSON value', () => {
    const parameters = captureWrites();
    record(
      {
        id: 'ack-disclosure',
        humanId: 'human-1',
        recordedAt: '2026-09-24T00:00:00.000Z',
        subject: {
          kind: 'setup_authority_disclosure',
          explanationTextRevision: 'authority-explanation.v1',
        },
      },
      parameters,
    );
    record(
      {
        id: 'ack-override',
        humanId: 'human-1',
        recordedAt: '2026-09-24T00:00:01.000Z',
        subject: { kind: 'passphrase_strength_override', warningKinds: ['short', 'common'] },
      },
      parameters,
    );
    record(
      {
        id: 'ack-declined',
        humanId: 'human-1',
        recordedAt: '2026-09-24T00:00:02.000Z',
        subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
      },
      parameters,
    );

    expect(parameters.parameters.map((row) => row[3])).toEqual([
      '52c41b144057e8cc1d17c4169f5706d494626752197fa1a9f2ffbad8a63739ca',
      'a0636da03ccda3a16b3ae309f5fb875ed7beaf68413f677cd4089be39c11a1ba',
      'd87f084ccf6a2a1f00f8aa552dfce7fcfdaf737b89fd6acdfa917c1c88b65642',
    ]);
  });

  it('writes one digest for a warning set regardless of input order', () => {
    const forward = record({
      id: 'ack-forward',
      humanId: 'human-1',
      recordedAt: '2026-09-24T00:00:00.000Z',
      subject: { kind: 'passphrase_strength_override', warningKinds: ['short', 'common'] },
    });
    const reverse = record({
      id: 'ack-reverse',
      humanId: 'human-1',
      recordedAt: '2026-09-24T00:00:00.000Z',
      subject: { kind: 'passphrase_strength_override', warningKinds: ['common', 'short'] },
    });

    expect(forward[0]?.[3]).toBe(
      'a0636da03ccda3a16b3ae309f5fb875ed7beaf68413f677cd4089be39c11a1ba',
    );
    expect(reverse[0]?.[3]).toBe(forward[0]?.[3]);
  });

  it('digests an explanation revision that contains a quotation mark as canonical JSON text', () => {
    const parameters = record({
      id: 'ack-quoted',
      humanId: 'human-1',
      recordedAt: '2026-09-24T00:00:00.000Z',
      subject: { kind: 'setup_authority_disclosure', explanationTextRevision: 'rev"1' },
    });

    expect(parameters[0]?.[3]).toBe(
      'adb49262e5f335c1cb1da24833a514fcc30ee572eb2fbb1ca3a1ea7bb955d8d1',
    );
  });

  it('rejects a subject that is not an M2 acknowledgment before writing or auditing', () => {
    const writes = captureWrites();
    const subjects: unknown[] = [
      { kind: 'setup_authority_disclosure' },
      { kind: 'setup_authority_disclosure', explanationTextRevision: 'rev', extra: true },
      { kind: 'passphrase_strength_override', warningKinds: ['short', 'short'] },
      { kind: 'passphrase_strength_override', warningKinds: ['unknown'] },
      { kind: 'recovery_codes_declined', enrollmentAttemptId: '' },
      'authority-explanation.v1',
    ];

    for (const subject of subjects) {
      expect(() =>
        recordAcknowledgment(context, {
          access: writes.access,
          appendAudit: writes.appendAudit,
          acknowledgment: {
            id: 'ack-invalid',
            humanId: 'human-1',
            recordedAt: '2026-09-24T00:00:00.000Z',
            subject,
          },
        }),
      ).toThrow(GovernanceAcknowledgmentInputError);
    }
    expect(writes.parameters).toEqual([]);
    expect(writes.audits).toEqual([]);
  });

  it('rejects an id, human, or time that cannot be stored before writing or auditing', () => {
    const writes = captureWrites();
    const drafts = [
      { id: '', humanId: 'human-1', recordedAt: '2026-09-24T00:00:00.000Z' },
      { id: 'ack-1', humanId: 'human\n1', recordedAt: '2026-09-24T00:00:00.000Z' },
      { id: 'ack-1', humanId: 'human-1', recordedAt: 'not-a-time' },
    ];

    for (const draft of drafts) {
      expect(() =>
        recordAcknowledgment(context, {
          access: writes.access,
          appendAudit: writes.appendAudit,
          acknowledgment: {
            ...draft,
            subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
          },
        }),
      ).toThrow(GovernanceAcknowledgmentInputError);
    }
    expect(writes.parameters).toEqual([]);
    expect(writes.audits).toEqual([]);
  });

  it('stores the ordinal that the audit writer returns for each acknowledgment', () => {
    const writes = captureWrites(41);
    record(
      {
        id: 'ack-first',
        humanId: 'human-1',
        recordedAt: '2026-09-24T00:00:00.000Z',
        subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
      },
      writes,
    );
    record(
      {
        id: 'ack-second',
        humanId: 'human-1',
        recordedAt: '2026-09-24T00:00:01.000Z',
        subject: {
          kind: 'setup_authority_disclosure',
          explanationTextRevision: 'authority-explanation.v1',
        },
      },
      writes,
    );

    expect(writes.parameters.map((row) => [row[0], row[5]])).toEqual([
      ['ack-first', 41],
      ['ack-second', 42],
    ]);
  });

  it('writes every supplied enrollment acknowledgment in one participant call', () => {
    const writes = captureWrites();
    commitEnrollmentAcknowledgments(context, {
      access: writes.access,
      appendAudit: writes.appendAudit,
      acknowledgments: [
        {
          id: 'ack-disclosure',
          humanId: 'human-1',
          recordedAt: '2026-09-24T00:00:00.000Z',
          subject: {
            kind: 'setup_authority_disclosure',
            explanationTextRevision: 'authority-explanation.v1',
          },
        },
        {
          id: 'ack-declined',
          humanId: 'human-1',
          recordedAt: '2026-09-24T00:00:01.000Z',
          subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
        },
      ],
    });

    expect(writes.parameters.map((row) => [row[0], row[2], row[3]])).toEqual([
      [
        'ack-disclosure',
        'setup_authority_disclosure',
        '52c41b144057e8cc1d17c4169f5706d494626752197fa1a9f2ffbad8a63739ca',
      ],
      [
        'ack-declined',
        'recovery_codes_declined',
        'd87f084ccf6a2a1f00f8aa552dfce7fcfdaf737b89fd6acdfa917c1c88b65642',
      ],
    ]);
  });

  it('rejects an enrollment acknowledgment commit that contains no records before writing', () => {
    const writes = captureWrites();
    expect(() =>
      commitEnrollmentAcknowledgments(context, {
        access: writes.access,
        appendAudit: writes.appendAudit,
        acknowledgments: [],
      }),
    ).toThrow(GovernanceAcknowledgmentInputError);
    expect(writes.parameters).toEqual([]);
    expect(writes.audits).toEqual([]);
  });
});
