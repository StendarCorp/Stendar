import type { ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import {
  custodyRecordPath,
  daemonLogPath,
  daemonRunRecordPath,
} from '@stendar/client-protocol/installation';
import type { RecordedChange } from '@stendar/client-protocol/no-daemon';
import { daemonLockFile, setupReleaseRecordPath } from '@stendar/control/lifecycle';
import { expect } from 'vitest';
import { composedDaemonStartLockPath } from '../src/integration/child-env.js';
import { treeEntries } from './file-tree.js';

export interface Computer {
  readonly root: string;
  readonly stateDirectory: string;
  readonly configDirectory: string;
  readonly credentialDirectory?: string;
  readonly runtimeDirectory?: string;
  readonly programDirectory?: string;
  readonly target?: ChildProcess;
  readonly launched: () => readonly ChildProcess[];
  readonly calls: () => readonly string[];
}

export type Tree = ReadonlyMap<string, string>;

const lockFiles = [daemonLockFile, path.basename(composedDaemonStartLockPath('/'))];

const isLockFile = (entry: string): boolean =>
  lockFiles.some((name) => path.basename(entry).startsWith(name)) || /\block\b/u.test(entry);

const contentsOf = (location: string): string => {
  const info = lstatSync(location);
  if (info.isSymbolicLink()) return `link ${readlinkSync(location)}`;
  if (info.isDirectory()) return 'directory';
  return info.isFile() ? `file ${readFileSync(location, 'utf8')}` : 'special';
};

export const treeOf = (root: string): Tree =>
  new Map(
    treeEntries(root)
      .filter((entry) => !isLockFile(entry))
      .map((entry) => [path.join(root, entry), contentsOf(path.join(root, entry))]),
  );

const isWithin = (entry: string, directory: string): boolean =>
  entry === directory || entry.startsWith(`${directory}${path.sep}`);

const holdsFiles = (tree: Tree, directory: string): boolean =>
  [...tree].some(([entry, contents]) => contents !== 'directory' && isWithin(entry, directory));

const differences = (computer: Computer, before: Tree, after: Tree): readonly string[] => {
  const lockHomes = [computer.stateDirectory, computer.programDirectory].filter(
    (directory) => directory !== undefined,
  );
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (entry) =>
      before.get(entry) !== after.get(entry) &&
      !(
        !before.has(entry) &&
        !holdsFiles(after, entry) &&
        lockHomes.some((directory) => isWithin(directory, entry))
      ),
  );
};

const hasExited = ({ exitCode, signalCode }: ChildProcess): boolean =>
  exitCode !== null || signalCode !== null;

const pathsOf = (computer: Computer, { change }: RecordedChange): readonly string[] => {
  const { stateDirectory, configDirectory, credentialDirectory, runtimeDirectory } = computer;
  switch (change.kind) {
    case 'run-history':
      return [daemonRunRecordPath(stateDirectory)];
    case 'daemon-log':
      return [daemonLogPath(stateDirectory)];
    case 'setup-release':
      return [setupReleaseRecordPath(configDirectory)];
    case 'custody':
      return [custodyRecordPath(configDirectory)];
    case 'unlock-credential':
      return credentialDirectory === undefined ? [] : [credentialDirectory];
    case 'own-file':
    case 'placed':
    case 'removed':
      return [change.path];
    case 'moved-aside':
    case 'moved-back':
      return [change.from, change.to];
    case 'daemon-start':
      return [daemonRunRecordPath(stateDirectory), daemonLogPath(stateDirectory)];
    case 'service-start':
    case 'service-stop':
      return runtimeDirectory === undefined ? [] : [runtimeDirectory];
    case 'daemon-stop':
    case 'service-enable':
    case 'service-disable':
    case 'service-reset':
    case 'unit-reload':
    case 'account':
      return [];
  }
};

const callOf = {
  'service-enable': 'systemctl enable ',
  'service-disable': 'systemctl disable ',
  'service-reset': 'systemctl reset-failed ',
  'unit-reload': 'systemctl daemon-reload',
  'service-start': 'systemctl start ',
  'service-stop': 'systemctl stop ',
} as const;

const isCalled = (computer: Computer, words: string): boolean =>
  computer.calls().some((call) => call.startsWith(words));

const isTrue = (
  computer: Computer,
  after: Tree,
  entries: readonly RecordedChange[],
  entry: RecordedChange,
): boolean => {
  const { change } = entry;
  switch (change.kind) {
    case 'run-history':
    case 'daemon-log':
    case 'setup-release':
    case 'custody':
      return pathsOf(computer, entry).every(
        (file) => after.has(file) || entries.some((other) => other.change.kind === 'moved-aside'),
      );
    case 'placed':
      return after.has(change.path);
    case 'removed':
      return !after.has(change.path);
    case 'moved-aside':
      return (
        entries.some(
          (other) => other.change.kind === 'moved-back' && other.change.from === change.from,
        ) ||
        (after.has(change.to) && !holdsFiles(after, change.from))
      );
    case 'moved-back':
      return after.has(change.from) && !after.has(change.to);
    case 'own-file':
    case 'unlock-credential':
      return true;
    case 'account':
      return computer.calls().some((call) => /^(?:user|group)add /u.test(call));
    case 'service-enable':
    case 'service-disable':
    case 'service-reset':
    case 'unit-reload':
    case 'service-start':
    case 'service-stop':
      return isCalled(computer, callOf[change.kind]);
    case 'daemon-start':
      return (
        computer.launched().length > 0 &&
        (entry.outcome !== 'ended' || computer.launched().some(hasExited))
      );
    case 'daemon-stop':
      return computer.target?.pid === change.pid || computer.launched().some(hasExited);
  }
};

const kindsOf = (entries: readonly RecordedChange[]): ReadonlySet<string> =>
  new Set(entries.map(({ change }) => change.kind));

export const expectRecordIsTrue = (input: {
  readonly computer: Computer;
  readonly entries: readonly RecordedChange[];
  readonly before: Tree;
  readonly after: Tree;
}): void => {
  const { computer, entries, before, after } = input;
  const recorded = entries.flatMap((entry) =>
    pathsOf(computer, entry).map((known) => ({ known, alone: entry.change.kind === 'own-file' })),
  );
  const unexplained = differences(computer, before, after).filter(
    (entry) =>
      !recorded.some(
        ({ known, alone }) =>
          (alone ? entry === known : isWithin(entry, known)) ||
          (after.get(entry) === 'directory' && isWithin(known, entry)),
      ),
  );
  expect(unexplained).toEqual([]);
  expect(
    entries.filter(
      (entry) => entry.outcome !== 'unfinished' && !isTrue(computer, after, entries, entry),
    ),
  ).toEqual([]);
  const kinds = kindsOf(entries);
  const unrecordedCalls = Object.entries(callOf).filter(
    ([kind, words]) => isCalled(computer, words) && !kinds.has(kind),
  );
  expect(unrecordedCalls).toEqual([]);
  expect(isCalled(computer, 'useradd ') || isCalled(computer, 'groupadd ')).toBe(
    kinds.has('account'),
  );
  if (computer.launched().length > 0) expect(kinds.has('daemon-start')).toBe(true);
};

interface Claim {
  readonly words: RegExp;
  readonly holds: (facts: {
    readonly computer: Computer;
    readonly entries: readonly RecordedChange[];
    readonly changed: readonly string[];
    readonly after: Tree;
    readonly found: RegExpExecArray;
  }) => boolean;
}

const isStarted = (computer: Computer): boolean =>
  computer.launched().length > 0 || isCalled(computer, callOf['service-start']);

const hasEnded = (child: ChildProcess | undefined): boolean =>
  child === undefined || hasExited(child);

const namedPaths = (listed: string | undefined): readonly string[] =>
  (listed ?? '').split(/, | and /u).map((word) => word.replaceAll("'", ''));

const claims: readonly Claim[] = [
  {
    words: /started nothing/u,
    holds: ({ computer }) => !isStarted(computer),
  },
  {
    words: /did not enable or start the service/u,
    holds: ({ computer }) =>
      !isCalled(computer, callOf['service-enable']) && !isCalled(computer, callOf['service-start']),
  },
  {
    words: /The service did not come back locked/u,
    holds: ({ computer }) => !isCalled(computer, callOf['service-start']),
  },
  {
    words: /started a daemon and ended it again/u,
    holds: ({ computer }) => computer.launched().length > 0 && computer.launched().every(hasExited),
  },
  {
    words: /asked systemd to start the service/u,
    holds: ({ computer }) => isCalled(computer, callOf['service-start']),
  },
  {
    words: /sent no signal|Nothing was unlocked/u,
    holds: ({ computer, entries }) =>
      !kindsOf(entries).has('daemon-stop') &&
      (computer.target === undefined || !hasExited(computer.target)),
  },
  {
    words: /sent the stop signal to daemon process (\d+)/u,
    holds: ({ computer, found }) =>
      String(computer.target?.pid) === found[1] && hasEnded(computer.target),
  },
  {
    words: /asked systemd to stop the service/u,
    holds: ({ computer }) => isCalled(computer, callOf['service-stop']),
  },
  {
    words: /enabled the service but did not start it/u,
    holds: ({ computer }) =>
      isCalled(computer, callOf['service-enable']) && !isCalled(computer, callOf['service-start']),
  },
  {
    words: /Stendar (?:asked systemd to stop the service and )?(?:changed|moved|removed) nothing/u,
    holds: ({ changed }) => changed.length === 0,
  },
  {
    words: /changed no program file/u,
    holds: ({ entries }) =>
      !entries.some(({ change }) => change.kind === 'placed' || change.kind === 'removed'),
  },
  {
    words: /(?<!began to )put (.+?) in place/u,
    holds: ({ after, found }) => namedPaths(found[1]).every((entry) => after.has(entry)),
  },
  {
    words: /(?:, |and |Stendar )removed (\/.+?)(?: and began|, and may)/u,
    holds: ({ after, found }) => namedPaths(found[1]).every((entry) => !after.has(entry)),
  },
  {
    words: /moved the old (?:state|config) from (\S+) to ([^\s,]+)/u,
    holds: ({ after, found }) => !holdsFiles(after, found[1] ?? '') && after.has(found[2] ?? ''),
  },
  {
    words: /it is locked again/u,
    holds: ({ computer }) => computer.launched().some((child) => !hasExited(child)),
  },
  {
    words: /The service runs locked again/u,
    holds: ({ computer }) => isCalled(computer, callOf['service-start']),
  },
  {
    words: /Nothing runs now/u,
    holds: ({ computer }) => hasEnded(computer.target) && computer.launched().every(hasExited),
  },
];

const mustBeTold = (computer: Computer, entries: readonly RecordedChange[]): readonly string[] => {
  const back = entries.flatMap(({ change, outcome }) =>
    change.kind === 'moved-back' && outcome === 'done' ? [change.from] : [],
  );
  return entries.flatMap(({ change }) => {
    if (change.kind === 'placed' || change.kind === 'removed') return [change.path];
    if (change.kind === 'moved-aside' && !back.includes(change.from) && isAt(change.to)) {
      return [change.from, change.to];
    }
    return change.kind === 'account' && isCalled(computer, 'useradd ') ? [change.name] : [];
  });
};

const isAt = (entry: string): boolean => lstatSync(entry, { throwIfNoEntry: false }) !== undefined;

export const expectSentenceIsTrue = (input: {
  readonly computer: Computer;
  readonly entries: readonly RecordedChange[];
  readonly before: Tree;
  readonly after: Tree;
  readonly sentence: string;
}): void => {
  const { computer, entries, before, after, sentence } = input;
  const facts = { computer, entries, after, changed: differences(computer, before, after) };
  const made = claims.flatMap((claim) =>
    [...sentence.matchAll(new RegExp(claim.words, 'gu'))].map((found) => ({ claim, found })),
  );
  expect(made.length, sentence).toBeGreaterThan(0);
  expect(
    made
      .filter(({ claim, found }) => !claim.holds({ ...facts, found }))
      .map(({ found }) => found[0]),
    sentence,
  ).toEqual([]);
  const report =
    sentence.split('\n').findLast((line) => line.includes('could not rely on the daemon lock')) ??
    sentence;
  for (const told of mustBeTold(computer, entries)) expect(report).toContain(told);
};
