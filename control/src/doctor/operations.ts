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
  DOCTOR_NOT_SHOWN_CAUSE,
  DOCTOR_PART_STATE_PATTERN,
  DOCTOR_PART_SUBJECT_ID_MAXIMUM_LENGTH,
  DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH,
  DOCTOR_READ_OPERATION,
  DOCTOR_REPORT_MAXIMUM_BYTES,
  DOCTOR_REPORT_MAXIMUM_PARTS,
  doctorRowsByCause,
  renderDoctorPart,
  type DoctorCauseRow,
  type DoctorPart,
  type DoctorPartObservation,
  type DoctorPartSource,
  type DoctorReport,
} from './index.js';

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
              cause: z.enum([DOCTOR_NOT_SHOWN_CAUSE, ...declared]),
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
        parts: z.array(partSchema(rows)).max(DOCTOR_REPORT_MAXIMUM_PARTS),
      })
      .strict(),
    z
      .object({
        view: z.literal('agent'),
        parts: z
          .array(partSchema(rows.filter((row) => row.agent.kind !== 'none')))
          .max(DOCTOR_REPORT_MAXIMUM_PARTS),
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
    sizeBounds: { inputBytes: 4096, outputBytes: DOCTOR_REPORT_MAXIMUM_BYTES },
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

interface SourceParts {
  readonly notShown: DoctorPartSource['notShown'];
  readonly parts: readonly DoctorPart[];
}

const checkNotShownDeclarations = (sources: readonly DoctorPartSource[]): void => {
  for (const source of sources) {
    const kinds = new Set(source.rows.map((row) => row.partKind));
    const declared = Object.keys(source.notShown);
    const missing = [...kinds].filter((kind) => !Object.hasOwn(source.notShown, kind));
    const extra = declared.filter((kind) => !kinds.has(kind));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `a doctor part source must declare the not-shown step of exactly its own part kinds: missing ${missing.join(', ') || 'none'}, extra ${extra.join(', ') || 'none'}`,
      );
    }
  }
};

const notShownPart = (input: {
  readonly kind: string;
  readonly count: number;
  readonly needsAction: boolean;
  readonly step: DoctorPartSource['notShown'][string] | undefined;
  readonly view: DoctorReport['view'];
}): DoctorPart =>
  renderDoctorPart(
    {
      partKind: input.kind,
      cause: DOCTOR_NOT_SHOWN_CAUSE,
      needsAction: input.needsAction,
      step: input.step ?? null,
      agent: { kind: 'any' },
    },
    { cause: DOCTOR_NOT_SHOWN_CAUSE, state: DOCTOR_NOT_SHOWN_CAUSE, count: input.count },
    input.view,
  );

const withinBudget = (
  source: SourceParts,
  budget: number,
  view: DoctorReport['view'],
): readonly DoctorPart[] => {
  if (source.parts.length <= budget) return source.parts;
  const kept = new Set(
    source.parts
      .map((part, index) => ({ needsAction: part.needsAction, index }))
      .toSorted(
        (left, right) =>
          Number(right.needsAction) - Number(left.needsAction) || left.index - right.index,
      )
      .slice(0, budget)
      .map(({ index }) => index),
  );
  const omitted = new Map<string, { readonly count: number; readonly needsAction: boolean }>();
  for (const [index, part] of source.parts.entries()) {
    if (kept.has(index)) continue;
    const prior = omitted.get(part.kind) ?? { count: 0, needsAction: false };
    omitted.set(part.kind, {
      count: prior.count + 1,
      needsAction: prior.needsAction || part.needsAction,
    });
  }
  return [
    ...source.parts.filter((_part, index) => kept.has(index)),
    ...[...omitted].map(([kind, { count, needsAction }]) =>
      notShownPart({ kind, count, needsAction, step: source.notShown[kind], view }),
    ),
  ];
};

const reportOf = (view: DoctorReport['view'], parts: readonly DoctorPart[]): DoctorReport =>
  view === 'human' ? { view, parts } : { view, parts, finalLine: DOCTOR_AGENT_FINAL_LINE };

const reportBytes = new TextEncoder();

const fitsReport = (report: DoctorReport): boolean =>
  report.parts.length <= DOCTOR_REPORT_MAXIMUM_PARTS &&
  reportBytes.encode(JSON.stringify(report)).length <= DOCTOR_REPORT_MAXIMUM_BYTES;

const budgetedReport = (
  view: DoctorReport['view'],
  sources: readonly SourceParts[],
): DoctorReport => {
  const atBudget = (budget: number): DoctorReport =>
    reportOf(
      view,
      sources.flatMap((source) => withinBudget(source, budget, view)),
    );
  const largest = Math.max(0, ...sources.map((source) => source.parts.length));
  const whole = atBudget(largest);
  if (fitsReport(whole)) return whole;
  if (!fitsReport(atBudget(1))) {
    throw new RangeError('doctor parts do not fit the report even at one part per source');
  }
  let fitting = 1;
  let tooLarge = largest;
  while (tooLarge - fitting > 1) {
    const middle = Math.floor((fitting + tooLarge) / 2);
    if (fitsReport(atBudget(middle))) fitting = middle;
    else tooLarge = middle;
  }
  return atBudget(fitting);
};

export const makeDoctorReadOperation = (input: {
  readonly sources: readonly DoctorPartSource[];
}) => {
  const rows = [...doctorRowsByCause(input.sources.flatMap((source) => source.rows)).values()];
  checkNotShownDeclarations(input.sources);
  return defineOperation({
    contract: doctorReadContract(reportSchema(rows)),
    handler: async (_input, context): Promise<DoctorReport> => {
      const principal = VerifiedPrincipalContextSchema.parse(context);
      const view = principal.kind === 'human-session' ? 'human' : 'agent';
      const sources: SourceParts[] = [];
      for (const source of input.sources) {
        const sourceRows = new Map(source.rows.map((row) => [row.cause, row]));
        const parts: DoctorPart[] = [];
        for (const observation of await source.read(principal)) {
          const row = sourceRows.get(observation.cause);
          if (row === undefined) {
            throw new TypeError('a doctor part source reported a cause it does not declare');
          }
          checkDaemonObservation(observation);
          if (view === 'agent' && !agentSees(row, principal)) continue;
          parts.push(renderDoctorPart(row, observation, view));
        }
        sources.push({ notShown: source.notShown, parts });
      }
      return budgetedReport(view, sources);
    },
  });
};
