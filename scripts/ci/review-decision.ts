type Recorded = {
  pullRequest: number;
  base: string;
  head: string;
  prRun: number;
  round: number;
  goAhead?: string;
};

type Origin =
  | { reviewedRun?: never; refreshOf?: never }
  | { reviewedRun: number; refreshOf?: never }
  | { reviewedRun?: never; refreshOf: string };

export type ReviewDecision =
  | (Recorded & Origin & { verdict: 'primary-ready' | 'both-ready'; groupTree?: string })
  | (Recorded & {
      verdict: 'hold' | 'emergency';
      reviewedRun?: never;
      refreshOf?: never;
      groupTree?: never;
    });

export class DecisionRefusal extends Error {
  readonly kind: 'hold' | 'second-review';
  constructor(kind: DecisionRefusal['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

export function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function fullSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

const requiredFields = ['pullRequest', 'base', 'head', 'prRun', 'round', 'verdict'];
const optionalFields = ['reviewedRun', 'goAhead', 'refreshOf', 'groupTree'];

function decisionFields(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    requiredFields.every((field) => keys.includes(field)) &&
    keys.every((key) => requiredFields.includes(key) || optionalFields.includes(key))
  );
}

function publicGoAhead(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 160 &&
    /^[A-Za-z][A-Za-z0-9 ,.'-]*$/.test(value) &&
    /[A-Za-z]{3}/.test(value) &&
    !/[A-Za-z]+-?\d|[A-Za-z0-9]\.[A-Za-z0-9]|\s{2}|\s$/.test(value)
  );
}

export function parseDecision(value: unknown): ReviewDecision {
  if (!decisionFields(value)) throw new Error('Invalid review decision');
  const { pullRequest, base, head, prRun, round, verdict } = value;
  if (
    !positiveId(pullRequest) ||
    !positiveId(prRun) ||
    !fullSha(base) ||
    !fullSha(head) ||
    (verdict !== 'primary-ready' &&
      verdict !== 'both-ready' &&
      verdict !== 'hold' &&
      verdict !== 'emergency') ||
    typeof round !== 'number' ||
    !Number.isSafeInteger(round) ||
    round < (verdict === 'emergency' ? 0 : 1) ||
    (round > 3 && verdict === 'emergency') ||
    round > 3 !== Object.hasOwn(value, 'goAhead')
  )
    throw new Error('Invalid review decision');
  const { reviewedRun, goAhead, refreshOf, groupTree } = value;
  const carried = Object.hasOwn(value, 'reviewedRun');
  const refreshed = Object.hasOwn(value, 'refreshOf');
  const grouped = Object.hasOwn(value, 'groupTree');
  if (
    (carried && !positiveId(reviewedRun)) ||
    (refreshed && (!fullSha(refreshOf) || refreshOf === head)) ||
    (carried && refreshed) ||
    (grouped && !fullSha(groupTree)) ||
    ((carried || refreshed || grouped) && (verdict === 'hold' || verdict === 'emergency')) ||
    (Object.hasOwn(value, 'goAhead') && !publicGoAhead(goAhead))
  )
    throw new Error('Invalid review decision');
  const note = typeof goAhead === 'string' ? { goAhead } : {};
  if (verdict === 'hold' || verdict === 'emergency')
    return { pullRequest, base, head, prRun, round, verdict, ...note };
  const group = fullSha(groupTree) ? { groupTree } : {};
  if (positiveId(reviewedRun))
    return { pullRequest, base, head, prRun, round, verdict, reviewedRun, ...note, ...group };
  if (fullSha(refreshOf))
    return { pullRequest, base, head, prRun, round, verdict, ...note, refreshOf, ...group };
  return { pullRequest, base, head, prRun, round, verdict, ...note, ...group };
}

export function describeRound({ round, goAhead, refreshOf, groupTree }: ReviewDecision): string {
  const notes = [
    ...(goAhead ? [goAhead] : []),
    ...(refreshOf ? [`refresh-only review of ${refreshOf} merged with main, not counted`] : []),
    ...(groupTree ? [`also reviewed on top of group tree ${groupTree}`] : []),
  ];
  return `round ${round}` + (notes.length ? ` (${notes.join('; ')})` : '');
}

function utcMillis(value: unknown): number {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  )
    return NaN;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(value.slice(0, -1)))
    return NaN;
  return date.getTime();
}

export function simulateEmergency(
  decision: ReviewDecision,
  setting: string | undefined,
  now: number,
): string {
  let value: unknown;
  try {
    value = JSON.parse(setting ?? '');
  } catch {
    throw new Error('Invalid emergency review setting');
  }
  if (!hasFields(value, ['pullRequest', 'base', 'head', 'issuedAt', 'expiresAt', 'reason']))
    throw new Error('Invalid emergency review setting');
  const { pullRequest, base, head, reason } = value;
  if (reason !== 'incident' && reason !== 'availability' && reason !== 'funds-at-risk')
    throw new Error('Invalid emergency review setting');
  if (pullRequest !== decision.pullRequest || base !== decision.base || head !== decision.head)
    throw new Error('Emergency exception does not match this PR and commit pair');
  const issuedAt = utcMillis(value.issuedAt);
  const expiresAt = utcMillis(value.expiresAt);
  if (!(issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= 60 * 60 * 1000))
    throw new Error('Emergency exception needs an active time window of at most one hour');
  return `Simulation only (${reason}). Human authorization unverified. Retrospective review required`;
}

export function assessDecision(
  decision: ReviewDecision,
  reviewerCount: 1 | 2,
  emergencySetting: string | undefined,
  now: number,
): string {
  switch (decision.verdict) {
    case 'primary-ready':
      if (reviewerCount === 2)
        throw new DecisionRefusal('second-review', 'The second reviewer is still required');
      return 'Primary review reported ready';
    case 'both-ready':
      return 'Both reviewers reported ready';
    case 'hold':
      throw new DecisionRefusal('hold', 'Review is on hold');
    case 'emergency':
      throw new Error(simulateEmergency(decision, emergencySetting, now));
  }
}
