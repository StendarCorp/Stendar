import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isFinal } from './download-attempt.ts';

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
}

const limitNames = ['attempts', 'stallSeconds', 'totalSeconds', 'setupSeconds'] as const;

export type DownloadLimits = Readonly<Record<(typeof limitNames)[number], number>>;

const isDownloadLimits = (value: unknown): value is DownloadLimits =>
  typeof value === 'object' &&
  value !== null &&
  limitNames.every((name) => {
    const limit: unknown = Reflect.get(value, name);
    return typeof limit === 'number' && limit > 0;
  });

const readLimits = (): DownloadLimits => {
  const limits: unknown = JSON.parse(
    readFileSync(new URL('./download-limits.json', import.meta.url), 'utf8'),
  );
  if (!isDownloadLimits(limits)) {
    throw new Error(
      `scripts/security/download-limits.json must give a positive number for each of ${limitNames.join(', ')}`,
    );
  }
  return limits;
};

export const downloadLimits = readLimits();

const milliseconds = (seconds: number): number => seconds * 1000;

interface AttemptFailure {
  readonly reason: string;
  readonly final: boolean;
  readonly stopped: boolean;
}

const outOfTime = (totalSeconds: number): string =>
  `it did not finish within ${totalSeconds} seconds`;

const attemptProgram = fileURLToPath(new URL('./download-attempt.ts', import.meta.url));

const attempt = (
  url: string,
  stallSeconds: number,
  secondsLeft: number,
  env: NodeJS.ProcessEnv,
): Promise<Buffer | AttemptFailure> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        attemptProgram,
        url,
        String(stallSeconds),
        String(secondsLeft),
      ],
      {
        env,
        encoding: 'buffer',
        maxBuffer: Number.POSITIVE_INFINITY,
        timeout: Math.ceil(milliseconds(secondsLeft)),
        killSignal: 'SIGKILL',
      },
      (failure, received, reason) => {
        resolve(
          failure === null
            ? received
            : {
                reason: reason.toString().trim() || failure.message,
                final: isFinal(failure.code),
                stopped: failure.killed === true,
              },
        );
      },
    );
  });

const receive = async (
  url: string,
  { attempts, stallSeconds, totalSeconds }: DownloadLimits,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> => {
  const deadline = performance.now() + milliseconds(totalSeconds);
  const secondsLeft = () => (deadline - performance.now()) / 1000;
  let reason = '';
  for (let made = 0; made < attempts; made += 1) {
    const wait = made === 0 ? 0 : 2 ** (made - 1);
    if (secondsLeft() <= wait) {
      reason = outOfTime(totalSeconds);
      break;
    }
    await pause(milliseconds(wait));
    const outcome = await attempt(url, stallSeconds, secondsLeft(), env);
    if (Buffer.isBuffer(outcome)) return outcome;
    reason = outcome.stopped ? outOfTime(totalSeconds) : outcome.reason;
    if (outcome.stopped || outcome.final) break;
  }
  throw new Error(`${url} was not downloaded: ${reason}`);
};

export const downloadPinned = async (
  { url, sha256 }: PinnedFile,
  {
    limits = downloadLimits,
    env = process.env,
  }: { readonly limits?: DownloadLimits; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<Buffer> => {
  const received = await receive(url, limits, env);
  const digest = createHash('sha256').update(received).digest('hex');
  if (digest !== sha256) {
    throw new Error(
      `${url} was refused: its SHA-256 is ${digest}, not the pinned ${sha256}. Do not change the pin to match; ask a maintainer to check the release`,
    );
  }
  return received;
};

export const runProgram = (
  file: string,
  args: readonly string[],
  {
    timeoutSeconds = 0,
    ...options
  }: { readonly env: NodeJS.ProcessEnv; readonly cwd?: string; readonly timeoutSeconds?: number },
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { ...options, timeout: milliseconds(timeoutSeconds) },
      (failure, stdout, stderr) => {
        if (failure === null) {
          resolve(stdout);
          return;
        }
        const reason =
          failure.killed === true
            ? `it took longer than ${timeoutSeconds} seconds`
            : stderr.trim() || failure.message;
        reject(new Error(reason, { cause: failure }));
      },
    );
  });

export const savePinned = async (
  file: PinnedFile,
  destination: string,
  env: NodeJS.ProcessEnv,
): Promise<void> => {
  writeFileSync(destination, await downloadPinned(file, { env }), { flag: 'wx' });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [url, sha256, destination] = process.argv.slice(2);
  if (url === undefined || sha256 === undefined || destination === undefined) {
    throw new Error('Usage: pinned-download.ts <url> <sha256> <destination>');
  }
  try {
    await savePinned({ url, sha256 }, destination, process.env);
  } catch (failure) {
    process.stderr.write(`${failure instanceof Error ? failure.message : String(failure)}\n`);
    process.exitCode = 1;
  }
}
