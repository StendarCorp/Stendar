import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import type { TrustedTimeUncertainty } from '@stendar/control/lifecycle';

const clockRow = (
  fields: Pick<DoctorCauseRow, 'cause' | 'needsAction' | 'step'>,
): DoctorCauseRow => ({
  partKind: 'clock',
  agent: { kind: 'any' },
  ...fields,
});

const rows = [
  clockRow({ cause: 'clock_trusted', needsAction: false, step: null }),
  clockRow({
    cause: 'clock_stabilizing',
    needsAction: false,
    step: { text: 'Wait about one minute.', secret: false, reverses: false },
  }),
  clockRow({
    cause: 'clock_behind',
    needsAction: true,
    step: { text: 'Correct the host clock.', secret: false, reverses: false },
  }),
];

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
  rows,
  notShown: { clock: null },
  read: (_principal, time) =>
    Promise.resolve([{ cause: causeOf(time.uncertainty), state: time.status }]),
});
