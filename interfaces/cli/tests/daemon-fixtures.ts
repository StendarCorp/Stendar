import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
export { recordCustody } from '../../../tests/custody-record.js';
import type { DaemonRunEnd, HostBootIdentity } from '@stendar/client-protocol/installation';
import type { HelperLaunch } from '@stendar/client-protocol/no-daemon';

interface RecordedRun {
  readonly version: 'daemon-process.v1' | 'daemon-process.v2';
  readonly boot: HostBootIdentity;
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly startedAt: string;
  readonly end: DaemonRunEnd;
  readonly place?: { readonly directory: string; readonly lockFile: string };
}

const writePrivateJson = (directory: string, name: string, value: unknown): string => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, name);
  const text = `${JSON.stringify(value)}\n`;
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  return text;
};

const identityOf = (entry: string): string => {
  const facts = lstatSync(entry, { throwIfNoEntry: false });
  return facts === undefined ? '1:1' : `${String(facts.dev)}:${String(facts.ino)}`;
};

const placeIn = (stateDirectory: string) => ({
  directory: identityOf(stateDirectory),
  lockFile: identityOf(join(stateDirectory, 'occupancy.sqlite')),
});

export const writeRunRecord = (
  stateDirectory: string,
  record: RecordedRun | Omit<RecordedRun, 'pid' | 'startTimeTicks'>,
): string =>
  writePrivateJson(
    stateDirectory,
    'daemon-process.json',
    record.version === 'daemon-process.v2' ? { place: placeIn(stateDirectory), ...record } : record,
  );

export const lockHelper: HelperLaunch = () => ({
  command: process.execPath,
  args: [fileURLToPath(new URL('../src/bin/stendar-lock-holder.ts', import.meta.url))],
});

export const requireFuser = (context: {
  readonly skip: (condition: boolean, note: string) => void;
}): void => {
  context.skip(
    spawnSync('fuser', ['-V']).error !== undefined,
    'fuser is not installed, so the named command cannot run',
  );
};

const elevationInThisLane = (): readonly string[] | undefined => {
  if (process.getuid?.() === 0) return [];
  return process.env.STENDAR_TEST_LANE === 'ubuntu-latest' ? ['/usr/bin/sudo', '-n'] : undefined;
};

export const elevation = elevationInThisLane();

const anotherAccount = 65_534;

const elevated = (...words: readonly string[]): void => {
  const [command = '', ...args] = [...(elevation ?? []), ...words];
  execFileSync(command, args);
};

const givenAway: string[] = [];

export const giveToAnotherAccount = (file: string): void => {
  elevated('chown', String(anotherAccount), file);
  givenAway.push(file);
};

export const takeBackFromOtherAccounts = (): void => {
  for (const file of givenAway.splice(0)) elevated('chown', String(process.getuid?.()), file);
};

const ordinaryAccount = 65_533;

export const giveToOrdinaryAccount = (tree: string): void => {
  if (process.getuid?.() === 0) elevated('chown', '-R', String(ordinaryAccount), tree);
};

export const asOrdinaryAccount = async <T>(work: () => Promise<T>): Promise<T> => {
  if (process.getuid?.() !== 0 || process.seteuid === undefined) return work();
  process.seteuid(ordinaryAccount);
  try {
    return await work();
  } finally {
    process.seteuid(0);
  }
};
