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

export const annotateLog = <Sweep extends string = never>(
  annotations: LogAnnotations<NoInfer<Sweep>>,
) => Effect.annotateLogs({ ...annotations });
