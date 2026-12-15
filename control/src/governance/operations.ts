import { Effect } from 'effect';
import { z } from 'zod';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '../contracts/operation-contract.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '../contracts/domain-envelopes.js';
import { humanId } from '../identity/index.js';
import { ACKNOWLEDGMENT_KINDS, type GovernanceAcknowledgmentRecords } from './index.js';

const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];

const listedAcknowledgment = z
  .object({
    id: z.string().min(1).max(128),
    kind: z.enum(ACKNOWLEDGMENT_KINDS),
    subjectDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    recordedAt: z.string().min(1).max(64),
    auditOrdinal: z.number().int().nonnegative(),
  })
  .strict();

export const governanceAcknowledgmentsListContract = {
  operationId: OperationIdSchema.parse('governance.acknowledgments.list'),
  owner: 'control.governance',
  contractVersion: 1,
  description: 'List governance acknowledgments for the human',
  input: z.object({}).strict(),
  output: z
    .object({
      kind: z.literal('acknowledgments'),
      acknowledgments: z.array(listedAcknowledgment).max(256),
    })
    .strict(),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ acknowledgments: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'human' as const,
    principalClass: 'human-session' as const,
    requiredScopes: [] as string[],
    presence: 'none' as const,
    disclosureProfile: 'governance.acknowledgments.list',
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
  capabilityFamily: 'governance-acknowledgment',
};

export const governanceOperationScopeSources = [governanceAcknowledgmentsListContract] as const;

export const createGovernanceOperations = (dependencies: {
  readonly records: GovernanceAcknowledgmentRecords;
}) => [
  defineOperation({
    contract: governanceAcknowledgmentsListContract,
    handler: async (_input, context) => {
      const principal = VerifiedPrincipalContextSchema.safeParse(context);
      if (!principal.success || principal.data.kind !== 'human-session') {
        throw new TypeError('acknowledgment list requires a human session');
      }
      const records = await Effect.runPromise(
        dependencies.records.listAcknowledgments(humanId(principal.data.humanId)),
      );
      return {
        kind: 'acknowledgments' as const,
        acknowledgments: records.map((record) => ({
          id: record.id,
          kind: record.kind,
          subjectDigest: record.subjectDigest,
          recordedAt: record.recordedAt,
          auditOrdinal: record.auditOrdinal,
        })),
      };
    },
  }),
];
