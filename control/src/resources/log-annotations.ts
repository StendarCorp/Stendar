import { Effect } from 'effect';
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

export const sweepLog = <const Sweep extends string>(
  sweeps: readonly [Sweep, ...Sweep[]],
): SweepLog<Sweep> => ({ sweeps, annotate: annotatedWith });
