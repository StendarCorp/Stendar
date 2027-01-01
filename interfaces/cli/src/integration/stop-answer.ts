import {
  EmergencyStopOutputSchema,
  type EmergencyStopOutput,
} from '@stendar/control/authority/emergency';
import { rejectionChangedNothing } from '@stendar/control/contracts';
import type {
  DisclosureFailure,
  InvocationRejected,
} from '@stendar/control/contracts/domain-envelopes';
import type { RuntimeReply, UnavailableDiscoveryResult } from './curated-support.js';

export type StopAnswer =
  | { readonly kind: 'answered'; readonly stop: EmergencyStopOutput }
  | {
      readonly kind: 'refused';
      readonly code: string;
      readonly reply: InvocationRejected | UnavailableDiscoveryResult;
    }
  | { readonly kind: 'unclear'; readonly reply: InvocationRejected | DisclosureFailure | null };

export const readStopAnswer = (reply: RuntimeReply): StopAnswer => {
  switch (reply.kind) {
    case 'normalized-result': {
      const stop = EmergencyStopOutputSchema.safeParse(reply.output);
      return stop.success
        ? { kind: 'answered', stop: stop.data }
        : { kind: 'unclear', reply: null };
    }
    case 'invocation-rejected':
      return rejectionChangedNothing(reply.code)
        ? { kind: 'refused', code: reply.code, reply }
        : { kind: 'unclear', reply };
    case 'disclosure-failure':
      return { kind: 'unclear', reply };
    case 'operation-unavailable':
      return { kind: 'refused', code: 'OPERATION_UNAVAILABLE', reply };
  }
};
