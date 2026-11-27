import type { OperationContract } from './operation-contract.js';
import type { VerifiedPrincipalContext } from './domain-envelopes.js';

export interface CapabilityActivationRecord {
  readonly family: string;
  readonly status: 'active' | 'unavailable';
  readonly restoringUnit: string | null;
}

export interface OperationAvailabilityBlocker {
  readonly revision: 'blocker.v1';
  readonly kind: 'blocker';
  readonly code: 'CAPABILITY_UNAVAILABLE' | 'MISSING_SCOPE';
  readonly retryable: false;
  readonly message: string;
}

export interface OperationAvailabilityDecision {
  readonly kind: 'hidden' | 'available' | 'limited' | 'unavailable';
  readonly restoringUnit: string | null;
  readonly blocker: OperationAvailabilityBlocker | null;
}

export const principalCanSeeOperation = (
  principal: VerifiedPrincipalContext,
  contract: Pick<OperationContract, 'access'>,
): boolean => {
  if (contract.access.audience === 'human' && principal.kind !== 'human-session') return false;
  if (contract.access.audience === 'non-human' && principal.kind !== 'non-human-credential') {
    return false;
  }
  if (contract.access.principalClass === 'human-session' && principal.kind !== 'human-session') {
    return false;
  }
  if (
    contract.access.principalClass === 'agent-or-automation' &&
    principal.kind !== 'non-human-credential'
  ) {
    return false;
  }
  return true;
};

const blocker = (
  code: OperationAvailabilityBlocker['code'],
  message: string,
): OperationAvailabilityBlocker => ({
  revision: 'blocker.v1',
  kind: 'blocker',
  code,
  retryable: false,
  message,
});

export const assessOperationAvailability = (
  principal: VerifiedPrincipalContext,
  contract: OperationContract,
  activations: readonly CapabilityActivationRecord[],
): OperationAvailabilityDecision => {
  if (!principalCanSeeOperation(principal, contract)) {
    return { kind: 'hidden', restoringUnit: null, blocker: null };
  }
  const family = contract.capabilityFamily;
  if (family !== undefined) {
    const activation = activations.find((candidate) => candidate.family === family);
    if (activation === undefined || activation.status === 'unavailable') {
      const restoringUnit = activation?.restoringUnit ?? null;
      return {
        kind: 'unavailable',
        restoringUnit,
        blocker: blocker(
          'CAPABILITY_UNAVAILABLE',
          restoringUnit === null
            ? `capability family ${family} is unavailable`
            : `capability family ${family} is unavailable until ${restoringUnit}`,
        ),
      };
    }
  }
  const missingScope = contract.access.requiredScopes.find(
    (scope) => !principal.scopes.some((candidate) => candidate === scope),
  );
  if (missingScope !== undefined) {
    return {
      kind: 'limited',
      restoringUnit: null,
      blocker: blocker('MISSING_SCOPE', `required scope is missing: ${missingScope}`),
    };
  }
  return { kind: 'available', restoringUnit: null, blocker: null };
};
