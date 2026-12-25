import type { ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import {
  custodyRecordPath,
  daemonLogPath,
  daemonRunRecordPath,
} from '@stendar/client-protocol/installation';
import type { RecordedChange } from '@stendar/client-protocol/no-daemon';
import {
  daemonLockFile,
  setupReleaseRecordPath,
  SYSTEM_INSTALLATION,
} from '@stendar/control/lifecycle';
import { expect } from 'vitest';
import { composedDaemonStartLockPath } from '../src/integration/child-env.js';
import { treeEntries } from './file-tree.js';

export interface Computer {
  readonly root: string;
  readonly stateDirectory: string;
  readonly configDirectory: string;
  readonly credentialDirectory?: string;
  readonly runtimeDirectory?: string;
  readonly leftoverMarkerStays?: boolean;
  readonly programDirectory?: string;
  readonly target?: ChildProcess;
  readonly targetHadEnded?: boolean;
  readonly launched: () => readonly ChildProcess[];
  readonly brokenLaunches?: () => number;
  readonly commands: () => readonly { readonly line: string; readonly code: number }[];
  readonly service?: () => { readonly state: string; readonly locked: boolean };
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
    case 'lock-marker':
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

const codesFor = (computer: Computer, words: string): readonly number[] =>
  computer.commands().flatMap(({ line, code }) => (line.startsWith(words) ? [code] : []));

const isCalled = (computer: Computer, words: string): boolean =>
  codesFor(computer, words).length > 0;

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
    case 'lock-marker':
      return (
        isCalled(computer, callOf['service-start']) ||
        pathsOf(computer, entry).every((directory) => !holdsFiles(after, directory))
      );
    case 'own-file':
    case 'unlock-credential':
      return true;
    case 'account':
      return codesFor(
        computer,
        change.name === SYSTEM_INSTALLATION.serviceAccount ? 'useradd ' : 'groupadd ',
      ).includes(0);
    case 'service-enable':
    case 'service-disable':
    case 'service-reset':
    case 'unit-reload':
    case 'service-start':
    case 'service-stop':
      return codesFor(computer, callOf[change.kind]).includes(0);
    case 'daemon-start':
      return (
        computer.launched().length > 0 &&
        (entry.outcome !== 'ended' || computer.launched().some(hasExited))
      );
    case 'daemon-stop':
      return (
        computer.launched().some(hasExited) ||
        (computer.target?.pid === change.pid && computer.targetHadEnded !== true)
      );
  }
};

const isUnfinished = (computer: Computer, { change }: RecordedChange): boolean => {
  switch (change.kind) {
    case 'service-enable':
    case 'service-disable':
    case 'service-reset':
    case 'unit-reload':
    case 'service-start':
    case 'service-stop':
      return codesFor(computer, callOf[change.kind]).some((code) => code !== 0);
    case 'daemon-stop':
      return computer.targetHadEnded === true;
    case 'lock-marker':
      return computer.leftoverMarkerStays === true;
    case 'daemon-start':
      return (computer.brokenLaunches?.() ?? 0) > 0;
    case 'account':
    case 'custody':
    case 'daemon-log':
    case 'moved-aside':
    case 'moved-back':
    case 'own-file':
    case 'placed':
    case 'removed':
    case 'run-history':
    case 'setup-release':
    case 'unlock-credential':
      return false;
  }
};

const countOf = (computer: Computer, words: string, succeeded: boolean): number =>
  codesFor(computer, words).filter((code) => (code === 0) === succeeded).length;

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
    entries.filter((entry) =>
      entry.outcome === 'unfinished'
        ? !isUnfinished(computer, entry)
        : !isTrue(computer, after, entries, entry),
    ),
  ).toEqual([]);
  const kinds = kindsOf(entries);
  const outcomesOf = (kind: string) =>
    entries.flatMap(({ change, outcome }) => (change.kind === kind ? [outcome] : []));
  for (const [kind, words] of Object.entries(callOf)) {
    const outcomes = outcomesOf(kind);
    expect({
      kind,
      done: outcomes.filter((outcome) => outcome === 'done').length,
      unfinished: outcomes.filter((outcome) => outcome === 'unfinished').length,
    }).toEqual({
      kind,
      done: countOf(computer, words, true),
      unfinished: countOf(computer, words, false),
    });
  }
  expect(isCalled(computer, 'useradd ') || isCalled(computer, 'groupadd ')).toBe(
    kinds.has('account'),
  );
  if (computer.launched().length > 0) expect(kinds.has('daemon-start')).toBe(true);
};

interface Facts {
  readonly computer: Computer;
  readonly entries: readonly RecordedChange[];
  readonly changed: readonly string[];
  readonly after: Tree;
  readonly lost: boolean;
}

interface Claim {
  readonly words: RegExp;
  readonly holds: (facts: Facts & { readonly found: readonly string[] }) => boolean;
}

const hasEnded = (child: ChildProcess | undefined): boolean =>
  child === undefined || hasExited(child);

const namedPaths = (listed: string | undefined): readonly string[] =>
  (listed ?? '').split(/, | and /u).map((word) => word.replaceAll("'", ''));

const asksFor =
  (...kinds: readonly (keyof typeof callOf)[]): Claim['holds'] =>
  ({ computer }) =>
    kinds.every((kind) => isCalled(computer, callOf[kind]));

const always: Claim['holds'] = () => true;

const stateNow = ({ computer }: Facts): string | undefined => computer.service?.().state;

const daemonsNow = ({ computer }: Facts) => ({
  started: computer.launched().length > 0,
  runs: computer.launched().some((child) => !hasExited(child)),
});

const isRecorded = (
  { entries }: Facts,
  kind: RecordedChange['change']['kind'],
  outcome: RecordedChange['outcome'],
): boolean => entries.some((entry) => entry.change.kind === kind && entry.outcome === outcome);

const program = '(?:sudo )?stendar(?: [a-z-]+)+';
const again = `(?:, then (?:run \`?${program}\`?(?: again)?|move \\S+ back to \\S+(?:, move \\S+ back to \\S+)* and run ${program}(?: --set-aside-old-data)? again|stop it again|start it again|run setup again))`;
const unitStatus = 'systemctl status stendar\\.service';

const steps: readonly RegExp[] = [
  new RegExp(
    `^Find the program that removes or replaces that file, or that ends stendar commands, and stop it${again}?\\.$`,
    'u',
  ),
  new RegExp(
    `^Read the reason with \`?${unitStatus}\`?(?:, or restart this computer)?${again}?\\.$`,
    'u',
  ),
  new RegExp(`^Read the reason with sudo tail \\S+(?: and ${unitStatus})?${again}?\\.$`, 'u'),
  new RegExp(
    `^(?:Run|Check it with) \`?${program}\`?(?: to (?:try|look) again)?${again}?\\.$`,
    'u',
  ),
  /^Run `stendar daemon start --locked` and then `stendar daemon unlock`, or run `stendar daemon start` at a terminal\.$/u,
  /^Run `stendar doctor` for the next step\.$/u,
  /^The old directories hold the agent credential files and any encrypted secret file\.$/u,
  /^When you no longer need the old files, revoke the old Coinbase API key at Coinbase and delete them\.$/u,
  /^Run stendar setup to set Stendar up again, then stendar mcp setup for each AI client\.$/u,
];

const serviceStates = '(active|activating|deactivating|failed|inactive|unknown)';

const doneToFiles: readonly Claim[] = [
  {
    words: /^(?:changed|moved|removed) nothing$/u,
    holds: ({ changed }) => changed.length === 0,
  },
  {
    words: /^changed no program file$/u,
    holds: ({ entries }) =>
      !entries.some(({ change }) => change.kind === 'placed' || change.kind === 'removed'),
  },
  {
    words: /^put (.+) in place$/u,
    holds: ({ after, found }) => namedPaths(found[1]).every((entry) => after.has(entry)),
  },
  {
    words: /^removed (\/.+)$/u,
    holds: ({ after, found }) => namedPaths(found[1]).every((entry) => !after.has(entry)),
  },
  {
    words: /^moved the old (?:state|config) from (\S+) to (\S+)$/u,
    holds: ({ after, found }) => !holdsFiles(after, found[1] ?? '') && after.has(found[2] ?? ''),
  },
  {
    words: /^created the (group|account) (\S+)$/u,
    holds: ({ computer, found }) =>
      computer
        .commands()
        .some(
          ({ line, code }) =>
            code === 0 &&
            line.startsWith(found[1] === 'group' ? 'groupadd ' : 'useradd ') &&
            line.endsWith(` ${found[2] ?? ''}`),
        ),
  },
  { words: /^asked systemd to stop the service$/u, holds: asksFor('service-stop') },
  {
    words: /^asked systemd not to start the service any more$/u,
    holds: asksFor('service-disable'),
  },
];

const claimIn = (claims: readonly Claim[], said: string, facts: Facts): boolean =>
  claims.some(({ words, holds }) => {
    const found = words.exec(said);
    return found !== null && holds({ ...facts, found });
  });

const actionsIn = (listed: string): readonly string[] =>
  listed.split(
    /(?:, | and )(?=changed |moved |removed |put |created the |asked systemd |began to )/u,
  );

const claims: readonly Claim[] = [
  ...steps.map((words) => ({ words, holds: always })),
  {
    words:
      /^Stendar could not rely on the daemon lock (\S+), because (?:its file was removed or replaced|its file was removed while Stendar opened it|its file was replaced each time Stendar opened it|the process that held it ended|the process that locks it was ended|\S+ appeared meanwhile)\.$/u,
    holds: ({ lost }) => lost,
  },
  {
    words: /^Stendar (.+?)(, and may not have finished)?\.$/u,
    holds: (facts) => {
      const actions = actionsIn(facts.found[1] ?? '');
      return actions.every((action) => claimIn(doneToFiles, action, facts));
    },
  },
  {
    words:
      /^A daemon may still use the state in (\S+), so Stendar (changed|moved|removed) nothing: Stendar could not rely on the daemon lock \S+, because .+\.$/u,
    holds: ({ changed, lost }) => lost && changed.length === 0,
  },
  {
    words:
      /^A daemon may still use the state in (\S+): Stendar could not rely on the daemon lock \S+, because .+\.$/u,
    holds: ({ lost }) => lost,
  },
  { words: /^Unlock passphrase:$/u, holds: always },
  {
    words: /^M(oved the old (?:state|config) from .+)\.$/u,
    holds: (facts) => claimIn(doneToFiles, `m${facts.found[1] ?? ''}`, facts),
  },
  {
    words: /^Stendar started nothing\.$/u,
    holds: ({ computer }) =>
      computer.launched().length === 0 && !isCalled(computer, callOf['service-start']),
  },
  {
    words: /^Stendar started a daemon\.$/u,
    holds: (facts) => daemonsNow(facts).started && isRecorded(facts, 'daemon-start', 'done'),
  },
  {
    words: /^The daemon that Stendar started has ended\.$/u,
    holds: (facts) => daemonsNow(facts).started && !daemonsNow(facts).runs,
  },
  {
    words: /^Stendar asked systemd to start the service\.$/u,
    holds: asksFor('service-start'),
  },
  {
    words: /^Stendar asked systemd to stop the service(?:, but it may still run)?\.$/u,
    holds: asksFor('service-stop'),
  },
  {
    words: /^Stendar sent no signal\.$/u,
    holds: ({ computer, entries }) =>
      !kindsOf(entries).has('daemon-stop') &&
      (computer.target === undefined ||
        computer.targetHadEnded === true ||
        !hasExited(computer.target)),
  },
  {
    words: /^Nothing was unlocked\.$/u,
    holds: ({ computer }) => computer.target === undefined || !hasExited(computer.target),
  },
  {
    words: /^Stendar sent the stop signal to daemon process (\d+)\.$/u,
    holds: ({ computer, found }) =>
      String(computer.target?.pid) === found[1] &&
      computer.targetHadEnded !== true &&
      hasEnded(computer.target),
  },
  {
    words: /^Daemon process (\d+) had ended before Stendar sent it the stop signal\.$/u,
    holds: ({ computer, found }) =>
      String(computer.target?.pid) === found[1] && computer.targetHadEnded === true,
  },
  {
    words: /^Setup finished, but it could not start the service\.$/u,
    holds: ({ computer }) => !isCalled(computer, callOf['service-start']),
  },
  {
    words: /^Setup finished, but the Stendar service did not become ready\.$/u,
    holds: asksFor('service-start'),
  },
  {
    words: /^Setup did not enable or start the service\.$/u,
    holds: ({ computer }) =>
      !isCalled(computer, callOf['service-enable']) && !isCalled(computer, callOf['service-start']),
  },
  {
    words:
      /^Setup enabled the service but did not start it, so systemd starts it when this computer restarts\.$/u,
    holds: ({ computer }) =>
      codesFor(computer, callOf['service-enable']).at(-1) === 0 &&
      !isCalled(computer, callOf['service-start']),
  },
  {
    words: /^The Stendar service did not become ready\.$/u,
    holds: asksFor('service-start'),
  },
  {
    words: new RegExp(
      `^The service did not become ready, and systemd reports it as ${serviceStates}\\.$`,
      'u',
    ),
    holds: asksFor('service-start'),
  },
  {
    words: /^The Stendar service runs\.$/u,
    holds: (facts) => stateNow(facts) === 'active',
  },
  {
    words:
      /^Stendar cannot tell whether the service runs locked: it could not remove the lock marker that was there before the start \(.+\)\.$/u,
    holds: ({ computer }) => computer.leftoverMarkerStays === true,
  },
  {
    words: new RegExp(
      `^Stendar cannot tell whether the service runs locked: systemd reports the service as ${serviceStates}\\.$`,
      'u',
    ),
    holds: (facts) => stateNow(facts) === facts.found[1] && facts.found[1] !== 'active',
  },
  { words: /^The unlock passphrase may be wrong\.$/u, holds: asksFor('service-start') },
  {
    words: /^The Stendar service did not stop\.$/u,
    holds: (facts) => stateNow(facts) === 'active',
  },
  {
    words: new RegExp(`^systemd reports the Stendar service as ${serviceStates}\\.`, 'u'),
    holds: (facts) => stateNow(facts) === facts.found[1],
  },
  {
    words: new RegExp(
      `^systemd reports the Stendar service as ${serviceStates}\\. Stendar waits up to \\S+ seconds for it to start or stop\\.$`,
      'u',
    ),
    holds: always,
  },
  {
    words: /^Stendar did not unlock the daemon\.$/u,
    holds: always,
  },
  {
    words: /^Stendar did not unlock the service\.$/u,
    holds: (facts) =>
      !(stateNow(facts) === 'active' && facts.computer.service?.().locked === false),
  },
  {
    words:
      /^Stendar did not unlock the (daemon|service), and did not see it run locked again: (.+)$/u,
    holds: (facts) =>
      (facts.found[1] === 'daemon'
        ? !daemonsNow(facts).runs
        : facts.computer.service?.().locked !== true) &&
      (facts.found[2] === 'the reason is the same.' ||
        sentencesOf(facts.found[2] ?? '').every((said) => claimIn(claims, said, facts))),
  },
  {
    words: /^It runs locked\.$/u,
    holds: (facts) =>
      facts.computer.service === undefined
        ? daemonsNow(facts).runs
        : facts.computer.service().locked && stateNow(facts) === 'active',
  },
  {
    words: /^The service does not run\.$/u,
    holds: (facts) => ['inactive', 'failed'].includes(stateNow(facts) ?? ''),
  },
  {
    words: /^unlock passphrase rejected$/u,
    holds: ({ computer }) => computer.launched().some(hasExited),
  },
  {
    words: /^the launch broke for this test$/u,
    holds: ({ computer }) => (computer.brokenLaunches?.() ?? 0) > 0,
  },
  {
    words: /^Stendar tried to start a daemon\.$/u,
    holds: ({ computer }) =>
      computer.launched().length === 0 && (computer.brokenLaunches?.() ?? 0) > 0,
  },
  {
    words: /^Nothing runs now\.$/u,
    holds: (facts) => hasEnded(facts.computer.target) && !daemonsNow(facts).runs,
  },
];

const sentencesOf = (text: string): readonly string[] =>
  text
    .split(/\s*\n|(?<=\.) (?=[A-Z]|systemd )/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);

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

export const expectReportIsTrue = (input: {
  readonly computer: Computer;
  readonly entries: readonly RecordedChange[];
  readonly before: Tree;
  readonly after: Tree;
  readonly lost: boolean;
  readonly report: string;
}): void => {
  const { computer, entries, before, after, lost, report } = input;
  const facts = { computer, entries, after, lost, changed: differences(computer, before, after) };
  const sentences = sentencesOf(report);
  expect(sentences.length, report).toBeGreaterThan(0);
  expect(
    sentences.filter((said) => !claimIn(claims, said, facts)),
    report,
  ).toEqual([]);
  for (const told of mustBeTold(computer, entries)) expect(report).toContain(told);
};
