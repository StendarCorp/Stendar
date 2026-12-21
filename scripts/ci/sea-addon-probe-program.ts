import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isSea } from 'node:sea';

import Database from 'better-sqlite3-multiple-ciphers';

import { packagedAddonPathIn } from '../../control/src/resources/packaged.ts';

const [storedValue] = process.argv.slice(2);
if (storedValue === undefined) {
  throw new Error('pass the value the probe should store in SQLite and read back');
}

const program = realpathSync(process.execPath);
const nativeBinding = packagedAddonPathIn(
  { kind: 'release', program, shipped: { kind: 'release', root: dirname(dirname(program)) } },
  'better-sqlite3',
);

const directory = mkdtempSync(join(tmpdir(), 'stendar-sea-probe-'));
try {
  const file = join(directory, 'probe.sqlite');
  const writer = new Database(file, { nativeBinding });
  try {
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE probe (value TEXT NOT NULL)');
    writer.prepare('INSERT INTO probe (value) VALUES (?)').run(storedValue);
  } finally {
    writer.close();
  }
  const reader = new Database(file, { nativeBinding, readonly: true });
  let row: unknown;
  try {
    row = reader.prepare('SELECT value, sqlite_version() AS sqlite FROM probe').get();
  } finally {
    reader.close();
  }
  process.stdout.write(
    `${JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      sea: isSea(),
      addon: nativeBinding,
      row,
    })}\n`,
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
