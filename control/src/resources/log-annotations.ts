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
  readonly referenceId?: string;
  readonly requestId?: string;
  readonly error?: LogErrorTag;
  readonly sweep?: Sweep;
  readonly [DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION]?: DisclosureDiagnostic;
}

export type HeldLogAnnotations = Omit<LogAnnotations, 'error'> & {
  readonly error?: never;
};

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

const FORWARDED_IDENTIFIER_PATTERN = /^[a-z]{3}_[0-9a-f]{32}$/u;

export type ReadLogAnnotation<Value extends string> =
  | { readonly kind: 'forwarded'; readonly value: Value }
  | { readonly kind: 'withheld' };

const closedByThisModule: unique symbol = Symbol('closedLogAnnotation');

export interface ClosedLogAnnotation<Value extends string> {
  readonly [closedByThisModule]: true;
  readonly read: (value: unknown) => ReadLogAnnotation<Value>;
}

const withheld = { kind: 'withheld' } as const;

const readsThisModuleClosed = new WeakSet<ClosedLogAnnotation<string>['read']>();

const closedBy = <Value extends string>(
  read: ClosedLogAnnotation<Value>['read'],
): ClosedLogAnnotation<Value> => {
  readsThisModuleClosed.add(read);
  return { [closedByThisModule]: true, read };
};

export const listedLogAnnotation = <const Value extends string>(
  values: readonly Value[],
): ClosedLogAnnotation<Value> => {
  const listed = new Map<unknown, Value>(values.map((value) => [value, value]));
  return closedBy((candidate) => {
    const value = listed.get(candidate);
    return value === undefined ? withheld : { kind: 'forwarded', value };
  });
};

export const identifierLogAnnotation = <Value extends string>(
  schema: z.ZodType<Value>,
): ClosedLogAnnotation<Value> =>
  closedBy((candidate) => {
    if (typeof candidate !== 'string' || !FORWARDED_IDENTIFIER_PATTERN.test(candidate)) {
      return withheld;
    }
    const parsed = schema.safeParse(candidate);
    return parsed.success && parsed.data === candidate
      ? { kind: 'forwarded', value: parsed.data }
      : withheld;
  });

export const closedLogAnnotations = <
  Annotations extends Readonly<Record<ForwardedLogAnnotation, ClosedLogAnnotation<string>>>,
>(
  annotations: Annotations,
): Annotations => {
  for (const [annotation, closed] of Object.entries(annotations)) {
    if (!readsThisModuleClosed.has(closed.read)) {
      throw new Error(
        `The ${annotation} log annotation reads its value with a function this module did not close. A daemon log line forwards only values that listedLogAnnotation or identifierLogAnnotation accept, so build it with one of those and do not rebuild or spread the result.`,
      );
    }
  }
  return annotations;
};
