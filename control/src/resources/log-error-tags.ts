const BUILT_IN_ERROR_NAMES = [
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
] as const;

export const LOG_ERROR_TAGS = [
  'StorageTransactionError',
  'ResourceUnavailable',
  'BooksPublicationInputError',
  ...BUILT_IN_ERROR_NAMES,
  'UnknownError',
] as const;

export type LogErrorTag = (typeof LOG_ERROR_TAGS)[number];

const isLogErrorTag = (name: unknown): name is LogErrorTag =>
  LOG_ERROR_TAGS.some((tag) => tag === name);

export const logErrorTag = (failure: unknown): LogErrorTag => {
  if (!(failure instanceof Error)) return 'UnknownError';
  const name = '_tag' in failure ? failure._tag : failure.name;
  return isLogErrorTag(name) ? name : 'UnknownError';
};
