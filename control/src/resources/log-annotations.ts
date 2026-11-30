import { Effect } from 'effect';
import type { z } from 'zod';
import type { DisclosureDiagnostic } from '../contracts/domain-envelopes.js';
import type { LogErrorTag } from './log-error-tags.js';

export const DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION = 'stendar.disclosureDiagnostic';

export interface LogAnnotations<Sweep extends string = never> {
  readonly actionId?: string;
  readonly cancellationRequestId?: string;
  readonly connectionId?: string;
  readonly secretEffectId?: string;
  readonly channelId?: string;
  readonly requestId?: string;
  readonly error?: LogErrorTag;
  readonly sweep?: Sweep;
  readonly [DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION]?: DisclosureDiagnostic;
}

type Annotated = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

const annotatedWith = (annotations: LogAnnotations<string>): Annotated =>
  Effect.annotateLogs({ ...annotations });

export const annotateLog = (annotations: LogAnnotations): Annotated => annotatedWith(annotations);

export interface SweepLog<Sweep extends string> {
  readonly sweeps: readonly [Sweep, ...Sweep[]];
  readonly annotate: (annotations: LogAnnotations<Sweep>) => Annotated;
}

const sweepLog = <const Sweep extends string>(
  sweeps: readonly [Sweep, ...Sweep[]],
): SweepLog<Sweep> => ({ sweeps, annotate: annotatedWith });

export const SWEEP_LOGS = {
  connectionsFiber: sweepLog(['enrollment_requests', 'enrollment_claims', 'secret_effects']),
  messagingDelivery: sweepLog(['secret_effects']),
} as const;

type RegisteredSweep = (typeof SWEEP_LOGS)[keyof typeof SWEEP_LOGS]['sweeps'][number];

export const REGISTERED_SWEEPS: readonly RegisteredSweep[] = Object.values(SWEEP_LOGS).flatMap(
  (log) => log.sweeps,
);

type ForwardedLogAnnotation = Exclude<
  keyof LogAnnotations,
  typeof DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION
>;

type ClosedValueSchema<Schema> = Schema extends z.ZodType
  ? string extends z.output<Schema>
    ? never
    : Schema
  : never;

export const forwardedLogAnnotationSchemas = <
  Schemas extends Readonly<Record<ForwardedLogAnnotation, z.ZodType<string>>>,
>(
  schemas: Schemas & { readonly [Key in keyof Schemas]: ClosedValueSchema<Schemas[Key]> },
): Schemas => schemas;
