type ReadableKey<Key extends string> = Key extends 'workflow_runs' | 'jobs'
  ? 'Read GitHub run and job lists with completeRows'
  : Key;

export const fieldOf = <Key extends string>(value: unknown, key: ReadableKey<Key>): unknown =>
  typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined;

export const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value === null ||
    value === undefined
  )
    return String(value);
  if (Array.isArray(value))
    return value
      .map((item: unknown) => (item === null || item === undefined ? '' : textOf(item)))
      .join(',');
  if (value instanceof Date) return value.toString();
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return Function.prototype.toString.call(value);
  return '[object Object]';
};
