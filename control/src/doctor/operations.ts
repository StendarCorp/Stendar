import { z } from 'zod';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '../contracts/operation-contract.js';
import {
  DOCTOR_AGENT_FINAL_LINE,
  DOCTOR_PART_STATE_PATTERN,
  DOCTOR_PART_SUBJECT_ID_MAXIMUM_LENGTH,
  DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH,
  DOCTOR_READ_OPERATION,
  doctorRowsByCause,
  renderDoctorPart,
  type DoctorCauseRow,
  type DoctorPart,
  type DoctorPartObservation,
  type DoctorPartSource,
  type DoctorReport,
} from './index.js';

const MAXIMUM_PARTS = 256;

const fits = (value: unknown, maximumLength: number): boolean =>
  typeof value !== 'string' || (value.length > 0 && value.length <= maximumLength);

const checkDaemonObservation = (observation: DoctorPartObservation): void => {
  if (typeof observation.state === 'string' && !DOCTOR_PART_STATE_PATTERN.test(observation.state)) {
    throw new TypeError(
      `doctor cause ${observation.cause} reports a state that is not lowercase letters, digits, _ or -`,
    );
  }
  if (!fits(observation.subjectId, DOCTOR_PART_SUBJECT_ID_MAXIMUM_LENGTH)) {
    throw new TypeError(
      `doctor cause ${observation.cause} reports a subject ID longer than ${DOCTOR_PART_SUBJECT_ID_MAXIMUM_LENGTH} characters or empty`,
    );
  }
  if (!fits(observation.subjectLabel, DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH)) {
    throw new TypeError(
      `doctor cause ${observation.cause} reports a subject label longer than ${DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH} characters or empty`,
    );
  }
};

const nonEmpty = (values: readonly string[]): readonly [string, ...string[]] | undefined => {
  const [first, ...rest] = values;
  return first === undefined ? undefined : [first, ...rest];
};

const partSchema = (rows: readonly DoctorCauseRow[]) => {
  const causesByKind = new Map<string, string[]>();
  for (const row of rows) {
    causesByKind.set(row.partKind, [...(causesByKind.get(row.partKind) ?? []), row.cause]);
  }
  const variants = [...causesByKind].flatMap(([kind, causes]) => {
    const declared = nonEmpty(causes);
    return declared === undefined
      ? []
      : [
          z
            .object({
              kind: z.literal(kind),
              subjectId: z
                .string()
                .min(1)
                .max(DOCTOR_PART_SUBJECT_ID_MAXIMUM_LENGTH)
                .exactOptional(),
              subjectLabel: z
                .string()
                .min(1)
                .max(DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH)
                .exactOptional(),
              state: z.string().regex(DOCTOR_PART_STATE_PATTERN),
              cause: z.enum(declared),
              needsAction: z.boolean(),
              count: z.number().int().nonnegative().exactOptional(),
              ageSeconds: z.number().int().nonnegative().exactOptional(),
              step: z.string().min(1).max(1024).exactOptional(),
            })
            .strict(),
        ];
  });
  return variants.length === 0 ? z.never() : z.union(variants);
};

const reportSchema = (rows: readonly DoctorCauseRow[]) =>
  z.discriminatedUnion('view', [
    z
      .object({
        view: z.literal('human'),
        parts: z.array(partSchema(rows)).max(MAXIMUM_PARTS),
      })
      .strict(),
    z
      .object({
        view: z.literal('agent'),
        parts: z
          .array(partSchema(rows.filter((row) => row.agent.kind !== 'none')))
          .max(MAXIMUM_PARTS),
        finalLine: z.literal(DOCTOR_AGENT_FINAL_LINE),
      })
      .strict(),
  ]);

const doctorReadContract = <Output extends z.ZodType>(output: Output) => ({
  operationId: OperationIdSchema.parse(DOCTOR_READ_OPERATION),
  owner: 'control.doctor',
  contractVersion: 1,
  description: 'Report each part of the installation that can stop work, with its cause and step',
  input: z.object({}).strict(),
  output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'any' as const,
    principalClass: 'verified' as const,
    requiredScopes: [] as string[],
    presence: 'none' as const,
    disclosureProfile: 'doctor.read.view',
    sizeBounds: { inputBytes: 4096, outputBytes: 65536 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
});

const agentSees = (row: DoctorCauseRow, principal: VerifiedPrincipalContext): boolean => {
  switch (row.agent.kind) {
    case 'any':
      return true;
    case 'scope': {
      const { scope } = row.agent;
      return principal.scopes.some((held) => held === scope);
    }
    case 'none':
      return false;
  }
};

export const makeDoctorReadOperation = (input: {
  readonly sources: readonly DoctorPartSource[];
}) => {
  const rows = [...doctorRowsByCause(input.sources.flatMap((source) => source.rows)).values()];
  return defineOperation({
    contract: doctorReadContract(reportSchema(rows)),
    handler: async (_input, context): Promise<DoctorReport> => {
      const principal = VerifiedPrincipalContextSchema.parse(context);
      const view = principal.kind === 'human-session' ? 'human' : 'agent';
      const parts: DoctorPart[] = [];
      for (const source of input.sources) {
        const sourceRows = new Map(source.rows.map((row) => [row.cause, row]));
        for (const observation of await source.read(principal)) {
          const row = sourceRows.get(observation.cause);
          if (row === undefined) {
            throw new TypeError('a doctor part source reported a cause it does not declare');
          }
          checkDaemonObservation(observation);
          if (view === 'agent' && !agentSees(row, principal)) continue;
          parts.push(renderDoctorPart(row, observation, view));
        }
      }
      return view === 'human'
        ? { view, parts }
        : { view, parts, finalLine: DOCTOR_AGENT_FINAL_LINE };
    },
  });
};
