export type Place = 'inside' | 'outside' | 'unknown';

export type StopScope =
  | { readonly kind: 'global' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'connector'; readonly bindingId: string }
  | { readonly kind: 'self'; readonly principalKind: string; readonly principalId: string };

export interface StoredAction {
  readonly id: unknown;
  readonly state: unknown;
  readonly workspaceId: unknown;
  readonly principalKind: unknown;
  readonly principalId: unknown;
  readonly connector: unknown;
  readonly isDamaged: boolean;
  readonly isPlanDamaged: boolean;
}

export type DamagedPart =
  | 'an action'
  | 'who may act'
  | 'the end of the audit log'
  | 'the order of the audit log'
  | 'the stop'
  | 'the audit record of the stop'
  | 'the lifted stop'
  | 'the audit record of the lifted stop'
  | 'the resume'
  | 'the audit record of the resume'
  | 'something else';

export const FLOWS = [
  'a new stop',
  'another stop',
  'the same stop again',
  'the lifted stop again',
  'the key of the stop for another scope',
  'a resume',
  'a new stop and then a resume',
] as const;

export type Flow = (typeof FLOWS)[number];

export type Answer =
  | { readonly kind: 'failed' | 'forbidden' | 'unknown' | 'rejected' | 'resumed' | 'not_stopped' }
  | {
      readonly kind: 'stopped';
      readonly replayed: boolean;
      readonly restrictionId: string;
      readonly cancelled: readonly string[] | null;
    }
  | { readonly kind: 'needs_new_stop'; readonly reason: 'lifted' | 'unreadable' }
  | {
      readonly kind: 'work_waiting';
      readonly waiting: readonly string[];
      readonly unreadable: readonly string[];
      readonly unreadableCount: number;
      readonly unplacedCount: number;
    };

const SETTLED_STATES = [
  'executing',
  'succeeded',
  'partially_succeeded',
  'failed',
  'denied',
  'cancelled',
  'reconciliation_required',
  'plan_stale',
];

const USER_KINDS = ['human', 'agent', 'automation'];

const isLegible = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.:-]+$/u.test(value);

const isActionId = (value: unknown): boolean =>
  typeof value === 'string' && /^act_[0-9a-f]{32}$/u.test(value);

const userKind = (value: unknown): unknown =>
  typeof value === 'string' && USER_KINDS.includes(value) ? value : null;

const isWaiting = ({ state }: StoredAction): boolean =>
  !(typeof state === 'string' && SETTLED_STATES.includes(state));

const placeBy = (facts: readonly (readonly [wanted: string, stored: unknown])[]): Place => {
  if (facts.some(([wanted, stored]) => isLegible(stored) && stored !== wanted)) return 'outside';
  return facts.every(([, stored]) => isLegible(stored)) ? 'inside' : 'unknown';
};

export const placesUnder = (scope: StopScope, action: StoredAction): readonly Place[] => {
  switch (scope.kind) {
    case 'global':
      return ['inside'];
    case 'workspace':
      return [placeBy([[scope.workspaceId, action.workspaceId]])];
    case 'self':
      return [
        placeBy([
          [scope.principalKind, userKind(action.principalKind)],
          [scope.principalId, action.principalId],
        ]),
      ];
    case 'connector': {
      const place = placeBy([[scope.bindingId, action.connector]]);
      return action.isPlanDamaged ? [place, 'unknown'] : [place];
    }
  }
};

interface DamagedAction {
  readonly id: unknown;
  readonly places: readonly Place[];
}

interface HeldActions {
  readonly certain: readonly string[];
  readonly damaged: readonly DamagedAction[];
}

const isOnly = ({ places }: DamagedAction, place: Place): boolean =>
  places.every((possible) => possible === place);

const heldUnder = (scope: StopScope, actions: readonly StoredAction[]): HeldActions => {
  const waiting = actions.filter(isWaiting);
  return {
    certain: waiting
      .filter((action) => !action.isDamaged && placesUnder(scope, action).includes('inside'))
      .map(({ id }) => String(id))
      .toSorted(),
    damaged: waiting
      .filter(({ isDamaged }) => isDamaged)
      .map((action) => ({ id: action.id, places: placesUnder(scope, action) })),
  };
};

type RightKind =
  | Answer['kind']
  | 'recorded'
  | 'repeated'
  | 'needs_new_stop: lifted'
  | 'needs_new_stop: unreadable';

const kindOf = (answer: Answer): RightKind => {
  if (answer.kind === 'stopped') return answer.replayed ? 'repeated' : 'recorded';
  return answer.kind === 'needs_new_stop' ? `needs_new_stop: ${answer.reason}` : answer.kind;
};

const HOLDS_WHEN_DAMAGED: readonly DamagedPart[] = [
  'the lifted stop',
  'the resume',
  'the audit record of the resume',
  'the order of the audit log',
];

const unreadableWhen = (
  part: DamagedPart,
  stop: 'the stop' | 'the lifted stop',
): readonly RightKind[] =>
  part === stop || part === `the audit record of ${stop}` ? ['needs_new_stop: unreadable'] : [];

const refusals = (part: DamagedPart): readonly RightKind[] =>
  part === 'who may act' ? ['forbidden', 'unknown', 'failed'] : [];

const writeFailures = (part: DamagedPart): readonly RightKind[] =>
  part === 'the end of the audit log' || part === 'the order of the audit log' ? ['failed'] : [];

const rightKinds = (flow: Flow, part: DamagedPart): readonly RightKind[] => {
  switch (flow) {
    case 'a new stop':
    case 'another stop':
      return ['recorded', ...refusals(part), ...writeFailures(part)];
    case 'the same stop again':
      return ['repeated', ...unreadableWhen(part, 'the stop'), ...refusals(part)];
    case 'the lifted stop again':
      return [
        'needs_new_stop: lifted',
        ...unreadableWhen(part, 'the lifted stop'),
        ...(HOLDS_WHEN_DAMAGED.includes(part) ? (['repeated'] as const) : []),
        ...refusals(part),
      ];
    case 'the key of the stop for another scope':
      return ['rejected', ...unreadableWhen(part, 'the stop'), ...refusals(part)];
    case 'a resume':
    case 'a new stop and then a resume':
      return ['resumed', 'work_waiting', ...refusals(part), ...writeFailures(part)];
  }
};

const sameIds = (left: readonly string[], right: readonly string[]): boolean =>
  JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());

const heldProblems = (
  answer: Extract<Answer, { readonly kind: 'work_waiting' }>,
  { certain, damaged }: HeldActions,
): readonly string[] => {
  const others = [...answer.waiting, ...answer.unreadable].filter((id) => !certain.includes(id));
  const unnamed = answer.unreadableCount - answer.unreadable.length;
  const isNamed = ({ id }: DamagedAction) => others.includes(String(id));
  const rest = damaged.filter((action) => !isNamed(action));
  const mayBeInside = rest.filter(({ places }) => places.includes('inside'));
  const mustBeInside = mayBeInside.filter((action) => isOnly(action, 'inside'));
  const mustBeUnplaced = rest.filter((action) => isOnly(action, 'unknown'));
  const mayBeUnplaced = rest.filter(({ places }) => places.includes('unknown'));
  const nameable = damaged.filter(({ places }) => places.includes('inside'));
  return [
    ...(certain.every((id) => answer.waiting.includes(id))
      ? []
      : ['does not name an action that waits']),
    ...(others.every((id) => nameable.some((action) => action.id === id))
      ? []
      : [`names an action outside its scope: ${others.join()}`]),
    ...(mustBeInside.every(({ id }) => !isActionId(id)) &&
    unnamed >= mustBeInside.length &&
    unnamed <= mayBeInside.filter(({ id }) => !isActionId(id)).length
      ? []
      : ['does not count an action of its scope that cannot be read']),
    ...(answer.unplacedCount >= mustBeUnplaced.length &&
    answer.unplacedCount <= mayBeUnplaced.length
      ? []
      : [`counts ${String(answer.unplacedCount)} actions that it cannot place`]),
  ];
};

export interface Case {
  readonly flow: Flow;
  readonly part: DamagedPart;
  readonly scope: StopScope;
  readonly before: readonly StoredAction[];
  readonly after: readonly StoredAction[];
  readonly stopId: string;
  readonly endedByNewStop: readonly string[];
}

export const answerProblems = (answer: Answer, facts: Case): readonly string[] => {
  const { flow, part, scope, before, after, stopId, endedByNewStop } = facts;
  const right = rightKinds(flow, part);
  const kind = kindOf(answer);
  if (!right.includes(kind)) return [`answers ${kind}, not ${right.join(' or ')}`];
  switch (answer.kind) {
    case 'stopped': {
      if (answer.replayed) {
        return [
          ...(answer.cancelled === null ? [] : ['a repeat gives a number']),
          ...(flow === 'the same stop again' && answer.restrictionId !== stopId
            ? ['a repeat names another stop']
            : []),
        ];
      }
      const held = heldUnder(scope, before);
      const ended = before
        .filter(isWaiting)
        .filter(({ id }) => {
          const now = after.find((action) => action.id === id);
          return now !== undefined && !isWaiting(now);
        })
        .map(({ id }) => String(id));
      const endedDamaged = held.damaged.filter(({ id }) => ended.includes(String(id)));
      const left = held.damaged.filter((action) => !endedDamaged.includes(action));
      const isUnsure = left.some(({ places }) => !places.includes('outside'));
      const mayBeUnsure = left.some((action) => !isOnly(action, 'outside'));
      const wanted = [...held.certain, ...endedDamaged.map(({ id }) => String(id))];
      const number = isUnsure ? null : wanted;
      if (part === 'the end of the audit log' && ended.length === 0 && wanted.length > 0) {
        return answer.cancelled === null ? [] : ['gives a number without an audit log'];
      }
      const mayBeUncounted =
        mayBeUnsure || part === 'the end of the audit log' || part === 'the order of the audit log';
      return [
        ...(sameIds(ended, wanted) ? [] : [`ended ${ended.join()}, not ${wanted.join()}`]),
        ...(endedDamaged.every(({ places }) => places.includes('inside'))
          ? []
          : ['ended an action outside its scope']),
        ...(sameIds(endedByNewStop, wanted) ? [] : ['the audit log names other actions']),
        ...((answer.cancelled === null && mayBeUncounted) ||
        JSON.stringify(answer.cancelled?.toSorted() ?? null) ===
          JSON.stringify(number?.toSorted() ?? null)
          ? []
          : [`says that it cancelled ${String(answer.cancelled)}, not ${String(number)}`]),
      ];
    }
    case 'work_waiting': {
      const held = heldUnder(scope, after);
      return [
        ...heldProblems(answer, held),
        ...(flow === 'a new stop and then a resume' &&
        held.certain.length > 0 &&
        refusals(part).length === 0 &&
        writeFailures(part).length === 0
          ? ['a new stop left an action that can be read']
          : []),
        ...(held.certain.length === 0 && held.damaged.every((action) => isOnly(action, 'outside'))
          ? ['holds the resume with nothing in its scope']
          : []),
      ];
    }
    case 'resumed': {
      const held = heldUnder(scope, after);
      const isHeld =
        held.certain.length > 0 || held.damaged.some(({ places }) => !places.includes('outside'));
      return isHeld ? ['resumed while an action of its scope waits'] : [];
    }
    case 'needs_new_stop':
    case 'rejected':
    case 'forbidden':
    case 'unknown':
    case 'failed':
    case 'not_stopped':
      return [];
  }
};

export const storesNothing = (flow: Flow, answer: Answer): boolean =>
  !(answer.kind === 'stopped' && !answer.replayed) &&
  answer.kind !== 'resumed' &&
  flow !== 'a new stop and then a resume';
