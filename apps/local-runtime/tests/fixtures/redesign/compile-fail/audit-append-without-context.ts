import { appendAuditRecord } from '@stendar/control/audit/assembly';

appendAuditRecord({
  persistence: {} as never,
  record: {
    id: 'outside-coordination',
    recordedAt: '2026-09-14T00:00:00.000Z',
    scope: 'workspace-alpha',
    eventType: 'fixture',
    evidence: {},
  },
});
