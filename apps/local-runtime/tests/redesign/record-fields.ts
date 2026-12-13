export const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

export const textField = (value: unknown, field: string): string => {
  const record = recordOf(value);
  const fieldValue = record?.[field];
  if (typeof fieldValue !== 'string' || fieldValue.length === 0) {
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  }
  return fieldValue;
};
