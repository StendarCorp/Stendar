import type { RestartHold } from '@stendar/control/actions';
import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import { Effect } from 'effect';

export type RestartHoldReader = () => Effect.Effect<Pick<RestartHold, 'held'>, unknown>;

const rows: readonly DoctorCauseRow[] = [
  {
    partKind: 'restart_hold',
    cause: 'restart_hold_on',
    needsAction: false,
    step: {
      text: 'Run `stendar restart-hold set --off` when you want work to resume.',
      secret: false,
      reverses: true,
    },
    agent: { kind: 'none' },
  },
];

export const makeDoctorRestartHoldPart = (input: {
  readonly readRestartHold: RestartHoldReader;
}): DoctorPartSource => ({
  rows,
  notShown: { restart_hold: null },
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const hold = await Effect.runPromise(input.readRestartHold());
    return hold.held ? [{ cause: 'restart_hold_on', state: 'on' }] : [];
  },
});
