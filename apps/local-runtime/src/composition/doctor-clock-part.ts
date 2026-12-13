import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import { readTrustedTime } from '@stendar/control/lifecycle';
import type { TrustedClockResource } from '@stendar/control/resources';
import { Effect } from 'effect';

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

const causeOf = (uncertainty: 'stabilizing' | 'behind-last-trusted' | null) => {
  switch (uncertainty) {
    case null:
      return 'clock_trusted';
    case 'stabilizing':
      return 'clock_stabilizing';
    case 'behind-last-trusted':
      return 'clock_behind';
  }
};

export const makeDoctorClockPart = (input: {
  readonly clock: TrustedClockResource;
}): DoctorPartSource => ({
  rows,
  notShown: { clock: null },
  read: async () => {
    const observation = await Effect.runPromise(readTrustedTime(input.clock));
    return [{ cause: causeOf(observation.uncertainty), state: observation.status }];
  },
});
