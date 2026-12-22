import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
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
const firstNodeOwnedDescriptor = 3;
const lastProbedDescriptor = 34;
const unlockRefusedExitStatus = 78;

const secretFileOf = (layout: CompositionLayout): string =>
  layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '';

interface EndedStart {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

const startThroughShell = (input: {
  readonly layout: CompositionLayout;
  readonly descriptor: number;
  readonly script: string;
  readonly values?: readonly string[];
}): Promise<EndedStart> =>
  new Promise((resolve) => {
    const child = spawn(
      'bash',
      [
        '-c',
        input.script,
        'daemon',
        process.execPath,
        '--import',
        'tsx',
        executableEntry,
        ...(input.values ?? []),
      ],
      {
        cwd: packageRoot,
        env: {
          ...markerFreeProcessEnv(),
          ...input.layout.env,
          STENDAR_UNLOCK_PASSPHRASE_FD: String(input.descriptor),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: startBoundMilliseconds,
        killSignal: 'SIGKILL',
      },
    );
    children.push(child);
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });

describe('the unlock passphrase descriptor a launcher names', () => {
  it('refuses every number the launcher did not open, whatever the daemon has since opened there, and creates no custody', async () => {
    const numbers = Array.from(
      { length: lastProbedDescriptor - firstNodeOwnedDescriptor + 1 },
      (_, index) => index + firstNodeOwnedDescriptor,
    );
    const starts: { descriptor: number; ended: EndedStart; custody: boolean }[] = [];
    while (numbers.length > 0) {
      starts.push(
        ...(await Promise.all(
          numbers.splice(0, startsAtOnce).map(async (descriptor) => {
            const layout = temporaryLayout();
            const ended = await startThroughShell({
              layout,
              descriptor,
              script: 'exec "$@"',
            });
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
    { source: 'a regular file', script: 'file=${@: -1}; exec "${@:1:$#-1}" 7<"$file"' },
    {
      source: 'a pipe',
      script: 'file=${@: -1}; cat "$file" | exec "${@:1:$#-1}" 7<&0 0</dev/null',
    },
  ])(
    'reads the passphrase the launcher hands over on $source',
    async ({ script }) => {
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
      const other = path.join(layout.root, 'unlock');
      writeFileSync(other, 'a-passphrase-custody-refuses', { mode: 0o600 });

      const ended = await startThroughShell({ layout, descriptor: 7, script, values: [other] });

      expect(ended.code, ended.stderr).toBe(unlockRefusedExitStatus);
      expect(ended.stderr).toContain('UnlockPassphraseRejected');
    },
    60_000,
  );
});
