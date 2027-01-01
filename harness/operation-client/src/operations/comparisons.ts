import { canonicalJsonSha256 } from '@stendar/control/contracts';

export const sameValue = (left: unknown, right: unknown): boolean =>
  canonicalJsonSha256(left) === canonicalJsonSha256(right);

export const sameMembers = (left: readonly string[], right: readonly string[]): boolean =>
  sameValue([...new Set(left)].toSorted(), [...new Set(right)].toSorted());

export const sameInstant = (left: string | null, right: string | null): boolean =>
  left === null || right === null ? left === right : Date.parse(left) === Date.parse(right);

export const isOneOf = (
  asked: readonly string[] | undefined,
  answered: readonly string[],
): boolean => asked === undefined || answered.every((value) => asked.includes(value));
