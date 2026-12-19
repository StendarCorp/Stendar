import type { DoctorPartSource } from '@stendar/control/doctor';
import type { Ownership } from '@stendar/control/identity/owner/assembly';
import { Effect } from 'effect';

export const makeDoctorOwnerPart = (input: {
  readonly readOwnership: () => Effect.Effect<Ownership, unknown>;
}): DoctorPartSource => ({
  rows: [
    {
      partKind: 'owner',
      cause: 'owner_confirmed',
      needsAction: false,
      step: null,
      agent: { kind: 'none' },
    },
    {
      partKind: 'owner',
      cause: 'owner_unresolved',
      needsAction: true,
      step: {
        text: 'Run `stendar owner select --code-fd <fd>` with one of your recovery codes.',
        secret: true,
        reverses: false,
      },
      agent: { kind: 'none' },
    },
  ],
  notShown: { owner: null },
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const ownership = await Effect.runPromise(input.readOwnership());
    if (ownership.kind === 'not-enrolled') return [];
    return ownership.kind === 'confirmed'
      ? [{ cause: 'owner_confirmed', state: 'confirmed' }]
      : [{ cause: 'owner_unresolved', state: ownership.reason }];
  },
});
