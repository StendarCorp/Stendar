import { existsSync } from 'node:fs';
import { arch } from 'node:os';
import path from 'node:path';
import type { Command } from 'commander';
import { Effect } from 'effect';
import { createStateFileSync } from '@stendar/control/resources/state-file';
import { logRedactor, type LogRedactor } from '@stendar/core/logger';
import {
  daemonLogPath,
  previousDaemonLogPath,
  readDaemonLogText,
  showsNoProcess,
  type DaemonEndpointObservation,
} from '@stendar/client-protocol/installation';
import type { DoctorPart } from '@stendar/control/doctor';
import type { InstallationLayout } from '@stendar/control/lifecycle';
import { changeState, descriptor, record, reportResult, text } from './curated-support.js';
import {
  doctorHostParts,
  doctorReportParts,
  installedDaemonRun,
  readDoctorDaemonParts,
  type DaemonParts,
  type DoctorConnection,
  type DoctorLogin,
  type InstalledDaemonRun,
} from './doctor.js';
import { integrationExitCodes, reportCommandFailure, type IntegrationRuntime } from './execute.js';
import { hostFactsOf, isWsl } from './host-platform.js';
import { automationOption, automationRequested } from './login-passphrase.js';
import { readReleaseStamp, releaseVersionLine } from './release-stamp.js';
import { withProcessSessionKey } from './session-key.js';
import { installationLayoutOf, type SystemServiceState } from './system-install.js';
import { AUDIT_READ_OPERATION } from '@stendar/control/audit';

export interface SupportBundleDependencies {
  readonly login: DoctorLogin;
  readonly observeDaemon: (runtime: IntegrationRuntime) => Promise<DaemonEndpointObservation>;
}

const newestLogLines = 200;
const newestAuditRecords = 50;
const auditPageSize = 50;
const auditPageLimit = 100;
const plainEventType = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){0,7}$/u;
const isoInstant = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/u;

type AuditNotReadReason =
  | 'daemon_not_running'
  | 'daemon_not_answering'
  | 'daemon_state_unknown'
  | 'installation_not_located'
  | 'login_refused'
  | 'read_failed';

type AuditSection =
  | {
      readonly kind: 'read';
      readonly complete: boolean;
      readonly records: readonly { readonly eventType: string; readonly recordedAt: string }[];
    }
  | {
      readonly kind: 'not_read';
      readonly reason: AuditNotReadReason;
    };

type LogLine =
  | {
      readonly kind: 'record';
      readonly timestamp: unknown;
      readonly level: unknown;
      readonly msg: string;
      readonly context: unknown;
    }
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string };

type DaemonLogSection =
  | { readonly kind: 'read'; readonly lines: readonly LogLine[] }
  | {
      readonly kind: 'not_read';
      readonly reason: 'unreadable' | 'installation_not_located';
      readonly code: string;
    };

type LocatedLayout = Extract<InstallationLayout, { readonly kind: 'located' }>;

const locatedLayout = (
  layout: InstallationLayout,
):
  | { readonly kind: 'located'; readonly layout: LocatedLayout }
  | {
      readonly kind: 'not_located';
      readonly code: string;
    } => {
  switch (layout.kind) {
    case 'located':
      return { kind: 'located', layout };
    case 'invalid-override':
    case 'unreadable-profile-record':
      return { kind: 'not_located', code: layout.kind };
    default:
      return layout satisfies never;
  }
};

const auditReasonText = {
  daemon_not_running: 'the daemon is not running',
  daemon_not_answering: 'the daemon runs but did not answer',
  daemon_state_unknown: 'Stendar could not tell whether the daemon runs',
  installation_not_located: 'Stendar could not locate this installation',
  login_refused: 'the login was refused',
  read_failed: 'the daemon did not answer the audit read',
} as const;

const disclosedRecord = (value: unknown) => {
  const source = record(value);
  if (source === undefined) return undefined;
  const eventType = typeof source.eventType === 'string' ? source.eventType : '';
  const recordedAt = typeof source.recordedAt === 'string' ? source.recordedAt : '';
  return {
    eventType: plainEventType.test(eventType) ? eventType : 'unrecognized',
    recordedAt: isoInstant.test(recordedAt) ? recordedAt : 'unrecognized',
  };
};

const auditPage = (value: unknown) => {
  const page = record(value);
  if (page?.accepted !== true || !Array.isArray(page.records)) return undefined;
  const records = page.records.map(disclosedRecord);
  if (!records.every((entry) => entry !== undefined)) return undefined;
  const nextCursor = page.nextCursor;
  if (nextCursor !== null && typeof nextCursor !== 'string') return undefined;
  return { records, nextCursor };
};

const auditPageAfter = (
  connection: DoctorConnection,
  cursor: string | null,
): Effect.Effect<ReturnType<typeof auditPage>, unknown> =>
  changeState(
    connection,
    {
      succeeded: (read: unknown) => Effect.succeed(auditPage(read)),
      refused: () => Effect.succeed(undefined),
      outcomeUnknown: () => Effect.succeed(undefined),
    },
    AUDIT_READ_OPERATION,
    { limit: auditPageSize, ...(cursor === null ? {} : { cursor }) },
  );

const readRecentAudit = (connection: DoctorConnection): Effect.Effect<AuditSection> =>
  Effect.gen(function* () {
    let kept: { readonly eventType: string; readonly recordedAt: string }[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < auditPageLimit; page += 1) {
      const read: ReturnType<typeof auditPage> = yield* auditPageAfter(connection, cursor);
      if (read === undefined) return { kind: 'not_read', reason: 'read_failed' } as const;
      kept = [...kept, ...read.records].slice(-newestAuditRecords);
      cursor = read.nextCursor;
      if (cursor === null) return { kind: 'read', complete: true, records: kept } as const;
    }
    return { kind: 'read', complete: false, records: kept } as const;
  }).pipe(Effect.orElseSucceed((): AuditSection => ({ kind: 'not_read', reason: 'read_failed' })));

const readDaemonSections = (
  dependencies: SupportBundleDependencies,
  secretFd: number | undefined,
  automation: boolean,
): Promise<{ readonly daemon: DaemonParts; readonly audit: AuditSection }> =>
  Effect.runPromise(
    withProcessSessionKey((key) =>
      Effect.scoped(
        Effect.matchCauseEffect(dependencies.login(key, secretFd, automation), {
          onFailure: () =>
            Effect.succeed({
              daemon: { kind: 'refused' } as const,
              audit: { kind: 'not_read', reason: 'login_refused' } as const,
            }),
          onSuccess: (connection) =>
            Effect.all({
              daemon: readDoctorDaemonParts(connection),
              audit: readRecentAudit(connection),
            }),
        }),
      ),
    ),
  );

const unredactableLine = '[a JSON log line Stendar could not redact, left out]';

const redactedEntry = (parsed: object, redactor: LogRedactor): LogLine => {
  const entry = record(parsed);
  return entry !== undefined && typeof entry.msg === 'string'
    ? {
        kind: 'record',
        timestamp: redactor.value(entry.timestamp),
        level: redactor.value(entry.level),
        msg: redactor.text(entry.msg),
        context: redactor.value(entry.context),
      }
    : { kind: 'json', value: redactor.value(parsed) };
};

const maxJsonNesting = 256;

const nestsTooDeeply = (line: string): boolean => {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
      if (depth > maxJsonNesting) return true;
    } else if (char === ']' || char === '}') {
      depth -= 1;
    }
  }
  return false;
};

type ReadLine =
  | { readonly kind: 'structured'; readonly line: LogLine }
  | { readonly kind: 'plain-text' };

const plainText: ReadLine = { kind: 'plain-text' };

const unredactable: ReadLine = {
  kind: 'structured',
  line: { kind: 'text', text: unredactableLine },
};

const structuredLine = (line: string, redactor: LogRedactor): ReadLine => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return plainText;
  }
  if (typeof parsed !== 'object' || parsed === null) return plainText;
  if (nestsTooDeeply(line)) return unredactable;
  try {
    return { kind: 'structured', line: redactedEntry(parsed, redactor) };
  } catch {
    return unredactable;
  }
};

const redactedLines = (lines: readonly string[], redactor: LogRedactor): readonly LogLine[] => {
  const redacted: LogLine[] = [];
  let textRun: string[] = [];
  const endTextRun = () => {
    if (textRun.length === 0) return;
    for (const text of redactor.text(textRun.join('\n')).split('\n')) {
      if (text.trim().length > 0) redacted.push({ kind: 'text', text });
    }
    textRun = [];
  };
  for (const line of lines) {
    const read = structuredLine(line, redactor);
    if (read.kind === 'plain-text') {
      textRun.push(line);
    } else {
      endTextRun();
      redacted.push(read.line);
    }
  }
  endTextRun();
  return redacted;
};

const readDaemonLog = (layout: LocatedLayout): DaemonLogSection => {
  const redactor = logRedactor([
    { prefix: layout.stateDirectory, placeholder: '<state>' },
    { prefix: layout.configDirectory, placeholder: '<config>' },
    { prefix: layout.homeDirectory, placeholder: '<home>' },
  ]);
  const texts: string[] = [];
  for (const pathOf of [previousDaemonLogPath, daemonLogPath]) {
    const read = readDaemonLogText(pathOf(layout.stateDirectory));
    if (read.kind === 'unreadable')
      return { kind: 'not_read', reason: 'unreadable', code: read.code };
    texts.push(read.text);
  }
  const lines = texts
    .join('\n')
    .split('\n')
    .filter((line) => line.trim().length > 0);
  return { kind: 'read', lines: redactedLines(lines, redactor).slice(-newestLogLines) };
};

const platformSection = (runtime: IntegrationRuntime) => {
  const host = hostFactsOf(runtime);
  return {
    os: runtime.platform,
    arch: arch(),
    kernelRelease: host.kernelRelease(),
    node: host.nodeVersion(),
    wsl: isWsl(runtime.platform, host),
  };
};

const stendarVersion = (runtime: IntegrationRuntime): string =>
  releaseVersionLine(runtime.release?.stamp ?? readReleaseStamp());

const errorCode = (cause: unknown): string =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : 'unknown error';

type FileWrite =
  | { readonly kind: 'written' }
  | { readonly kind: 'exists' }
  | { readonly kind: 'failed'; readonly code: string };

const writeNewFile = (file: string, contents: string): FileWrite => {
  const created = createStateFileSync({ path: file, contents, mode: 0o600 });
  switch (created.kind) {
    case 'created':
    case 'created-unsynced':
      return { kind: 'written' };
    case 'exists':
      return { kind: 'exists' };
    case 'not-created':
      return { kind: 'failed', code: errorCode(created.cause) };
  }
};

const existsMessage = (file: string): string =>
  `${file} already exists. Choose a new file name; the support bundle never replaces a file.`;

const nothingSent =
  'Stendar sent nothing. Stendar has no built-in way to send data to Stendar Corp: no telemetry, no crash reports, and no uploads.';
const emailIfChosen =
  'Read the file first. If you choose to share it, email it yourself to support@stendar.com.';

const counted = (count: number, one: string, many: string): string =>
  `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

const auditLines = (audit: AuditSection): readonly string[] => {
  if (audit.kind === 'not_read') {
    return [`It holds no audit event types, because ${auditReasonText[audit.reason]}.`];
  }
  const held = `It also holds the event types and times of the newest ${counted(audit.records.length, 'audit record', 'audit records')} it read, without amounts, addresses, or account identifiers.`;
  return audit.complete
    ? [held]
    : [
        held,
        `The audit log holds more than ${(auditPageSize * auditPageLimit).toLocaleString('en-US')} records, so newer records than these are not in the file.`,
      ];
};

const daemonLogLine = (daemonLog: DaemonLogSection): string =>
  daemonLog.kind === 'read'
    ? `It holds the Stendar version, the platform, the stendar doctor report without its remote token rows, and the newest ${counted(daemonLog.lines.length, 'daemon log line', 'daemon log lines')} after redaction.`
    : `It holds the Stendar version, the platform, and the stendar doctor report without its remote token rows. It holds no daemon log lines, because ${daemonLog.reason === 'unreadable' ? 'the daemon log could not be read' : auditReasonText.installation_not_located} (${daemonLog.code}).`;

const holdsLines = (daemonLog: DaemonLogSection, audit: AuditSection): readonly string[] => [
  daemonLogLine(daemonLog),
  ...auditLines(audit),
];

const serviceReasons: Readonly<Record<SystemServiceState, AuditNotReadReason>> = {
  active: 'daemon_not_answering',
  activating: 'daemon_not_answering',
  deactivating: 'daemon_not_answering',
  inactive: 'daemon_not_running',
  failed: 'daemon_not_running',
  unknown: 'daemon_state_unknown',
};

const unansweredReason = (run: InstalledDaemonRun): AuditNotReadReason => {
  switch (run.kind) {
    case 'not_located':
      return 'installation_not_located';
    case 'service':
      return serviceReasons[run.state];
    case 'recorded': {
      const { runState } = run.report;
      if (showsNoProcess(runState)) return 'daemon_not_running';
      return runState === 'unknown' || runState === 'record_unreadable'
        ? 'daemon_state_unknown'
        : 'daemon_not_answering';
    }
  }
};

export const registerSupportBundleCommand = (
  program: Command,
  runtime: IntegrationRuntime,
  dependencies: SupportBundleDependencies,
): void => {
  program
    .command('support-bundle <file>')
    .description('Write a local file with what a bug report needs. It sends nothing.')
    .option('--secret-fd <fd>')
    .addOption(automationOption())
    .action(async (target: string, options: unknown) => {
      const file = path.resolve(target);
      if (existsSync(file)) {
        reportCommandFailure(runtime, integrationExitCodes.rejection, existsMessage(file));
        return;
      }
      const location = locatedLayout(installationLayoutOf(runtime));
      const endpoint = await dependencies.observeDaemon(runtime);
      const live = location.kind === 'located' && endpoint.kind === 'responding';
      const run = await installedDaemonRun(runtime, endpoint);
      const hostParts = await doctorHostParts(runtime, run);
      const sections = live
        ? await readDaemonSections(
            dependencies,
            descriptor(text(record(options)?.secretFd)),
            automationRequested(options),
          )
        : {
            daemon: { kind: 'unread' } as const,
            audit: {
              kind: 'not_read',
              reason: unansweredReason(run),
            } as const,
          };
      const parts: readonly DoctorPart[] = doctorReportParts(hostParts, sections.daemon);
      const daemonLog: DaemonLogSection =
        location.kind === 'located'
          ? readDaemonLog(location.layout)
          : { kind: 'not_read', reason: 'installation_not_located', code: location.code };
      const bundle = {
        kind: 'stendar-support-bundle',
        notice: `${nothingSent} ${emailIfChosen}`,
        stendarVersion: stendarVersion(runtime),
        platform: platformSection(runtime),
        doctor: { kind: 'doctor', parts },
        daemonLog,
        audit: sections.audit,
      };
      const written = writeNewFile(file, `${JSON.stringify(bundle, null, 2)}\n`);
      if (written.kind === 'exists') {
        reportCommandFailure(runtime, integrationExitCodes.rejection, existsMessage(file));
        return;
      }
      if (written.kind === 'failed') {
        reportCommandFailure(
          runtime,
          integrationExitCodes.protocolError,
          `The support bundle could not be written to ${file} (${written.code}).`,
        );
        return;
      }
      reportResult(runtime, integrationExitCodes.success, {
        kind: 'support-bundle-written',
        file,
        sentToStendar: false,
        logLines: daemonLog.kind === 'read' ? daemonLog.lines.length : null,
        auditRecords: sections.audit.kind === 'read' ? sections.audit.records.length : null,
      });
      runtime.stderr.write(
        `${[`Wrote the support bundle to ${file}.`, ...holdsLines(daemonLog, sections.audit), nothingSent, emailIfChosen].join('\n')}\n`,
      );
    });
};
