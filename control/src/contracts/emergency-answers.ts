export interface StoppedAnswer {
  readonly scopeKey: string;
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

export const stoppedText = (stop: StoppedAnswer): string =>
  `Stendar recorded the stop of ${covered(stop.scopeKey)}. Nothing it covers can start until someone lifts it, and what already waited there never starts, even after that. ${cancelledBy(stop)}`;

export const newStopNeededText = ({ scopeKey, reason }: NewStopNeededAnswer): string => {
  switch (reason) {
    case 'lifted':
      return `Someone lifted the stop of ${covered(scopeKey)} that this request recorded.`;
    case 'unreadable':
      return `Stendar cannot read whether ${covered(scopeKey)} is stopped, so nothing starts there. This request recorded no new stop.`;
    case 'unconfirmed':
      return `Stendar recorded the stop of ${covered(scopeKey)}, but cannot confirm that it is still in force.`;
  }
};

export const REUSED_STOP_KEY_TEXT =
  'The key of this request already belongs to a stop of another scope. Nothing new was stopped.';

export const HELD_ACTION_TEXT =
  'An emergency stop holds this action, so it never starts, even after someone lifts the stop. Propose it again after that if you still want it.';
