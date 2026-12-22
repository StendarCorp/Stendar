import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants, existsSync, openSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptScryptAesGcmPayload } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  children,
  cleanupCompositionHarness,
  executableEntry,
  markerFreeProcessEnv,
  packageRoot,
  temporaryLayout,
  type CompositionLayout,
} from './composition-harness.js';
import { Secret } from '@stendar/control/resources';

afterEach(cleanupCompositionHarness);

const startBoundMilliseconds = 30_000;
const startsAtOnce = 4;
const firstDescriptorAfterStreams = 3;
const lastProbedDescriptor = 34;
const unlockRefusedExitStatus = 78;

const secretFileOf = (layout: CompositionLayout): string =>
  layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '';

interface EndedStart {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

const startNaming = (input: {
  readonly layout: CompositionLayout;
  readonly descriptor: number;
  readonly handedOver?: number;
}): Promise<EndedStart> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', executableEntry], {
      cwd: packageRoot,
      env: {
        ...markerFreeProcessEnv(),
        ...input.layout.env,
        STENDAR_UNLOCK_PASSPHRASE_FD: String(input.descriptor),
      },
      stdio: [
        'ignore',
        'ignore',
        'pipe',
        ...(input.handedOver === undefined ? [] : [input.handedOver]),
      ],
      timeout: startBoundMilliseconds,
      killSignal: 'SIGKILL',
    });
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });

const openedFile = (directory: string, passphrase: string): number => {
  const file = path.join(directory, 'unlock');
  writeFileSync(file, passphrase, { mode: 0o600 });
  return openSync(file, constants.O_RDONLY);
};

const filledPipe = (directory: string, passphrase: string): number => {
  const pipe = path.join(directory, 'unlock.fifo');
  execFileSync('mkfifo', ['-m', '600', pipe]);
  const writeEnd = openSync(pipe, constants.O_RDWR);
  const readEnd = openSync(pipe, constants.O_RDONLY);
  writeSync(writeEnd, passphrase);
  closeSync(writeEnd);
  return readEnd;
};

describe('the unlock passphrase descriptor a launcher names', () => {
  it('refuses every number the launcher did not open, whatever the daemon has since opened there, and creates no custody', async () => {
    const numbers = Array.from(
      { length: lastProbedDescriptor - firstDescriptorAfterStreams + 1 },
      (_, index) => index + firstDescriptorAfterStreams,
    );
    const starts: { descriptor: number; ended: EndedStart; custody: boolean }[] = [];
    while (numbers.length > 0) {
      starts.push(
        ...(await Promise.all(
          numbers.splice(0, startsAtOnce).map(async (descriptor) => {
            const layout = temporaryLayout();
            const ended = await startNaming({ layout, descriptor });
            return { descriptor, ended, custody: existsSync(secretFileOf(layout)) };
          }),
        )),
      );
    }

    expect(
      starts.filter(({ ended, custody }) => ended.code !== 1 || ended.signal !== null || custody),
    ).toEqual([]);
    for (const { descriptor, ended } of starts) {
      expect(ended.stderr, `descriptor ${String(descriptor)}`).toContain(
        `The unlock passphrase descriptor ${String(descriptor)} was not used: `,
      );
    }
  }, 300_000);

  it.each([
    { source: 'a regular file', opened: openedFile },
    { source: 'a pipe', opened: filledPipe },
  ])(
    'reads the passphrase the launcher hands over on $source',
    async ({ opened }) => {
      const layout = temporaryLayout();
      writeFileSync(
        secretFileOf(layout),
        `${JSON.stringify(
          await encryptScryptAesGcmPayload({
            passphrase: Secret.fromText('the-passphrase-custody-was-made-with'),
            plaintext: '{}',
          }),
        )}\n`,
        { mode: 0o600 },
      );
      const handedOver = opened(layout.root, 'a-passphrase-custody-refuses');

      const starting = startNaming({ layout, descriptor: firstDescriptorAfterStreams, handedOver });
      closeSync(handedOver);
      const ended = await starting;

      expect(ended.code, ended.stderr).toBe(unlockRefusedExitStatus);
      expect(ended.stderr).toContain('UnlockPassphraseRejected');
    },
    60_000,
  );
});
