import type { RestartHold } from '@stendar/control/actions';
import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import { Effect } from 'effect';

export type RestartHoldReader = () => Effect.Effect<Pick<RestartHold, 'held'>, unknown>;

export const makeDoctorRestartHoldPart = (input: {
  readonly readRestartHold: RestartHoldReader;
}): DoctorPartSource => ({
  ...doctorParts.restartHold,
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const hold = await Effect.runPromise(input.readRestartHold());
    return hold.held ? [{ cause: 'restart_hold_on', state: 'on' }] : [];
  },
});
