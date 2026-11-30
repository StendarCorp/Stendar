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

export const UNCLASSIFIED_LOG_ERROR = 'Unclassified';

export const LOG_ERROR_TAGS = [
  'StorageTransactionError',
  'ResourceUnavailable',
  'ActionsStoredFactError',
  'BooksPublicationInputError',
  'OccupancyHeld',
  'LegacyStateLayout',
  'LineagePostureMismatch',
  'MigrationHistoryBlocker',
  'UndeclaredRegistration',
  'FixtureCompositionRejected',
  'DaemonPathsInvalid',
  'DaemonStartupFailed',
  'UnlockPassphraseRejected',
  'CustodyFileMissing',
  'CustodyUnavailable',
  'EncryptedSecretFileOccupied',
  'LocalIpcSocketOccupied',
  'LocalIpcStartupOccupied',
  'InsecureLocalIpcDirectory',
  'InsecureLocalIpcSocket',
  'SqliteError',
  'UnknownError',
  ...BUILT_IN_ERROR_NAMES,
  UNCLASSIFIED_LOG_ERROR,
] as const;

export type LogErrorTag = (typeof LOG_ERROR_TAGS)[number];

const isLogErrorTag = (name: unknown): name is LogErrorTag =>
  LOG_ERROR_TAGS.some((tag) => tag === name);

export const logErrorTag = (failure: unknown): LogErrorTag => {
  if (!(failure instanceof Error)) return UNCLASSIFIED_LOG_ERROR;
  const name = '_tag' in failure ? failure._tag : failure.name;
  return isLogErrorTag(name) ? name : UNCLASSIFIED_LOG_ERROR;
};
