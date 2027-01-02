import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import type { Ownership } from '@stendar/control/identity/owner/assembly';
import { Effect } from 'effect';

export type DoctorOwnership =
  | Ownership
  | {
      readonly kind: 'unresolved';
      readonly reason:
        | 'approvals-administrator-missing'
        | 'approvals-administrator-not-eligible'
        | 'approvals-administrator-split';
    };

export const makeDoctorOwnerPart = (input: {
  readonly readOwnership: () => Effect.Effect<DoctorOwnership, unknown>;
}): DoctorPartSource => ({
  ...doctorParts.owner,
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const ownership = await Effect.runPromise(input.readOwnership());
    if (ownership.kind === 'not-enrolled') return [];
    if (ownership.kind === 'confirmed') return [{ cause: 'owner_confirmed', state: 'confirmed' }];
    return ownership.reason === 'no-owner-recorded'
      ? [{ cause: 'owner_unresolved', state: ownership.reason }]
      : [{ cause: 'owner_unreachable', state: ownership.reason }];
  },
});
