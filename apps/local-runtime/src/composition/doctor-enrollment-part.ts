import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import type { EnrollmentState } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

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
  ...doctorParts.enrollment,
  read: async () => {
    const { kind } = await Effect.runPromise(input.readEnrollmentState());
    return [{ cause: causeOf(kind), state: kind }];
  },
});
