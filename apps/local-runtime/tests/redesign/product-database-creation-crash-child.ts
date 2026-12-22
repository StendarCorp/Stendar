import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Effect } from 'effect';
import { initializeFreshSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';

const [databasePath, stopAt] = process.argv.slice(2);
if (databasePath === undefined || stopAt === undefined) {
  throw new TypeError('expected a database path and the step to stop before');
}

const { readSync, writeSync } = fs;
let steps = 0;

const step = (name: string): void => {
  steps += 1;
  if (steps !== Number(stopAt)) return;
  writeSync(1, name);
  readSync(0, Buffer.alloc(1));
};

const { openSync, closeSync, fchmodSync, fsyncSync, linkSync, rmSync, unlinkSync, chmodSync } = fs;

Object.assign(fs, {
  openSync: (...call: Parameters<typeof openSync>) => {
    step('open');
    return openSync(...call);
  },
  writeSync: (descriptor: number, bytes: Uint8Array, offset: number, length: number) => {
    step('write');
    return writeSync(descriptor, bytes, offset, offset === 0 ? 64 : Math.min(length, 2_048));
  },
  fchmodSync: (...call: Parameters<typeof fchmodSync>) => {
    step('fchmod');
    fchmodSync(...call);
  },
  fsyncSync: (...call: Parameters<typeof fsyncSync>) => {
    step('fsync');
    fsyncSync(...call);
  },
  closeSync: (...call: Parameters<typeof closeSync>) => {
    step('close');
    closeSync(...call);
  },
  linkSync: (...call: Parameters<typeof linkSync>) => {
    step('link');
    linkSync(...call);
  },
  rmSync: (...call: Parameters<typeof rmSync>) => {
    step('rm');
    rmSync(...call);
  },
  unlinkSync: (...call: Parameters<typeof unlinkSync>) => {
    step('unlink');
    unlinkSync(...call);
  },
  chmodSync: (...call: Parameters<typeof chmodSync>) => {
    step('chmod');
    chmodSync(...call);
  },
});
syncBuiltinESMExports();

const create = initializeFreshSqliteProductDatabase({
  databasePath,
  busyTimeoutMs: 250,
  lineagePosture: 'verification_fixture',
});

if (stopAt === 'environment') {
  writeSync(1, Object.keys(process.env).join('\n'));
} else {
  await Effect.runPromise(create);
  writeSync(1, 'created');
}
