import { appendFileSync } from 'node:fs';

import { namespaceExitDetail } from './fake-coinbase/namespace-daemon.js';
import type { ProductCommandResult } from './product-command.js';

type Launcher = 'namespace' | 'stendar setup' | 'stendar daemon start';

const launchIssues = {
  logWrite: 'The verifier could not record the launcher log',
  absentPid: 'The namespace launcher recorded no daemon pid',
  invalidPid: 'The namespace launcher recorded an invalid daemon pid',
  unreadablePid: 'The verifier could not read the daemon pid',
  startTime: 'Daemon start time was not proved',
  unexpectedEntry: 'The daemon in the mount namespace does not run the expected entry',
  startup: 'The verifier could not confirm daemon startup',
  admissionCleanup: 'The verifier could not remove the admission socket',
  daemonCleanup: 'The verifier could not confirm daemon cleanup',
  missingRecord: 'The launcher provided no new readable record of a started daemon',
  restartTimeout: 'Stendar daemon start timed out',
} as const;

type LaunchIssue = keyof typeof launchIssues;

export class LaunchReport {
  private readonly launcher: Launcher;
  private readonly issues = new Set<LaunchIssue>();
  private readonly causes: unknown[] = [];
  private status: number | null | undefined;

  constructor(launcher: Launcher) {
    this.launcher = launcher;
  }

  get failed(): boolean {
    return this.status !== 0 || this.issues.size > 0;
  }

  note(issue: LaunchIssue, cause?: unknown): undefined {
    this.issues.add(issue);
    if (cause !== undefined) this.causes.push(cause);
  }

  complete(result: ProductCommandResult, logPrefix: string): void {
    this.status = result.status;
    const append = (suffix: string, text: string) => {
      try {
        appendFileSync(`${logPrefix}.${suffix}.log`, text, { mode: 0o600 });
      } catch (cause) {
        this.note('logWrite', cause);
      }
    };
    if (this.launcher === 'namespace') append('launcher', result.stdout + result.stderr);
    else {
      append('stdout', result.stdout);
      append('stderr', result.stderr);
    }
  }

  private outcome(): string {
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
    if (this.causes.length > 1)
      return new AggregateError(this.causes, detail, { cause: this.causes[0] });
    return new Error(detail, { cause: this.causes[0] });
  }
}
