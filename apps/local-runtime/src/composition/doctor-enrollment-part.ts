import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import type { EnrollmentState } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

const enrollmentRow = (
  fields: Pick<DoctorCauseRow, 'cause' | 'needsAction' | 'step'>,
): DoctorCauseRow => ({
  partKind: 'enrollment',
  agent: { kind: 'any' },
  ...fields,
});

const rows = [
  enrollmentRow({ cause: 'enrolled', needsAction: false, step: null }),
  enrollmentRow({
    cause: 'enrollment_uninitialized',
    needsAction: true,
    step: {
      text: 'Run `stendar daemon stop`, then `stendar setup`.',
      secret: true,
      reverses: false,
    },
  }),
  enrollmentRow({
    cause: 'enrollment_pending',
    needsAction: true,
    step: { text: 'Finish `stendar setup`.', secret: true, reverses: false },
  }),
  enrollmentRow({
    cause: 'enrollment_recovery_required',
    needsAction: true,
    step: { text: 'Run `stendar recover`.', secret: true, reverses: false },
  }),
];

const causeOf = (state: EnrollmentState) => {
  switch (state) {
    case 'initialized':
      return 'enrolled';
    case 'uninitialized':
      return 'enrollment_uninitialized';
    case 'enrollment_pending':
      return 'enrollment_pending';
    case 'recovery_required':
      return 'enrollment_recovery_required';
  }
};

export const makeDoctorEnrollmentPart = (input: {
  readonly readEnrollmentState: () => Effect.Effect<{ readonly kind: EnrollmentState }, unknown>;
}): DoctorPartSource => ({
  rows,
  notShown: { enrollment: null },
  read: async () => {
    const { kind } = await Effect.runPromise(input.readEnrollmentState());
    return [{ cause: causeOf(kind), state: kind }];
  },
});
