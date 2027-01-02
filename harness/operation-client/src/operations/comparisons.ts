import { canonicalJsonSha256 } from '@stendar/control/contracts';

export const sameValue = (left: unknown, right: unknown): boolean =>
  canonicalJsonSha256(left) === canonicalJsonSha256(right);

export const sameItems = (left: readonly string[], right: readonly string[]): boolean =>
  sameValue(left.toSorted(), right.toSorted());

export const sameMembers = (left: readonly string[], right: readonly string[]): boolean =>
  sameItems([...new Set(left)], [...new Set(right)]);

const instantOf = (timestamp: string | null): number | null =>
  timestamp === null ? null : Date.parse(timestamp);

export const sameInstant = (left: string | null, right: string | null): boolean =>
  instantOf(left) === instantOf(right);

export const isOneOf = (
  asked: readonly string[] | undefined,
  answered: readonly string[],
): boolean => asked === undefined || answered.every((value) => asked.includes(value));
