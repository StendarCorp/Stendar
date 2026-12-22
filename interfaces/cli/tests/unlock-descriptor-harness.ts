import { createHash } from 'node:crypto';
import { fstatSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { Effect } from 'effect';
import { claimCallerDescriptors } from '@stendar/control/resources/caller-descriptors';
import { readUnlockPassphrase } from '../src/integration/unlock-passphrase.ts';

const fd = Number(process.argv[2]);
const readFileDescriptor = claimCallerDescriptors();
const read = Effect.runSync(
  readUnlockPassphrase({
    source: {
      stdin: new PassThrough(),
      stderr: new PassThrough(),
      stdinIsTTY: false,
      readFileDescriptor,
      env: {},
      platform: process.platform,
    },
    unlockSecretFd: fd,
    confirm: false,
    automation: true,
  }),
);
const descriptorOpen = (): boolean => {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
};
const reported =
  read.kind === 'unlock'
    ? {
        kind: read.kind,
        byteLength: read.bytes.byteLength,
        sha256: createHash('sha256').update(read.bytes).digest('hex'),
        open: descriptorOpen(),
      }
    : { ...read, open: descriptorOpen() };
if (read.kind === 'unlock') read.bytes.fill(0);
process.stdout.write(`${JSON.stringify(reported)}\n`);
