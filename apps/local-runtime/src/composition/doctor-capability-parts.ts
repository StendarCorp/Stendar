import type { CapabilityActivationRecord } from '@stendar/control/contracts/assembly';
import type {
  DoctorCauseRow,
  DoctorPartObservation,
  DoctorPartSource,
} from '@stendar/control/doctor';

const familyRow = (cause: string): DoctorCauseRow => ({
  partKind: 'capability_family',
  cause,
  needsAction: false,
  step: null,
  agent: { kind: 'any' },
});

const rows = [familyRow('family_active'), familyRow('family_unavailable')];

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
  rows,
  notShown: { capability_family: null },
  read: () => Promise.resolve(observations(input.activations)),
});
