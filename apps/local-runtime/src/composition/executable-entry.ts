#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { constants } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { LegacyStateLayout, SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import { logErrorTag, UNCLASSIFIED_LOG_ERROR, type LogErrorTag } from '@stendar/control/resources';
import { runUntilTermination } from '@stendar/control/resources/termination';
import type { Logger as RuntimeLogger } from '@stendar/core/logger';
import type { ClockReadings } from '../adapters/trusted-clock.js';
import {
  createDaemonLogger,
  daemonStartupFailureReason,
  DaemonPathsInvalid,
  DaemonStartupFailed,
  FixtureCompositionRejected,
  productionDaemonProgram,
  type ProductionDaemonInput,
  reportDaemonStartupFailure,
  UndeclaredRegistration,
} from './daemon.js';

export const isDirectExecutableEntry = ({
  moduleUrl,
  invokedPath,
}: {
  readonly moduleUrl: string;
  readonly invokedPath: string | undefined;
}): boolean => {
  if (typeof invokedPath !== 'string' || invokedPath.length === 0) return false;
  const invoked = resolve(invokedPath);
  const modulePath = fileURLToPath(moduleUrl);
  return (
    existsSync(invoked) &&
    existsSync(modulePath) &&
    realpathSync(invoked) === realpathSync(modulePath)
  );
};

const failureDetail = (cause: unknown): string | undefined => {
  if (cause instanceof UndeclaredRegistration) return cause.namespace;
  if (cause instanceof FixtureCompositionRejected) return cause.entry;
  if (cause instanceof DaemonPathsInvalid || cause instanceof DaemonStartupFailed) {
    return cause.reason;
  }
  return undefined;
};

const failureTag = (cause: unknown): LogErrorTag => {
  const tag =
    cause instanceof Error && '_tag' in cause ? logErrorTag(cause) : UNCLASSIFIED_LOG_ERROR;
  return tag === UNCLASSIFIED_LOG_ERROR ? 'DaemonStartupFailed' : tag;
};

const failureText = (cause: unknown): string => {
  if (cause instanceof LegacyStateLayout) return `${cause._tag} ${cause.freshStateProcedure}`;
  const detail = failureDetail(cause);
  return [failureTag(cause), ...(detail === undefined ? [] : [detail])].join(' ');
};

const maximumReportedCauses = 8;
const systemErrorCodes: ReadonlySet<string> = new Set(Object.keys(constants.errno));
const NAME_RESOLUTION_ERROR_CODES = ['EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME'] as const;
const MODULE_LOAD_ERROR_CODES = [
  'ERR_DLOPEN_FAILED',
  'ERR_INTERNAL_ASSERTION',
  'ERR_INVALID_MODULE_SPECIFIER',
  'ERR_INVALID_PACKAGE_CONFIG',
  'ERR_INVALID_PACKAGE_TARGET',
  'ERR_MODULE_NOT_FOUND',
  'ERR_PACKAGE_IMPORT_NOT_DEFINED',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_REQUIRE_ESM',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_UNSUPPORTED_DIR_IMPORT',
] as const;
const SQLITE_RESULT_CODES = [
  'SQLITE_AUTH',
  'SQLITE_BUSY',
  'SQLITE_CANTOPEN',
  'SQLITE_CONSTRAINT',
  'SQLITE_CORRUPT',
  'SQLITE_ERROR',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_LOCKED',
  'SQLITE_MISUSE',
  'SQLITE_NOMEM',
  'SQLITE_NOTADB',
  'SQLITE_PERM',
  'SQLITE_READONLY',
] as const;
const startupErrorCodes: ReadonlySet<string> = new Set([
  ...NAME_RESOLUTION_ERROR_CODES,
  ...MODULE_LOAD_ERROR_CODES,
  ...SQLITE_RESULT_CODES,
]);
const stackHeaderName = /^[A-Za-z_$][\w$]*/u;
const stackFrame = /^ {4}at \S/u;

const reportedErrorCode = (error: Error): string | undefined => {
  const code = 'code' in error ? error.code : undefined;
  if (typeof code !== 'string') return undefined;
  return systemErrorCodes.has(code) || startupErrorCodes.has(code) ? code : undefined;
};

const classifiedErrors = (
  cause: unknown,
): readonly { readonly error: LogErrorTag; readonly code?: string }[] => {
  const errors: { readonly error: LogErrorTag; readonly code?: string }[] = [];
  let current: unknown = cause;
  while (errors.length < maximumReportedCauses && current instanceof Error) {
    const code = reportedErrorCode(current);
    errors.push({ error: logErrorTag(current), ...(code === undefined ? {} : { code }) });
    current = current.cause;
  }
  return errors;
};

const stackFrames = (cause: unknown): string => {
  if (!(cause instanceof Error) || typeof cause.stack !== 'string') return '';
  const header = stackHeaderName.exec(cause.stack)?.[0];
  if (header === undefined) return '';
  const afterName = cause.stack.slice(header.length);
  const afterMessage =
    cause.message.length === 0
      ? afterName
      : afterName.startsWith(`: ${cause.message}`)
        ? afterName.slice(cause.message.length + 2)
        : undefined;
  if (afterMessage === undefined || !(afterMessage === '' || afterMessage.startsWith('\n'))) {
    return '';
  }
  return afterMessage
    .split('\n')
    .filter((line) => stackFrame.test(line))
    .join('\n');
};

export const logDaemonFailure = (logger: RuntimeLogger, cause: unknown): void => {
  logger.error(failureText(cause), {
    errors: classifiedErrors(cause),
    stack: stackFrames(cause),
  });
};

export const reportUncaughtFailures = (logger: RuntimeLogger): void => {
  process.on('uncaughtException', (cause) => {
    logDaemonFailure(logger, cause);
    process.exit(1);
  });
};

export const daemonExitStatus = (cause: unknown): number =>
  daemonStartupFailureReason(cause) === 'unlock_passphrase_rejected'
    ? SYSTEM_INSTALLATION.unlockRefusedExitStatus
    : 1;

export type DaemonAssembly = Pick<
  ProductionDaemonInput,
  'platform' | 'lineagePosture' | 'executionBindings' | 'additionalSnapshotEntries'
>;

export const runExecutableEntry = async (
  input: {
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
    readonly clock?: ClockReadings | undefined;
    readonly daemon?: DaemonAssembly | undefined;
  } = {},
): Promise<number> => {
  const signal = input.signal ?? new AbortController().signal;
  const logger = createDaemonLogger({
    env: input.env ?? process.env,
    platform: process.platform,
    descriptor: process.stderr.fd,
  });
  const waitForSignal = Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    signal.addEventListener('abort', () => resume(Effect.void), { once: true });
  });
  try {
    await Effect.runPromise(
      Effect.scoped(
        productionDaemonProgram({
          ...input.daemon,
          env: input.env,
          logger,
          clock: input.clock,
        }).pipe(Effect.raceFirst(waitForSignal)),
      ),
    );
    return 0;
  } catch (cause) {
    logDaemonFailure(logger, cause);
    reportDaemonStartupFailure({ env: input.env ?? process.env, cause });
    return daemonExitStatus(cause);
  }
};

export const runDaemonProcess = (
  input: { readonly clock?: ClockReadings; readonly daemon?: DaemonAssembly } = {},
): Promise<never> => {
  reportUncaughtFailures(
    createDaemonLogger({
      env: process.env,
      platform: process.platform,
      descriptor: process.stderr.fd,
    }),
  );
  return runUntilTermination((signal) =>
    runExecutableEntry({ signal, clock: input.clock, daemon: input.daemon }),
  );
};

if (isDirectExecutableEntry({ moduleUrl: import.meta.url, invokedPath: process.argv[1] })) {
  await runDaemonProcess();
}
