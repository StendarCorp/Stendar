interface AnsweredStop {
  readonly scopeKey: string;
  readonly recordedAt?: string;
}

export interface StoppedAnswer extends AnsweredStop {
  readonly cancelledActionCount: number | null;
  readonly replayed: boolean;
}

export interface NewStopNeededAnswer extends AnsweredStop {
  readonly reason: 'lifted' | 'unreadable';
}

export interface HeldWorkCounts {
  readonly waitingActionCount: number;
  readonly unreadableActionCount: number;
  readonly unplacedActionCount: number;
}

const covered = (scopeKey: string): string =>
  scopeKey === 'global' ? 'everything' : `scope ${scopeKey}`;

const actions = (count: number): string => (count === 1 ? '1 action' : `${String(count)} actions`);

const cancelledBy = ({ cancelledActionCount, replayed }: StoppedAnswer): string => {
  if (replayed) return 'Sending it again cancelled nothing, and some actions may still wait.';
  if (cancelledActionCount === null) {
    return 'The number of actions it cancelled is unknown, and some may still wait.';
  }
  return cancelledActionCount === 0
    ? 'It had nothing to cancel.'
    : `It cancelled ${actions(cancelledActionCount)}.`;
};

export const stoppedText = (stop: StoppedAnswer): string => {
  const when = stop.recordedAt === undefined ? '' : ` at ${stop.recordedAt}`;
  return `Stendar recorded the stop of ${covered(stop.scopeKey)}${when}. It holds until someone lifts it, and no waiting action it covers can start while it holds. ${cancelledBy(stop)}`;
};

export const newStopNeededText = ({ scopeKey, reason }: NewStopNeededAnswer): string => {
  switch (reason) {
    case 'lifted':
      return `Someone lifted the stop of ${covered(scopeKey)} that this request recorded. This request holds nothing now.`;
    case 'unreadable':
      return `Stendar cannot read the stop of ${covered(scopeKey)} that this request recorded, so it cannot tell whether that stop still holds. Nothing new was stopped.`;
  }
};

export const REUSED_STOP_KEY_TEXT =
  'The key of this request already belongs to a stop of another scope. Nothing new was stopped.';

export const NEW_STOP_REACH_TEXT = 'A new stop cancels the waiting actions that Stendar can read.';

export const heldWorkTexts = {
  waiting: (count: number): string =>
    `${actions(count)} still ${count === 1 ? 'waits' : 'wait'} and could start after a resume. Each can be cancelled by itself, or by a new stop.`,
  unreadable: (count: number): string =>
    `${actions(count)} ${count === 1 ? 'waits' : 'wait'} with a stored record that Stendar cannot read. No command cancels ${count === 1 ? 'it' : 'them'} until what is stored is repaired.`,
  unplaced: (count: number): string =>
    `Stendar cannot tell whether ${actions(count)} that ${count === 1 ? 'waits belongs' : 'wait belong'} to this scope. While the record of an action can be read, cancelling it by itself ends it, and so does a stop of everything.`,
};

export const heldWorkText = (held: HeldWorkCounts): readonly string[] => [
  ...(held.waitingActionCount === 0 ? [] : [heldWorkTexts.waiting(held.waitingActionCount)]),
  ...(held.unreadableActionCount === 0
    ? []
    : [heldWorkTexts.unreadable(held.unreadableActionCount)]),
  ...(held.unplacedActionCount === 0 ? [] : [heldWorkTexts.unplaced(held.unplacedActionCount)]),
];
