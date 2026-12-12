import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assetRecordPath, compiledNoticesPath, recordPath } from '../open-source/check-licenses.ts';
import { withoutRepositoryEnvironment } from './git-environment.ts';
import {
  checkRepositoryPersonalEmailAddresses,
  findPersonalEmailAddresses,
  readTrackedTextFile,
  thirdPartyAttributionRecords,
} from './personal-email-addresses.ts';

const address = (local: string, domain: string) => [local, domain].join('@');
const scratchEnv = { ...withoutRepositoryEnvironment(process.env), GIT_CONFIG_NOSYSTEM: '1' };

function scan(files: Record<string, string | undefined>) {
  return findPersonalEmailAddresses({
    files: Object.keys(files),
    readSource: (file: string) => files[file],
  });
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('personal mailbox addresses in tracked files', () => {
  it('fails on a personal mailbox address with its file, line and fix', () => {
    const failures = scan({
      'AGENTS.md': `intro\nCommit as Stendar <${address('maintainer', 'gmail.com')}>\n`,
    });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(
      /^AGENTS\.md:2: maintainer@gmail\.com is a personal mailbox address/u,
    );
    expect(failures[0]).toContain('Use a GitHub noreply address');
  });

  it('fails on an address that ends a sentence', () => {
    expect(scan({ 'README.md': `Write to ${address('maintainer', 'gmail.com')}.\n` })).toHaveLength(
      1,
    );
  });

  it('fails on country domains and exact personal domains', () => {
    expect(
      scan({
        'a.md': `${address('a', 'yahoo.co.uk')} ${address('b', 'hotmail.fr')}\n`,
        'b.md': `${address('c', 'pm.me')} ${address('d', 'icloud.com')}\n`,
      }),
    ).toHaveLength(4);
  });

  it('accepts the public contact, the noreply identity, fixtures and lookalike domains', () => {
    expect(
      scan({
        'SECURITY.md': 'Email support@stendar.com.\n',
        'CONTRIBUTING.md': 'Stendar <216351538+StendarCorp@users.noreply.github.com>\n',
        'fixture.test.ts': "'fixture@example.invalid' 'ci@example.com'\n",
        'lookalike.txt': `${address('a', 'gmail.community')} ${address('b', 'me.company.test')}\n`,
      }),
    ).toEqual([]);
  });

  it('skips the third-party licence records, whose notices quote upstream authors', () => {
    expect(
      scan({ [compiledNoticesPath]: `Written by A <${address('a', 'gmail.com')}>\n` }),
    ).toEqual([]);
  });

  it('skips exactly the records that the licence check writes', () => {
    expect([...thirdPartyAttributionRecords].sort()).toEqual(
      [assetRecordPath, compiledNoticesPath, recordPath].sort(),
    );
  });

  it('refuses a tracked file that holds a NUL character instead of skipping the address in it', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-personal-email-'));
    directories.push(root);
    writeFileSync(join(root, 'page.md'), `intro\nWrite to ${address('a', 'gmail.com')}\0\n`);
    const git = spawnSync('git', ['init', '--quiet'], { cwd: root, env: scratchEnv });
    expect(git.status).toBe(0);
    expect(spawnSync('git', ['add', '.'], { cwd: root, env: scratchEnv }).status).toBe(0);

    expect(checkRepositoryPersonalEmailAddresses(root)).toEqual([
      'page.md:2: this tracked file holds a NUL character, so it was not checked. Fix: save the file as UTF-8 text with no NUL characters, or commit an image as a PNG that holds only picture chunks.',
    ]);
  });

  it('reads a regular file', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-personal-email-'));
    directories.push(root);
    writeFileSync(join(root, 'page.md'), 'text\n');

    expect(readTrackedTextFile(root, 'page.md')).toBe('text\n');
  });

  it('skips a tracked symlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-personal-email-'));
    directories.push(root);
    mkdirSync(join(root, 'docs'));
    symlinkSync('docs', join(root, 'linked'));

    expect(readTrackedTextFile(root, 'linked')).toBeUndefined();
  });

  it('fails and names a tracked file missing from the working tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-personal-email-'));
    directories.push(root);

    expect(
      findPersonalEmailAddresses({
        files: ['deleted.md'],
        readSource: (file: string) => readTrackedTextFile(root, file),
      }),
    ).toEqual([
      'deleted.md: this tracked file could not be read (ENOENT), so it was not checked. Restore it, or remove it from the index with git rm.',
    ]);
  });
});
