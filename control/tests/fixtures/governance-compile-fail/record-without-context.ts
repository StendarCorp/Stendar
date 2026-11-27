import type { GovernanceAcknowledgmentRecords } from '@stendar/control/governance';

declare const records: GovernanceAcknowledgmentRecords;

records.recordAcknowledgment({
  id: 'ack-1',
  humanId: 'human-1',
  recordedAt: '2026-09-24T00:00:00.000Z',
  subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
});
