import { writeEvidenceFile } from './evidence-file.js';

import {
  namespaceExitDetail,
  namespaceFailure,
  parseNamespacePidReceipt,
} from './fake-coinbase/namespace-daemon.js';
import { commandOutputLimitDetail, runProductCommand } from './product-command.js';

const reasons = new WeakMap<Error, string>();

export function reportedFailure(detail: string, options?: ErrorOptions): Error {
  const failure = new Error(detail, options);
  reasons.set(failure, detail);
  return failure;
}

export function failureDetail(cause: unknown, fallback = 'scenario failed'): string {
  return (cause instanceof Error ? reasons.get(cause) : undefined) ?? fallback;
}

type Launcher =
  | 'namespace'
  | 'stendar setup'
  | 'stendar daemon start'
  | 'verification'
  | 'Installed setup'
  | 'Installed restart'
  | 'Installed intermediate stop'
  | 'Installed home stop'
  | 'Scenario command'
  | 'Nested installation command'
  | 'Nested installation stop';

const launchIssues = {
  logWrite: 'The verifier could not record the launcher log',
  absentPid: 'The namespace launcher recorded no daemon pid',
  invalidPid: 'The namespace launcher recorded an invalid daemon pid',
  unreadablePid: 'The verifier could not read the daemon pid',
  unreadableStart: 'The verifier could not read the daemon start time',
  startTime: 'Daemon start time was not proved',
  changedStart: 'The daemon start time did not match its record',
  unreadableEntry: 'The verifier could not read the daemon command line',
  unexpectedEntry: 'The daemon does not run the expected entry',
  commandOverflow: commandOutputLimitDetail,
  commandCleanup: 'The command cleanup could not be confirmed',
  commandFailure: 'The verifier could not complete command processing',
  spawn: 'The verifier could not spawn the daemon',
  previousRecord: 'The previous daemon record is unreadable',
  startup: 'The verifier could not confirm daemon startup',
  admission: 'The namespace launcher did not deliver the admission connection',
  admissionCleanup: 'The verifier could not remove the admission socket',
  observation: 'The verifier could not observe the daemon process',
  daemonCleanup: 'The verifier could not confirm daemon cleanup',
  nestedCleanup: 'Nested installation cleanup could not be confirmed',
  missingRecord: 'The launcher provided no new readable record of a started daemon',
  restartTimeout: 'Stendar daemon start timed out',
  startupNonce: 'startup nonce did not match the captured daemon',
  installationReadiness: 'the daemon in its own installation did not reach nonce-bound liveness',
  namespaceReadiness:
    'the daemon in the fake Coinbase namespace did not reach nonce-bound liveness',
  replacementReadiness: 'replacement daemon did not reach nonce-bound liveness',
} as const;

type LaunchIssue = keyof typeof launchIssues;

export class LaunchReport {
  private readonly launcher: Launcher;
  private readonly issues = new Set<LaunchIssue>();
  private readonly causes: unknown[] = [];
  private status: number | null | undefined;
  private receipt: number | undefined;

  private unfinished: { pid: number | undefined } | undefined;

  get unfinishedCommand() {
    return this.unfinished;
  }

  get exitStatus() {
    return this.status;
  }

  get namespacePid() {
    return this.receipt;
  }

  constructor(launcher: Launcher) {
    this.launcher = launcher;
  }

  get failed(): boolean {
    return (this.launcher !== 'verification' && this.status !== 0) || this.issues.size > 0;
  }

  note(issue: LaunchIssue, cause?: unknown): undefined {
    this.issues.add(issue);
    if (cause !== undefined) this.causes.push(cause);
  }

  completed(status: number | null) {
    this.status = status;
  }

  async command(command: Parameters<typeof runProductCommand>[0]) {
    try {
      return await runProductCommand({
        ...command,
        onUnfinished: (pid, overflow) => {
          this.unfinished = { pid };
          if (overflow) this.note('commandOverflow');
        },
        onClose: (status, stdout) => {
          this.status = status;
          if (
            this.launcher === 'namespace' &&
            status === namespaceFailure.pid.status &&
            stdout !== undefined
          )
            this.receipt = parseNamespacePidReceipt(stdout);
        },
      });
    } catch (cause) {
      if (this.unfinished) this.note('commandCleanup', cause);
      else if (cause instanceof Error && cause.message === commandOutputLimitDetail)
        this.note('commandOverflow', cause);
      else if (this.status !== undefined) this.note('commandFailure', cause);
      else this.causes.push(cause);
      return { kind: 'failed' as const };
    }
  }

  async run(command: Parameters<typeof runProductCommand>[0], logPrefix: string) {
    const result = await this.command(command);
    if ('kind' in result) return undefined;
    const append = (suffix: string, text: string) => {
      try {
        writeEvidenceFile(`${logPrefix}.${suffix}.log`, text, 'append');
      } catch (cause) {
        this.note('logWrite', cause);
      }
    };
    if (this.launcher === 'namespace') append('launcher', result.stdout + result.stderr);
    else {
      append('stdout', result.stdout);
      append('stderr', result.stderr);
    }
    return result;
  }

  private outcome(): string {
    if (this.launcher === 'verification') return 'Verification daemon launch failed';
    if (this.status === undefined && this.unfinished) return 'The launcher did not close';
    if (this.launcher === 'namespace') {
      return this.status === undefined
        ? 'the fake Coinbase namespace launcher could not run'
        : namespaceExitDetail(this.status);
    }
    if (this.status === undefined) return `${this.launcher} could not run`;
    if (this.status === null) return `${this.launcher} ended without an exit code`;
    return `${this.launcher} exited ${String(this.status)}`;
  }

  failure(): Error {
    const detail = [
      this.outcome(),
      ...Array.from(this.issues, (issue) => launchIssues[issue]),
    ].join('. ');
    return reportedFailure(detail, {
      cause: this.causes.length > 1 ? new AggregateError(this.causes, detail) : this.causes[0],
    });
  }
}
