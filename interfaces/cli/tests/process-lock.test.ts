import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const contenderHarness = fileURLToPath(
  new URL('./process-lock-contender-harness.ts', import.meta.url),
);
const tsxDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const roots: string[] = [];
const attemptsPerContender = 1500;

const ContenderReport = Schema.Struct({
  tally: Schema.Struct({
    held: Schema.Int,
    busy: Schema.Int,
    unreadable: Schema.Int,
    other: Schema.Int,
  }),
  failures: Schema.Array(Schema.String),
});
type ContenderReport = typeof ContenderReport.Type;
const decodeContenderReport = Schema.decodeUnknownSync(Schema.fromJsonString(ContenderReport));

const startContender = (lockPath: string) => {
  const child = spawn(process.execPath, ['--import', 'tsx', contenderHarness], {
    cwd: tsxDirectory,
    env: {
      ...isolatedChildEnvironment(),
      PATH: process.env.PATH,
      STENDAR_CONTENDER_LOCK: lockPath,
      STENDAR_CONTENDER_ATTEMPTS: String(attemptsPerContender),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.startsWith('ready\n')) resolve();
    });
    child.on('close', () => {
      reject(new Error(`contender exited before it was ready: ${stderr}`));
    });
  });
  const report = new Promise<ContenderReport>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`contender exited ${String(code)}: ${stderr}`));
        return;
      }
      try {
        resolve(decodeContenderReport(stdout.slice('ready\n'.length)));
      } catch (cause) {
        reject(cause);
      }
    });
  });
  return { ready, go: () => child.stdin.end('go\n'), report };
};

const raceTwoContenders = async (): Promise<{
  readonly root: string;
  readonly reports: readonly ContenderReport[];
}> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-process-lock-race-'));
  roots.push(root);
  const lockPath = join(root, '.codex.credential.lock');
  const contenders = [startContender(lockPath), startContender(lockPath)];
  await Promise.all(contenders.map(({ ready }) => ready));
  for (const { go } of contenders) go();
  return { root, reports: await Promise.all(contenders.map(({ report }) => report)) };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('process lock', () => {
  it('reports a lock taken by another live process as held, never as unreadable, while two processes race for it', async () => {
    const { reports } = await raceTwoContenders();

    expect(reports.flatMap(({ failures }) => failures)).toEqual([]);
    expect(reports.map(({ tally }) => tally.unreadable + tally.other)).toEqual([0, 0]);
    expect(reports.reduce((busy, { tally }) => busy + tally.busy, 0)).toBeGreaterThan(0);
  }, 60_000);

  it('leaves neither the lock nor a staged lock file behind after two processes race for it and release it', async () => {
    const { root, reports } = await raceTwoContenders();

    expect(reports.map(({ tally }) => tally.held > 0)).toEqual([true, true]);
    expect(await readdir(root)).toEqual([]);
  }, 60_000);
});
