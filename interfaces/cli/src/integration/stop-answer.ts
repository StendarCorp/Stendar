import {
  EmergencyStopOutputSchema,
  type EmergencyStopOutput,
} from '@stendar/control/authority/emergency';
import { emergencyStopContract } from '@stendar/control/authority/financial-operations';
import { isPostHandlerInvocationRejectionCode } from '@stendar/control/contracts';
import { InvocationRejectedSchema } from '@stendar/control/contracts/domain-envelopes';

export type StopAnswer =
  | { readonly kind: 'answered'; readonly stop: EmergencyStopOutput }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unclear' };

const isUnavailableStop = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  'kind' in value &&
  value.kind === 'operation-unavailable' &&
  'operationId' in value &&
  value.operationId === emergencyStopContract.operationId;

export const readStopAnswer = (value: unknown): StopAnswer => {
  const stop = EmergencyStopOutputSchema.safeParse(value);
  if (stop.success) return { kind: 'answered', stop: stop.data };
  const rejected = InvocationRejectedSchema.safeParse(value);
  const neverRan = rejected.success
    ? !isPostHandlerInvocationRejectionCode(rejected.data.code)
    : isUnavailableStop(value);
  return { kind: neverRan ? 'refused' : 'unclear' };
};
