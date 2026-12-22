import { existsSync, renameSync } from 'node:fs';
import { observeListenerAt, type ListenerObservation } from '@stendar/client-protocol';
import {
  daemonLeftoversPath,
  daemonRunRecordPath,
  leftoverRun,
  readDaemonRunHistory,
  writeDaemonLeftovers,
  writeDaemonRunRecord,
  type DaemonRunHistory,
  type DaemonRunHost,
  type DaemonRunRecord,
  type GoOnChoice,
  type LaunchedDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import type { HeldProcessLock } from './process-lock.js';

declare const NoDaemonTypeId: unique symbol;
declare const AcceptedUnsettledTypeId: unique symbol;
declare const QuietTypeId: unique symbol;

export interface DaemonPlace {
  readonly stateDirectory: string;
  readonly socketPath: string;
}

export interface NoDaemon {
  readonly [NoDaemonTypeId]: true;
  readonly place: DaemonPlace;
}

export interface AcceptedUnsettled {
  readonly [AcceptedUnsettledTypeId]: true;
  readonly place: DaemonPlace;
}

export interface Quiet {
  readonly [QuietTypeId]: true;
}

export type Unsettled =
  | {
      readonly what: 'process';
      readonly run: LaunchedDaemonRunRecord;
      readonly evidence: 'there' | 'unconfirmed';
      readonly detail: string;
    }
  | { readonly what: 'record'; readonly path: string; readonly detail: string }
  | {
      readonly what: 'socket';
      readonly path: string;
      readonly evidence: 'answers' | 'unconfirmed';
      readonly detail: string;
    }
  | { readonly what: 'service'; readonly state: string; readonly detail: string }
  | { readonly what: 'launch'; readonly detail: string };

export type SomeUnsettled = readonly [Unsettled, ...Unsettled[]];

export type DaemonPresence =
  | { readonly kind: 'runs'; readonly run: LaunchedDaemonRunRecord }
  | { readonly kind: 'unsettled'; readonly unsettled: SomeUnsettled }
  | { readonly kind: 'absent'; readonly proof: NoDaemon };

export type LaunchGround = Exclude<DaemonPresence, { readonly kind: 'runs' }>;

export const groundOf = (presence: DaemonPresence): LaunchGround =>
  presence.kind === 'runs'
    ? {
        kind: 'unsettled',
        unsettled: [
          {
            what: 'process',
            run: presence.run,
            evidence: 'there',
            detail: `daemon process ${String(presence.run.pid)} from an earlier start still runs`,
          },
        ],
      }
    : presence;

export type ObserveListener = (socketPath: string) => Promise<ListenerObservation>;

const listenerTimeoutMs = 5_000;

export const observeListener: ObserveListener = (socketPath) =>
  observeListenerAt(socketPath, AbortSignal.timeout(listenerTimeoutMs));

const proofs = new WeakMap<object, HeldProcessLock>();
const acceptances = new WeakMap<object, HeldProcessLock>();

const isNoDaemon = (value: object): value is NoDaemon => proofs.has(value);

const isAcceptedUnsettled = (value: object): value is AcceptedUnsettled => acceptances.has(value);

const placeOf = ({ stateDirectory, socketPath }: DaemonPlace): DaemonPlace =>
  Object.freeze({ stateDirectory, socketPath });

const proveNoDaemon = (lock: HeldProcessLock, place: DaemonPlace): NoDaemon => {
  lock.requireHeld();
  const proof = Object.freeze({ place: placeOf(place) });
  proofs.set(proof, lock);
  if (!isNoDaemon(proof)) throw new TypeError('the proof that no daemon runs was not recorded');
  return proof;
};

export const spendGround = (
  lock: HeldProcessLock,
  ground: NoDaemon | AcceptedUnsettled,
  place: DaemonPlace,
): void => {
  lock.requireHeld();
  const issued = proofs.get(ground) ?? acceptances.get(ground);
  if (
    issued !== lock ||
    ground.place.stateDirectory !== place.stateDirectory ||
    ground.place.socketPath !== place.socketPath
  ) {
    throw new TypeError(
      `no current check shows that no daemon runs on ${place.stateDirectory} and ${place.socketPath}`,
    );
  }
  proofs.delete(ground);
  acceptances.delete(ground);
};

const unsettledSocket = (path: string, listener: ListenerObservation): readonly Unsettled[] => {
  switch (listener.kind) {
    case 'absent':
      return [];
    case 'answers':
      return [
        {
          what: 'socket',
          path,
          evidence: 'answers',
          detail: `a process answers on the daemon socket ${path}`,
        },
      ];
    case 'unknown':
      return [
        {
          what: 'socket',
          path,
          evidence: 'unconfirmed',
          detail: `the daemon socket ${path} could not be checked: ${listener.detail}`,
        },
      ];
  }
};

const unreadable = (path: string): Unsettled => ({
  what: 'record',
  path,
  detail: `the run record ${path} cannot be read`,
});

const missingRecord = (path: string): Unsettled => ({
  what: 'record',
  path,
  detail: `the run record ${path} is missing`,
});

const unreadableRecords = (
  stateDirectory: string,
  history: DaemonRunHistory,
): readonly Unsettled[] => [
  ...(history.latest.kind === 'unreadable'
    ? [unreadable(daemonRunRecordPath(stateDirectory))]
    : []),
  ...(history.leftovers.kind === 'unreadable'
    ? [unreadable(daemonLeftoversPath(stateDirectory))]
    : []),
];

const recordedRuns = (history: DaemonRunHistory): readonly DaemonRunRecord[] => [
  ...(history.latest.kind === 'present' ? [history.latest.record] : []),
  ...(history.leftovers.kind === 'present' ? history.leftovers.leftovers.runs : []),
];

const processKey = ({ pid, startTimeTicks, boot }: LaunchedDaemonRunRecord): string =>
  JSON.stringify([pid, startTimeTicks, boot]);

export type LeftProcess = Extract<Unsettled, { readonly what: 'process' }>;

export const runsLeft = (
  runs: readonly DaemonRunRecord[],
  host: DaemonRunHost,
): readonly LeftProcess[] => {
  const left = new Map<string, LeftProcess>();
  for (const record of runs) {
    const found = leftoverRun(record, host);
    if (found.kind === 'gone' || left.has(processKey(found.run))) continue;
    left.set(processKey(found.run), {
      what: 'process',
      run: found.run,
      evidence: found.evidence,
      detail: found.detail,
    });
  }
  return [...left.values()];
};

export const processesLeft = (
  stateDirectory: string,
  host: DaemonRunHost,
): readonly LeftProcess[] => runsLeft(recordedRuns(readDaemonRunHistory(stateDirectory)), host);

const some = (found: readonly Unsettled[]): SomeUnsettled | undefined => {
  const [first, ...rest] = found;
  return first === undefined ? undefined : [first, ...rest];
};

export const settleDaemon = async (input: {
  readonly lock: HeldProcessLock;
  readonly place: DaemonPlace;
  readonly host: DaemonRunHost;
  readonly observeListener?: ObserveListener | undefined;
  readonly alsoUnsettled?: readonly Unsettled[];
  readonly seen?: readonly LaunchedDaemonRunRecord[];
  readonly recordExpected?: boolean;
}): Promise<DaemonPresence> => {
  const { lock, place, host } = input;
  const { stateDirectory, socketPath } = place;
  const listener = await (input.observeListener ?? observeListener)(socketPath);
  const history = readDaemonRunHistory(stateDirectory);
  const processes = runsLeft([...recordedRuns(history), ...(input.seen ?? [])], host);
  const latest = history.latest.kind === 'present' ? history.latest.record : undefined;
  const running = processes.find(
    ({ run, evidence }) => run === latest && run.end.kind === 'started' && evidence === 'there',
  );
  if (running !== undefined) return { kind: 'runs', run: running.run };
  const unsettled = some([
    ...unreadableRecords(stateDirectory, history),
    ...(input.recordExpected === true && history.latest.kind === 'absent'
      ? [missingRecord(daemonRunRecordPath(stateDirectory))]
      : []),
    ...processes,
    ...(input.alsoUnsettled ?? []),
    ...unsettledSocket(socketPath, listener),
  ]);
  return unsettled === undefined
    ? { kind: 'absent', proof: proveNoDaemon(lock, place) }
    : { kind: 'unsettled', unsettled };
};

export const findingOf = (unsettled: Unsettled): string => {
  switch (unsettled.what) {
    case 'process':
      return `process:${String(unsettled.run.pid)}`;
    case 'service':
      return `service:${unsettled.state}`;
    case 'record':
    case 'socket':
    case 'launch':
      return unsettled.what;
  }
};

const findingPattern = /^(?:process:[1-9][0-9]{0,9}|record|socket|service:[a-z-]{1,32})$/u;

export const isFinding = (value: string): boolean => findingPattern.test(value);

export const findingsOf = (unsettled: readonly Unsettled[]): readonly string[] => [
  ...new Set(unsettled.map(findingOf)),
];

export const despiteOptions = (unsettled: readonly Unsettled[]): string =>
  findingsOf(unsettled)
    .map((finding) => `--despite ${finding}`)
    .join(' ');

export const detailsOf = (unsettled: readonly Unsettled[]): string =>
  unsettled.map(({ detail }) => detail).join('; ');

const keptHistory = (
  stateDirectory: string,
): {
  readonly runs: readonly LaunchedDaemonRunRecord[];
  readonly choices: readonly GoOnChoice[];
} => {
  const { leftovers } = readDaemonRunHistory(stateDirectory);
  return leftovers.kind === 'present' ? leftovers.leftovers : { runs: [], choices: [] };
};

const setAside = (path: string): void => {
  if (existsSync(path)) renameSync(path, `${path}.unreadable-${String(Date.now())}`);
};

const setAsideUnreadable = (unsettled: readonly Unsettled[]): void => {
  for (const item of unsettled) if (item.what === 'record') setAside(item.path);
};

const keepUnsettled = (
  stateDirectory: string,
  runs: readonly LaunchedDaemonRunRecord[],
  choices: readonly GoOnChoice[] = [],
): void => {
  const kept = keptHistory(stateDirectory);
  if (runs.length === 0 && kept.runs.length === 0 && choices.length === 0) return;
  if (readDaemonRunHistory(stateDirectory).leftovers.kind === 'unreadable') {
    setAside(daemonLeftoversPath(stateDirectory));
  }
  writeDaemonLeftovers(stateDirectory, { runs, choices: [...kept.choices, ...choices] });
};

const runsOf = (unsettled: readonly Unsettled[]): readonly LaunchedDaemonRunRecord[] =>
  unsettled.flatMap((item) => (item.what === 'process' ? [item.run] : []));

const choicesOf = (
  command: GoOnChoice['command'],
  findings: readonly string[],
): readonly GoOnChoice[] => {
  const at = new Date().toISOString();
  return findings.map((finding) => ({ at, command, despite: finding }));
};

export const recordGoOn = (input: {
  readonly lock: HeldProcessLock;
  readonly stateDirectory: string;
  readonly command: GoOnChoice['command'];
  readonly despite: readonly Unsettled[];
  readonly left: readonly Unsettled[];
}): void => {
  const { lock, stateDirectory, command, despite, left } = input;
  lock.requireHeld();
  if (despite.length === 0) return;
  setAsideUnreadable(despite);
  keepUnsettled(stateDirectory, runsOf(left), choicesOf(command, findingsOf(despite)));
};

export const covers = (despite: readonly string[], unsettled: readonly Unsettled[]): boolean =>
  findingsOf(unsettled).every((finding) => despite.includes(finding));

export const acceptUnsettled = (input: {
  readonly lock: HeldProcessLock;
  readonly place: DaemonPlace;
  readonly unsettled: SomeUnsettled;
  readonly despite: readonly string[];
  readonly command: GoOnChoice['command'];
}): AcceptedUnsettled | undefined => {
  const { lock, place, unsettled, despite, command } = input;
  const { stateDirectory } = place;
  if (!covers(despite, unsettled)) return undefined;
  lock.requireHeld();
  if (existsSync(stateDirectory)) {
    recordGoOn({ lock, stateDirectory, command, despite: unsettled, left: unsettled });
  }
  const accepted = Object.freeze({ place: placeOf(place) });
  acceptances.set(accepted, lock);
  return isAcceptedUnsettled(accepted) ? accepted : undefined;
};

export interface RunLedger {
  readonly write: (record: DaemonRunRecord) => void;
}

export const openRunLedger = (input: {
  readonly lock: HeldProcessLock;
  readonly place: DaemonPlace;
  readonly ground: LaunchGround;
}): RunLedger => {
  const { lock, place, ground } = input;
  const { stateDirectory } = place;
  if (ground.kind === 'absent') {
    spendGround(lock, ground.proof, place);
    keepUnsettled(stateDirectory, []);
  } else {
    lock.requireHeld();
    setAsideUnreadable(ground.unsettled);
    keepUnsettled(stateDirectory, runsOf(ground.unsettled));
  }
  return {
    write: (record) => {
      lock.requireHeld();
      writeDaemonRunRecord(stateDirectory, record);
    },
  };
};

const quietValues = new WeakSet<object>();

const isQuiet = <T extends object>(value: T): value is T & Quiet => quietValues.has(value);

export const reportQuiet = <T extends object>(input: {
  readonly lock: HeldProcessLock;
  readonly proof: NoDaemon;
  readonly value: T;
  readonly stopped?: LaunchedDaemonRunRecord | undefined;
  readonly writeRunRecord?: ((stateDirectory: string, record: DaemonRunRecord) => void) | undefined;
}): T & Quiet => {
  const { lock, proof, value, stopped } = input;
  const { stateDirectory } = proof.place;
  spendGround(lock, proof, proof.place);
  if (stopped !== undefined) {
    (input.writeRunRecord ?? writeDaemonRunRecord)(stateDirectory, {
      ...stopped,
      end: { kind: 'stopped' },
    });
  }
  keepUnsettled(stateDirectory, []);
  quietValues.add(value);
  if (!isQuiet(value)) throw new TypeError('the result that no daemon runs was not recorded');
  return value;
};
