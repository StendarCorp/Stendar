import {
  PRODUCED_ERROR_CODES,
  PRODUCED_ERROR_NAMES,
  SQLITE_RESULT_CODES,
} from './log-error-tags.generated.js';

export const UNCLASSIFIED_LOG_ERROR = 'Unclassified';

export const LOG_ERROR_TAGS = [...PRODUCED_ERROR_NAMES, UNCLASSIFIED_LOG_ERROR] as const;

export type LogErrorTag = (typeof LOG_ERROR_TAGS)[number];

export const LOG_ERROR_CODES = [...PRODUCED_ERROR_CODES, ...SQLITE_RESULT_CODES] as const;

export type LogErrorCode = (typeof LOG_ERROR_CODES)[number];

const forwardedTags: ReadonlySet<unknown> = new Set(LOG_ERROR_TAGS);

const isLogErrorTag = (name: unknown): name is LogErrorTag => forwardedTags.has(name);

export const logErrorTag = (failure: unknown): LogErrorTag => {
  if (!(failure instanceof Error)) return UNCLASSIFIED_LOG_ERROR;
  const name = '_tag' in failure ? failure._tag : failure.name;
  return isLogErrorTag(name) ? name : UNCLASSIFIED_LOG_ERROR;
};
