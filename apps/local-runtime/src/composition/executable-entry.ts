#!/usr/bin/env node
import * as dns from 'node:dns';
import { addAbortListener } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSystemErrorMap } from 'node:util';
import { Effect } from 'effect';
import { LegacyStateLayout, SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  LOG_ERROR_CODES,
  logErrorTag,
  UNCLASSIFIED_LOG_ERROR,
  type LogErrorTag,
} from '@stendar/control/resources';
import { afterCleanupLimit, runUntilTermination } from '@stendar/control/resources/termination';
import { programLayout } from '@stendar/control/resources/packaged';
import type { Logger as RuntimeLogger } from '@stendar/core/logger';
import { SqliteFileRefused } from '../adapters/owner-restricted-sqlite.js';
import type { ClockReadings } from '../adapters/trusted-clock.js';
import {
  createDaemonLogger,
  daemonStartupFailureReason,
  DaemonPathsInvalid,
  DaemonStartupFailed,
  FixtureCompositionRejected,
  productionDaemonProgram,
  type ProductionDaemonInput,
  daemonStartupReport,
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

const maximumReportedCauses = 8;

const refusedDatabaseFile = (cause: unknown): string | undefined => {
  let current = cause;
  for (let depth = 0; depth < maximumReportedCauses && current instanceof Error; depth += 1) {
    if (current instanceof SqliteFileRefused) return `${basename(current.path)} ${current.fault}`;
    current = current.cause;
  }
  return undefined;
};

const failureDetail = (cause: unknown): string | undefined => {
  if (cause instanceof UndeclaredRegistration) return cause.namespace;
  if (cause instanceof FixtureCompositionRejected) return cause.entry;
  if (cause instanceof DaemonPathsInvalid || cause instanceof DaemonStartupFailed) {
    return cause.reason;
  }
  return refusedDatabaseFile(cause);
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

const systemErrorCodes = (): readonly string[] =>
  [...getSystemErrorMap().values()].map(([name]) => name);
const resolverErrorCodes = (): readonly string[] =>
  Object.values(dns).filter((value) => typeof value === 'string');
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
const reportedErrorCodes: ReadonlySet<string> = new Set([
  ...systemErrorCodes(),
  ...resolverErrorCodes(),
  ...MODULE_LOAD_ERROR_CODES,
  ...LOG_ERROR_CODES,
]);
const stackHeaderName = /^[A-Za-z_$][\w$]*/u;
const stackFrame = /^ {4}at \S/u;

const reportedErrorCode = (error: Error): string | undefined => {
  const code = 'code' in error ? error.code : undefined;
  if (typeof code !== 'string') return undefined;
  return reportedErrorCodes.has(code) ? code : undefined;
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

const exitAfterReporting = (logger: RuntimeLogger, cause: unknown): never => {
  logDaemonFailure(logger, cause);
  process.exit(1);
};

export const reportUncaughtFailures = (logger: RuntimeLogger): void => {
  process.on('uncaughtException', (cause) => exitAfterReporting(logger, cause));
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
    readonly whenOccupancyLost?: (cause: unknown) => void;
  } = {},
): Promise<number> => {
  const signal = input.signal ?? new AbortController().signal;
  const logger = createDaemonLogger({
    env: input.env ?? process.env,
    platform: process.platform,
    descriptor: process.stderr.fd,
  });
  const startup = daemonStartupReport(input.env ?? process.env);
  const waitForSignal = Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const stopping = addAbortListener(signal, () => resume(Effect.void));
    return Effect.sync(() => stopping[Symbol.dispose]());
  });
  try {
    await Effect.runPromise(
      Effect.scoped(
        productionDaemonProgram({
          ...input.daemon,
          env: input.env,
          logger,
          clock: input.clock,
          whenStarted: startup.started,
          whenOccupancyLost: input.whenOccupancyLost,
        }).pipe(Effect.raceFirst(waitForSignal)),
      ),
    );
    return 0;
  } catch (cause) {
    logDaemonFailure(logger, cause);
    startup.failed(cause);
    return daemonExitStatus(cause);
  }
};

export const runDaemonProcess = (
  input: { readonly clock?: ClockReadings; readonly daemon?: DaemonAssembly } = {},
): Promise<never> => {
  const logger = createDaemonLogger({
    env: process.env,
    platform: process.platform,
    descriptor: process.stderr.fd,
  });
  reportUncaughtFailures(logger);
  const whenOccupancyLost = (cause: unknown): void => {
    afterCleanupLimit(() => exitAfterReporting(logger, cause));
  };
  return runUntilTermination((signal) =>
    runExecutableEntry({
      signal,
      clock: input.clock,
      daemon: input.daemon,
      whenOccupancyLost,
    }),
  ).catch((cause: unknown) => exitAfterReporting(logger, cause));
};

if (
  programLayout.kind === 'source' &&
  isDirectExecutableEntry({ moduleUrl: import.meta.url, invokedPath: process.argv[1] })
) {
  void runDaemonProcess();
}
