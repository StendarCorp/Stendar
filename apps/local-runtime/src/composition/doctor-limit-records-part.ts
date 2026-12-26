import type { ClosedLimits } from '@stendar/control/authority/reservations';
import {
  DOCTOR_REPORT_MAXIMUM_PARTS,
  type DoctorPartSource,
  type DoctorStep,
} from '@stendar/control/doctor';
import { Effect } from 'effect';

const listWaiting: DoctorStep = {
  text: 'Run `stendar actions list` to see the orders that wait.',
  secret: false,
  reverses: false,
};

export const makeDoctorLimitRecordsPart = (input: {
  readonly readClosedLimits: () => Effect.Effect<ClosedLimits | null, unknown>;
}): DoctorPartSource => ({
  rows: [
    {
      partKind: 'limit_record',
      cause: 'limit_record_unreadable',
      needsAction: true,
      step: listWaiting,
      agent: { kind: 'none' },
    },
  ],
  notShown: { limit_record: null },
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const closed = await Effect.runPromise(input.readClosedLimits());
    return (closed?.unreadable ?? [])
      .slice(0, DOCTOR_REPORT_MAXIMUM_PARTS)
      .map(({ table, row, actionId }) => ({
        cause: 'limit_record_unreadable',
        state: 'unreadable',
        subjectId: `${table} row ${String(row)}`,
        ...(actionId === undefined ? {} : { subjectLabel: actionId }),
      }));
  },
});
