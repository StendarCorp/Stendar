export type ReviewDecision = {
  pullRequest: number;
  base: string;
  head: string;
  prRun: number;
  reviewedRun?: number;
  round: number;
  verdict: 'primary-ready' | 'both-ready' | 'hold' | 'emergency';
};

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function fullSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

export function parseDecision(value: unknown): ReviewDecision {
  const fields = ['pullRequest', 'base', 'head', 'prRun', 'round', 'verdict'];
  if (!hasFields(value, fields) && !hasFields(value, [...fields, 'reviewedRun']))
    throw new Error('Invalid review decision');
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
    !Number.isInteger(round) ||
    round < (verdict === 'emergency' ? 0 : 1) ||
    round > 3
  )
    throw new Error('Invalid review decision');
  const decision: ReviewDecision = { pullRequest, base, head, prRun, round, verdict };
  if (Object.hasOwn(value, 'reviewedRun')) {
    if (!positiveId(value.reviewedRun) || verdict === 'emergency' || verdict === 'hold')
      throw new Error('Invalid review decision');
    decision.reviewedRun = value.reviewedRun;
  }
  return decision;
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
      if (reviewerCount === 2) throw new Error('The second reviewer is still required');
      return 'Primary review reported ready';
    case 'both-ready':
      return 'Both reviewers reported ready';
    case 'hold':
      throw new Error('Review is on hold');
    case 'emergency':
      throw new Error(simulateEmergency(decision, emergencySetting, now));
  }
}
