import type { DoctorPartSource } from '@stendar/control/doctor';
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
        text: 'Run `stendar owner select --code-fd CODE_FD` with one of your recovery codes, or `--state-proof` with none.',
        secret: true,
        reverses: false,
      },
      agent: { kind: 'none' },
    },
    {
      partKind: 'owner',
      cause: 'owner_unreachable',
      needsAction: true,
      step: {
        text: 'Run `stendar support-bundle ./support-bundle.json`, which writes that new file, and ask for support.',
        secret: false,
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
    if (ownership.kind === 'confirmed') return [{ cause: 'owner_confirmed', state: 'confirmed' }];
    return ownership.reason === 'no-owner-recorded'
      ? [{ cause: 'owner_unresolved', state: ownership.reason }]
      : [{ cause: 'owner_unreachable', state: ownership.reason }];
  },
});
