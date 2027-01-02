import { Effect } from 'effect';
import { z } from 'zod';
import { readTrustedTime, trustedWallClockMilliseconds } from '../lifecycle/index.js';
import type { TrustedClockResource } from '../resources/index.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  outcomesAlwaysSucceeded,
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
import { doctorParts } from './parts.js';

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

const viewPartSchemas = (rows: readonly DoctorCauseRow[]) => ({
  human: partSchema(rows),
  agent: partSchema(rows.filter((row) => row.agent.kind !== 'none')),
});

const reportSchema = (parts: ReturnType<typeof viewPartSchemas>) =>
  z.discriminatedUnion('view', [
    z
      .object({
        view: z.literal('human'),
        parts: z.array(parts.human).max(DOCTOR_REPORT_MAXIMUM_PARTS),
      })
      .strict(),
    z
      .object({
        view: z.literal('agent'),
        parts: z.array(parts.agent).max(DOCTOR_REPORT_MAXIMUM_PARTS),
        finalLine: z.literal(DOCTOR_AGENT_FINAL_LINE),
      })
      .strict(),
  ]);

const contractReporting = <Output extends z.ZodType>(output: Output) => ({
  operationId: OperationIdSchema.parse(DOCTOR_READ_OPERATION),
  owner: 'control.doctor',
  contractVersion: 1,
  description: 'Report each part of the installation that can stop work, with its cause and step',
  input: z.object({}).strict(),
  output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesAlwaysSucceeded(),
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

export const doctorReadContract = contractReporting(
  reportSchema(viewPartSchemas(Object.values(doctorParts).flatMap(({ rows }) => rows))),
);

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
  readonly keepOrder: readonly number[];
}

const sourceParts = (
  notShown: DoctorPartSource['notShown'],
  parts: readonly DoctorPart[],
): SourceParts => ({
  notShown,
  parts,
  keepOrder: parts
    .map((part, index) => ({ needsAction: part.needsAction, index }))
    .toSorted(
      (left, right) =>
        Number(right.needsAction) - Number(left.needsAction) || left.index - right.index,
    )
    .map(({ index }) => index),
});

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

interface Omitted {
  readonly count: number;
  readonly needingAction: number;
}

const omittedPart = (
  source: SourceParts,
  kind: string,
  omitted: Omitted,
  view: DoctorReport['view'],
): DoctorPart =>
  notShownPart({
    kind,
    count: omitted.count,
    needsAction: omitted.needingAction > 0,
    step: source.notShown[kind],
    view,
  });

const omittedByKind = (parts: readonly DoctorPart[]): Map<string, Omitted> => {
  const omitted = new Map<string, Omitted>();
  for (const part of parts) {
    const prior = omitted.get(part.kind) ?? { count: 0, needingAction: 0 };
    omitted.set(part.kind, {
      count: prior.count + 1,
      needingAction: prior.needingAction + Number(part.needsAction),
    });
  }
  return omitted;
};

const withinBudget = (
  source: SourceParts,
  budget: number,
  view: DoctorReport['view'],
): readonly DoctorPart[] => {
  if (source.parts.length <= budget) return source.parts;
  const kept = new Set(source.keepOrder.slice(0, budget));
  const omitted = omittedByKind(source.parts.filter((_part, index) => !kept.has(index)));
  return [
    ...source.parts.filter((_part, index) => kept.has(index)),
    ...[...omitted].map(([kind, entry]) => omittedPart(source, kind, entry, view)),
  ];
};

const reportOf = (view: DoctorReport['view'], parts: readonly DoctorPart[]): DoctorReport =>
  view === 'human' ? { view, parts } : { view, parts, finalLine: DOCTOR_AGENT_FINAL_LINE };

const reportBytes = new TextEncoder();

const encodedLength = (value: unknown): number => reportBytes.encode(JSON.stringify(value)).length;

interface Footprint {
  readonly parts: number;
  readonly bytes: number;
}

const footprintsByBudget = (
  source: SourceParts,
  view: DoctorReport['view'],
): readonly Footprint[] => {
  const omitted = omittedByKind(source.parts);
  const summaryBytes = new Map(
    [...omitted].map(([kind, entry]) => [
      kind,
      encodedLength(omittedPart(source, kind, entry, view)),
    ]),
  );
  const total = (keptParts: number, keptBytes: number): Footprint => ({
    parts: keptParts + summaryBytes.size,
    bytes: keptBytes + [...summaryBytes.values()].reduce((sum, bytes) => sum + bytes, 0),
  });
  const footprints = [total(0, 0)];
  let keptBytes = 0;
  for (const [position, index] of source.keepOrder.entries()) {
    const part = source.parts[index];
    if (part === undefined) continue;
    keptBytes += encodedLength(part);
    const prior = omitted.get(part.kind) ?? { count: 0, needingAction: 0 };
    const remaining = {
      count: prior.count - 1,
      needingAction: prior.needingAction - Number(part.needsAction),
    };
    if (remaining.count === 0) {
      omitted.delete(part.kind);
      summaryBytes.delete(part.kind);
    } else {
      omitted.set(part.kind, remaining);
      summaryBytes.set(part.kind, encodedLength(omittedPart(source, part.kind, remaining, view)));
    }
    footprints[position + 1] = total(position + 1, keptBytes);
  }
  return footprints;
};

const largestFittingBudget = (
  view: DoctorReport['view'],
  sources: readonly SourceParts[],
  below: number,
): number | undefined => {
  const emptyReportBytes = encodedLength(reportOf(view, []));
  const footprints = sources.map((source) => footprintsByBudget(source, view));
  for (let budget = below - 1; budget >= 1; budget -= 1) {
    const atBudget = footprints.map(
      (byBudget) => byBudget[Math.min(budget, byBudget.length - 1)] ?? { parts: 0, bytes: 0 },
    );
    const parts = atBudget.reduce((sum, footprint) => sum + footprint.parts, 0);
    const bytes =
      emptyReportBytes +
      atBudget.reduce((sum, footprint) => sum + footprint.bytes, 0) +
      Math.max(0, parts - 1);
    if (parts <= DOCTOR_REPORT_MAXIMUM_PARTS && bytes <= DOCTOR_REPORT_MAXIMUM_BYTES) {
      return budget;
    }
  }
  return undefined;
};

const fitsReport = (report: DoctorReport): boolean =>
  report.parts.length <= DOCTOR_REPORT_MAXIMUM_PARTS &&
  encodedLength(report) <= DOCTOR_REPORT_MAXIMUM_BYTES;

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
  const budget = largestFittingBudget(view, sources, largest);
  if (budget === undefined) {
    throw new RangeError('doctor parts do not fit the report even at one part per source');
  }
  return atBudget(budget);
};

export const makeDoctorReadOperation = (input: {
  readonly clock: TrustedClockResource;
  readonly sources: readonly DoctorPartSource[];
}) => {
  const rows = [...doctorRowsByCause(input.sources.flatMap((source) => source.rows)).values()];
  checkNotShownDeclarations(input.sources);
  const visiblePart = viewPartSchemas(rows);
  return defineOperation({
    contract: contractReporting(reportSchema(visiblePart)),
    handler: async (_input, context): Promise<DoctorReport> => {
      const principal = VerifiedPrincipalContextSchema.parse(context);
      const view = principal.kind === 'human-session' ? 'human' : 'agent';
      const time = await Effect.runPromise(readTrustedTime(input.clock));
      const nowMilliseconds = trustedWallClockMilliseconds(time);
      const sources: SourceParts[] = [];
      for (const source of input.sources) {
        const sourceRows = new Map(source.rows.map((row) => [row.cause, row]));
        const parts: DoctorPart[] = [];
        for (const observation of await source.read(principal, time, nowMilliseconds)) {
          const row = sourceRows.get(observation.cause);
          if (row === undefined) {
            throw new TypeError('a doctor part source reported a cause it does not declare');
          }
          checkDaemonObservation(observation);
          if (view === 'agent' && !agentSees(row, principal)) continue;
          parts.push(renderDoctorPart(row, observation, view));
        }
        sources.push(sourceParts(source.notShown, parts));
      }
      const visible = sources.flatMap((source) => source.parts);
      if (visible.some((part) => !visiblePart[view].safeParse(part).success)) {
        return reportOf(view, visible);
      }
      return budgetedReport(view, sources);
    },
  });
};
