import type { ClientProtocolError } from '@stendar/client-protocol';
import type {
  DisclosureFailure,
  InvocationRejected,
} from '@stendar/control/contracts/domain-envelopes';
import type { AnsweredOperation } from './answered.js';
import type { Blocked } from './descriptions.js';
import type { AnyContract } from './operation.js';

export type Answered<Contract extends AnyContract> = AnsweredOperation<Contract>;

export interface VersionGap {
  readonly operationId: string;
  readonly daemonVersion: number;
  readonly clientVersion: number;
  readonly older: 'daemon' | 'client' | 'undetermined';
}

export type AnswerFault =
  | { readonly kind: 'lost'; readonly cause: unknown }
  | { readonly kind: 'withheld'; readonly rejection: InvocationRejected | DisclosureFailure }
  | { readonly kind: 'answers-another-request'; readonly answeredRequestId: string }
  | { readonly kind: 'answers-something-else'; readonly cause?: unknown }
  | { readonly kind: 'breaks-contract'; readonly cause: unknown }
  | { readonly kind: 'versions-differ'; readonly gap: VersionGap }
  | { readonly kind: 'operation-unknown-to-client' };

export type NotSentBecause =
  | { readonly kind: 'lookup-failed'; readonly cause: unknown }
  | { readonly kind: 'transport'; readonly cause: unknown }
  | { readonly kind: 'preparation-failed'; readonly cause: unknown }
  | { readonly kind: 'versions-differ'; readonly gap: VersionGap };

interface Asked {
  readonly operationId: string;
  readonly requestId: string;
}

export type StoppedBeforeSend =
  | (Asked & {
      readonly kind: 'unavailable';
      readonly described?: Blocked;
    })
  | (Asked & { readonly kind: 'not-sent'; readonly because: NotSentBecause });

type Unchanged<Contract extends AnyContract> =
  | (Asked & { readonly kind: 'refused'; readonly answer: Answered<Contract> })
  | (Asked & { readonly kind: 'denied'; readonly refusal: ClientProtocolError })
  | StoppedBeforeSend;

type Succeeded<Contract extends AnyContract> = Asked & {
  readonly kind: 'succeeded';
  readonly answer: Answered<Contract>;
};

export type ReadResult<Contract extends AnyContract> =
  | Succeeded<Contract>
  | Unchanged<Contract>
  | (Asked & {
      readonly kind: 'rejected';
      readonly rejection: InvocationRejected | DisclosureFailure;
    })
  | (Asked & { readonly kind: 'unreadable'; readonly fault: AnswerFault });

export interface SentChange extends Asked {
  readonly idempotencyKey?: string;
  readonly recoverable: boolean;
}

export type OutcomeUnknown = SentChange & {
  readonly kind: 'outcome-unknown';
  readonly fault: AnswerFault;
};

export type ChangeResult<Contract extends AnyContract> =
  | Succeeded<Contract>
  | Unchanged<Contract>
  | (Asked & { readonly kind: 'rejected'; readonly rejection: InvocationRejected })
  | OutcomeUnknown;
