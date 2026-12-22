type GroupMember = { pullRequest: number; head: string; decisionRun: number };
export type ReviewGroup = { tree: string; ahead: GroupMember[] };
export type GroupRequest = { tree: string; ahead: number[] };

export type ReviewDecision = {
  pullRequest: number;
  base: string;
  head: string;
  prRun: number;
  reviewedRun?: number;
  round: number;
  goAhead?: string;
  refreshOf?: string;
  group?: ReviewGroup;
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

export function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function fullSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

const requiredFields = ['pullRequest', 'base', 'head', 'prRun', 'round', 'verdict'];
const optionalFields = ['reviewedRun', 'goAhead', 'refreshOf', 'group'];

function decisionFields(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    requiredFields.every((field) => keys.includes(field)) &&
    keys.every((key) => requiredFields.includes(key) || optionalFields.includes(key))
  );
}

function parseGroup<Member>(value: unknown, member: (value: unknown) => Member | undefined) {
  if (!hasFields(value, ['tree', 'ahead']) || !fullSha(value.tree) || !Array.isArray(value.ahead))
    return undefined;
  const ahead = value.ahead.map(member).filter((entry) => entry !== undefined);
  return ahead.length > 0 && ahead.length === value.ahead.length
    ? { tree: value.tree, ahead }
    : undefined;
}

const distinct = (numbers: readonly number[]) => new Set(numbers).size === numbers.length;

export function parseGroupRequest(value: unknown): GroupRequest {
  const request = parseGroup(value, (entry) => (positiveId(entry) ? entry : undefined));
  if (!request || !distinct(request.ahead)) throw new Error('Invalid review group');
  return request;
}

function parseRecordedGroup(value: unknown, pullRequest: number): ReviewGroup | undefined {
  const group = parseGroup(value, (entry): GroupMember | undefined =>
    hasFields(entry, ['pullRequest', 'head', 'decisionRun']) &&
    positiveId(entry.pullRequest) &&
    fullSha(entry.head) &&
    positiveId(entry.decisionRun)
      ? { pullRequest: entry.pullRequest, head: entry.head, decisionRun: entry.decisionRun }
      : undefined,
  );
  return group && distinct([pullRequest, ...group.ahead.map((member) => member.pullRequest)])
    ? group
    : undefined;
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
  const decision: ReviewDecision = { pullRequest, base, head, prRun, round, verdict };
  if (Object.hasOwn(value, 'reviewedRun')) {
    if (!positiveId(value.reviewedRun) || verdict === 'emergency' || verdict === 'hold')
      throw new Error('Invalid review decision');
    decision.reviewedRun = value.reviewedRun;
  }
  if (Object.hasOwn(value, 'goAhead')) {
    if (!publicGoAhead(value.goAhead)) throw new Error('Invalid review decision');
    decision.goAhead = value.goAhead;
  }
  if (Object.hasOwn(value, 'refreshOf')) {
    if (
      !fullSha(value.refreshOf) ||
      value.refreshOf === head ||
      decision.reviewedRun !== undefined ||
      (verdict !== 'primary-ready' && verdict !== 'both-ready')
    )
      throw new Error('Invalid review decision');
    decision.refreshOf = value.refreshOf;
  }
  if (Object.hasOwn(value, 'group')) {
    const group = parseRecordedGroup(value.group, pullRequest);
    if (!group || verdict !== 'primary-ready') throw new Error('Invalid review decision');
    decision.group = group;
  }
  return decision;
}

export function describeRound({ round, goAhead, refreshOf, group }: ReviewDecision): string {
  const notes = [
    ...(goAhead ? [goAhead] : []),
    ...(refreshOf ? [`refresh-only review of ${refreshOf} merged with main, not counted`] : []),
    ...(group
      ? [
          `also reviewed behind PRs ${group.ahead.map((member) => member.pullRequest).join(', ')} on tree ${group.tree}`,
        ]
      : []),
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
