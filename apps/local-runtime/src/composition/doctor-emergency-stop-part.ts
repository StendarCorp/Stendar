import type { EmergencyPrincipal } from '@stendar/control/authority/emergency';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts, emergencyStopCauses } from '@stendar/control/doctor/parts';
import { Effect } from 'effect';

export type EmergencyStopsReader = (principal: VerifiedPrincipalContext) => Effect.Effect<
  {
    readonly restrictions: readonly {
      readonly scopeKey: string;
      readonly actor: Pick<EmergencyPrincipal, 'principalKind'>;
    }[];
  },
  unknown
>;

export const makeDoctorEmergencyStopPart = (input: {
  readonly readEmergencyStops: EmergencyStopsReader;
}): DoctorPartSource => ({
  ...doctorParts.emergencyStop,
  read: async (principal) => {
    const listed = await Effect.runPromise(input.readEmergencyStops(principal));
    return listed.restrictions.map((restriction) => ({
      cause: emergencyStopCauses[restriction.actor.principalKind],
      state: 'stopped',
      subjectId: restriction.scopeKey,
    }));
  },
});
