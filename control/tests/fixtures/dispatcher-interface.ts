import { Effect } from 'effect';
import {
  NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type InvocationDispatcher,
} from '@stendar/control/contracts/domain-envelopes';

const principal = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'principal_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2027-09-20T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['operations:invoke'],
});

const dispatcher: InvocationDispatcher = {
  dispatch: ({ trace }) =>
    Effect.succeed({
      revision: NORMALIZED_INVOCATION_RESULT_ENVELOPE_REVISION,
      kind: 'normalized-result',
      output: { accepted: true },
      trace: TraceCorrelationSchema.parse(trace),
    }),
};

export { dispatcher, principal };
