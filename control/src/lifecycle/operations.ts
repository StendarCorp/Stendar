import { z } from 'zod';
import type { CapabilityActivationRecord } from '../contracts/assembly.js';
import { OperationIdSchema } from '../contracts/domain-envelopes.js';
import {
  CapabilityFamilySchema,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  outcomesAlwaysSucceeded,
  outcomesByKind,
  type ResultOutcomes,
} from '../contracts/operation-contract.js';
import {
  GOVERNANCE_REVIEW_OPERATION,
  LIFECYCLE_STATUS_OPERATION,
  WALLET_CUSTODY_OPERATION,
  WORKFLOW_RUN_OPERATION,
  type EnrollmentState,
} from './index.js';

const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];
const restoringUnit = z.string().regex(/^M[1-9][0-9]?$/);

const readContract = <Output extends z.ZodType>(
  operationId: string,
  description: string,
  audience: 'human' | 'any',
  principalClass: 'verified' | 'human-session',
  disclosureProfile: string,
  capabilityFamily: string,
  output: Output,
  resultOutcomes: ResultOutcomes<z.infer<Output>>,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.lifecycle',
  contractVersion: 1,
  description,
  input: z.object({}).strict(),
  output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes,
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience,
    principalClass,
    requiredScopes: [] as string[],
    presence: 'none' as const,
    disclosureProfile,
    sizeBounds: { inputBytes: 4096, outputBytes: 65536 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: invocationRejectionCodes,
  },
  capabilityFamily,
});

const unavailableOutput = z.object({ kind: z.literal('capability-unavailable') }).strict();

const placeholderContract = (operationId: string, description: string, capabilityFamily: string) =>
  readContract(
    operationId,
    description,
    'human',
    'human-session',
    'capability.placeholder',
    capabilityFamily,
    unavailableOutput,
    outcomesByKind({ 'capability-unavailable': 'refused' }),
  );

export const workflowRunContract = placeholderContract(
  WORKFLOW_RUN_OPERATION,
  'Workflow run is not active',
  'workflows',
);

export const walletCustodyContract = placeholderContract(
  WALLET_CUSTODY_OPERATION,
  'Wallet custody is not active',
  'wallets',
);

export const governanceReviewContract = placeholderContract(
  GOVERNANCE_REVIEW_OPERATION,
  'Governance review is not active',
  'access-review',
);

export const lifecyclePlaceholderOperations = [
  workflowRunContract,
  walletCustodyContract,
  governanceReviewContract,
].map((contract) =>
  defineOperation({
    contract,
    handler: () => Promise.resolve({ kind: 'capability-unavailable' as const }),
  }),
);

export interface LifecycleStatusDependencies {
  readonly readEnrollment: () => EnrollmentState | Promise<EnrollmentState>;
  readonly readClock: () => 'trusted' | 'clock_uncertain' | Promise<'trusted' | 'clock_uncertain'>;
  readonly occupancyHeld: () => boolean;
  readonly activations: readonly CapabilityActivationRecord[];
}

const statusOutput = z
  .object({
    enrollment: z.enum(['uninitialized', 'enrollment_pending', 'initialized', 'recovery_required']),
    clock: z.enum(['trusted', 'clock_uncertain']),
    occupancyHeld: z.boolean(),
    families: z
      .array(
        z
          .object({
            family: CapabilityFamilySchema,
            status: z.enum(['active', 'unavailable']),
            restoringUnit: restoringUnit.nullable(),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

export const lifecycleStatusContract = readContract(
  LIFECYCLE_STATUS_OPERATION,
  'Report enrollment, clock, occupancy, and capability activation',
  'any',
  'verified',
  'lifecycle.status.summary',
  'lifecycle',
  statusOutput,
  outcomesAlwaysSucceeded(),
);

export const makeLifecycleStatusOperation = (dependencies: LifecycleStatusDependencies) =>
  defineOperation({
    contract: lifecycleStatusContract,
    handler: async () => ({
      enrollment: await dependencies.readEnrollment(),
      clock: await dependencies.readClock(),
      occupancyHeld: dependencies.occupancyHeld(),
      families: dependencies.activations.slice(0, 64).map((activation) => ({
        family: activation.family,
        status: activation.status,
        restoringUnit: activation.restoringUnit,
      })),
    }),
  });
