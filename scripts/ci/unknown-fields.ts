export const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined;

export const errorCode = (error: unknown): unknown => fieldOf(error, 'code');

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
