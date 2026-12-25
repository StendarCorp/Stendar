export type StopRequest =
  | { readonly kind: 'daemon-stop'; readonly pid: number }
  | { readonly kind: 'service-stop' };

export type DaemonLaunch = { readonly kind: 'daemon-start' } | { readonly kind: 'service-start' };

export interface DataMove {
  readonly directory: 'state' | 'config';
  readonly from: string;
  readonly to: string;
}

export type DaemonChange =
  | {
      readonly kind:
        | 'run-history'
        | 'daemon-log'
        | 'setup-release'
        | 'custody'
        | 'lock-marker'
        | 'unlock-credential'
        | 'service-enable'
        | 'service-disable'
        | 'service-reset'
        | 'unit-reload';
    }
  | { readonly kind: 'own-file' | 'placed' | 'removed'; readonly path: string }
  | { readonly kind: 'account'; readonly name: string }
  | ({ readonly kind: 'moved-aside' | 'moved-back' } & DataMove);

export interface RecordedChange {
  readonly change: DaemonChange | DaemonLaunch | StopRequest;
  readonly outcome: 'done' | 'unfinished' | 'ended';
}

export class ChangesMade {
  readonly #entries: readonly RecordedChange[];

  constructor(entries: readonly RecordedChange[]) {
    this.#entries = entries;
  }

  get entries(): readonly RecordedChange[] {
    return [...this.#entries];
  }

  outcomeOf(kind: RecordedChange['change']['kind']): RecordedChange['outcome'] | undefined {
    return this.#entries.findLast(({ change }) => change.kind === kind)?.outcome;
  }
}

export interface BegunChange {
  readonly settle: (outcome: Exclude<RecordedChange['outcome'], 'unfinished'>) => void;
}

export class ChangeRecord {
  readonly #entries: RecordedChange[] = [];
  readonly made = new ChangesMade(this.#entries);

  begin(change: RecordedChange['change']): BegunChange {
    const index = this.#entries.push({ change, outcome: 'unfinished' }) - 1;
    return {
      settle: (outcome) => {
        this.#entries[index] = { change, outcome };
      },
    };
  }
}
