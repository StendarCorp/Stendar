export interface StoppedAnswer {
  readonly scopeKey: string;
  readonly recordedAt?: string;
  readonly cancelledActionCount: number | null;
  readonly replayed: boolean;
}

export interface NewStopNeededAnswer {
  readonly scopeKey: string;
  readonly reason: 'lifted' | 'unreadable' | 'unconfirmed';
}

const covered = (scopeKey: string): string =>
  scopeKey === 'global' ? 'everything' : `scope ${scopeKey}`;

const cancelledBy = ({ cancelledActionCount, replayed }: StoppedAnswer): string => {
  if (replayed) return 'Sending the same request again changed nothing.';
  switch (cancelledActionCount) {
    case null:
      return 'Some of those actions may still be listed as waiting.';
    case 0:
      return 'This request cancelled no waiting action.';
    case 1:
      return 'This request cancelled 1 waiting action.';
    default:
      return `This request cancelled ${String(cancelledActionCount)} waiting actions.`;
  }
};

export const stoppedText = (stop: StoppedAnswer): string => {
  const when = stop.recordedAt === undefined ? '' : ` at ${stop.recordedAt}`;
  return `Stendar recorded the stop of ${covered(stop.scopeKey)}${when}. Nothing it covers can start until someone lifts it, and an action accepted before it never starts, even after that. ${cancelledBy(stop)}`;
};

export const newStopNeededText = ({ scopeKey, reason }: NewStopNeededAnswer): string => {
  switch (reason) {
    case 'lifted':
      return `Someone lifted the stop of ${covered(scopeKey)} that this request recorded, so new actions can start there. An action accepted before that stop never starts.`;
    case 'unreadable':
      return `Stendar cannot read whether ${covered(scopeKey)} is stopped, so nothing starts there. This request recorded no new stop.`;
    case 'unconfirmed':
      return `Stendar recorded the stop of ${covered(scopeKey)}, but cannot confirm that it is still in force.`;
  }
};

export const REUSED_STOP_KEY_TEXT =
  'The key of this request already belongs to a stop of another scope. Nothing new was stopped.';
