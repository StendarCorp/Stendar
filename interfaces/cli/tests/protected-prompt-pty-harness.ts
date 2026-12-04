import { createHash } from 'node:crypto';
import { writeFileSync, writeSync } from 'node:fs';
import { Writable } from 'node:stream';
import { Effect } from 'effect';
import {
  readNewLoginPassphrase,
  type PassphraseSource,
} from '../src/integration/login-passphrase.ts';
import { readCommandSecret, typedAheadRuling } from '../src/integration/secret-input.ts';
import { readUnlockPassphrase } from '../src/integration/unlock-passphrase.ts';
import { harnessLoaded, widenQuietWindowWhenAsked } from './pty-driver.ts';

harnessLoaded();
widenQuietWindowWhenAsked();

const [caller, reportPath, stallText] = process.argv.slice(2);
const stallMilliseconds = Number(stallText);
if (
  (caller !== 'unlock' && caller !== 'login' && caller !== 'waited') ||
  reportPath === undefined ||
  !Number.isInteger(stallMilliseconds)
) {
  throw new Error(
    'usage: protected-prompt-pty-harness.ts unlock|login|waited <report path> <stall milliseconds>',
  );
}

process.stdout.write(`<<PID:${String(process.pid)}>>\n`);

const stall = new Int32Array(new SharedArrayBuffer(4));
const slowTerminalOutput = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    writeSync(2, chunk);
    Atomics.wait(stall, 0, 0, stallMilliseconds);
    callback();
  },
});

const source: PassphraseSource = {
  stdin: process.stdin,
  stderr: slowTerminalOutput,
  stdinIsTTY: process.stdin.isTTY,
  readFileDescriptor: () => {
    throw new Error('this read uses the terminal');
  },
  env: {},
  platform: process.platform,
  controllingTerminal: () => undefined,
};

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const waitedPrompt = 'Waited passphrase: ';
const waitedMilliseconds = 400;
const waitedMessage = 'The waited prompt received no input in time.';

const report = async (): Promise<unknown> => {
  if (caller === 'waited') {
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: process.stdin,
        stderr: slowTerminalOutput,
        stdinIsTTY: process.stdin.isTTY,
        secretFd: undefined,
        login: true,
        prompt: waitedPrompt,
        readFileDescriptor: source.readFileDescriptor,
        readLimit: 8192,
        terminalWait: { milliseconds: waitedMilliseconds, message: waitedMessage },
        typedAhead: typedAheadRuling('keep'),
      }),
    );
    if (read.kind === 'rejected') return { kind: read.kind, message: read.message };
    const reported = {
      kind: read.kind,
      sha256: read.revealBytes((bytes) => digest(Buffer.from(bytes))),
    };
    read.wipe();
    return reported;
  }
  if (caller === 'unlock') {
    const read = await Effect.runPromise(
      readUnlockPassphrase({ source, unlockSecretFd: undefined, confirm: true, automation: false }),
    );
    if (read.kind === 'rejected') return read;
    const reported = { kind: read.kind, sha256: digest(read.bytes) };
    read.bytes.fill(0);
    return reported;
  }
  const read = await Effect.runPromise(
    readNewLoginPassphrase({
      source,
      secretFd: undefined,
      readLimit: 8192,
      automation: false,
      confirm: true,
    }),
  );
  if (read.kind === 'rejected') return read;
  const reported = {
    kind: read.kind,
    sha256: read.revealBytes((bytes) => digest(Buffer.from(bytes))),
  };
  read.wipe();
  return reported;
};

writeFileSync(reportPath, `${JSON.stringify(await report())}\n`);
