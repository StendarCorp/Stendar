import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import type { TrustedTimeUncertainty } from '@stendar/control/lifecycle';

const causeOf = (uncertainty: TrustedTimeUncertainty | null) => {
  switch (uncertainty) {
    case null:
      return 'clock_trusted';
    case 'stabilizing':
      return 'clock_stabilizing';
    case 'behind-last-trusted':
      return 'clock_behind';
  }
};

export const makeDoctorClockPart = (): DoctorPartSource => ({
  ...doctorParts.clock,
  read: (_principal, time) =>
    Promise.resolve([{ cause: causeOf(time.uncertainty), state: time.status }]),
});
