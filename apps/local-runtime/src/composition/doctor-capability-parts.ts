import type { CapabilityActivationRecord } from '@stendar/control/contracts/assembly';
import type { DoctorPartObservation, DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';

const observations = (
  activations: readonly CapabilityActivationRecord[],
): readonly DoctorPartObservation[] => {
  const activeCount = activations.filter((activation) => activation.status === 'active').length;
  const active: readonly DoctorPartObservation[] =
    activeCount === 0 ? [] : [{ cause: 'family_active', state: 'active', count: activeCount }];
  return [
    ...active,
    ...activations
      .filter((activation) => activation.status !== 'active')
      .map((activation) => ({
        cause: 'family_unavailable',
        state: activation.status,
        subjectId: activation.family,
      })),
  ];
};

export const makeDoctorCapabilityParts = (input: {
  readonly activations: readonly CapabilityActivationRecord[];
}): DoctorPartSource => ({
  ...doctorParts.capabilities,
  read: () => Promise.resolve(observations(input.activations)),
});
