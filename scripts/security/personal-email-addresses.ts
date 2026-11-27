import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { notRegularFile, unreadableTrackedFile } from './read-failures.ts';

const mailboxFamilies = [
  'aol',
  'fastmail',
  'gmail',
  'gmx',
  'googlemail',
  'hotmail',
  'icloud',
  'outlook',
  'protonmail',
  'yahoo',
  'ymail',
];

const exactMailboxDomains = ['live.com', 'mac.com', 'me.com', 'msn.com', 'pm.me', 'proton.me'];

export const thirdPartyAttributionRecords = [
  'scripts/open-source/asset-licenses.json',
  'scripts/open-source/compiled-notices.json',
  'scripts/open-source/dependency-licenses.json',
];

const escape = (domain: string): string => domain.replaceAll('.', '\\.');

const addressPattern = new RegExp(
  `[A-Za-z0-9._%+-]+@(?:(?:${mailboxFamilies.join('|')})\\.(?:co\\.[a-z]{2}|com\\.[a-z]{2}|[a-z]{2,3})|${exactMailboxDomains.map(escape).join('|')})(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`,
  'giu',
);

export function findPersonalEmailAddresses({
  files,
  readSource,
}: {
  readonly files: readonly string[];
  readonly readSource: (file: string) => string | undefined;
}): string[] {
  const failures: string[] = [];
  for (const file of files) {
    if (thirdPartyAttributionRecords.includes(file)) continue;
    let source;
    try {
      source = readSource(file);
    } catch (cause) {
      failures.push(unreadableTrackedFile(file, cause));
      continue;
    }
    if (source === undefined || source.includes('\0')) continue;
    for (const [index, line] of source.split('\n').entries()) {
      for (const match of line.matchAll(addressPattern)) {
        failures.push(
          `${file}:${index + 1}: ${match[0]} is a personal mailbox address, and every tracked file becomes public. Use a GitHub noreply address, name the public contact from SECURITY.md, or use a fixture address at example.com or example.invalid.`,
        );
      }
    }
  }
  return failures;
}

export function readTrackedTextFile(repoRoot: string, file: string): string | undefined {
  const fullPath = join(repoRoot, file);
  const stats = lstatSync(fullPath);
  if (stats.isSymbolicLink()) return undefined;
  if (!stats.isFile()) throw notRegularFile(fullPath);
  return readFileSync(fullPath, 'utf8');
}

export function checkRepositoryPersonalEmailAddresses(repoRoot: string): string[] {
  const files = execFileSync('git', ['ls-files', '-z', '--cached'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  return findPersonalEmailAddresses({
    files: [...new Set(files)],
    readSource: (file) => readTrackedTextFile(repoRoot, file),
  });
}

function main(): void {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const failures = checkRepositoryPersonalEmailAddresses(repoRoot);
  for (const failure of failures) process.stderr.write(`${failure}\n`);
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
