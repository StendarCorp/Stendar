import { canonicalTimestampCheck } from '../../contracts/persistence-checks.js';

const endsAtMilliseconds = (endsAt: string): number | null => {
  const ends = Date.parse(endsAt);
  return Number.isFinite(ends) && new Date(ends).toISOString() === endsAt ? ends : null;
};

export const openAt = (endsAt: string | null, nowMilliseconds: number): boolean => {
  if (endsAt === null) return true;
  const ends = endsAtMilliseconds(endsAt);
  return ends !== null && ends > nowMilliseconds;
};

const millisecondsSql = (column: string) =>
  `CAST(round((julianday(${column}) - 2440587.5) * 86400000.0) AS INTEGER)`;

export const openAtSql = (column: string): string =>
  `(${column} IS NULL OR coalesce(${canonicalTimestampCheck(column)} AND ${millisecondsSql(column)} > ?, 0))`;
