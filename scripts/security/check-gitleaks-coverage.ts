#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { pictureChunks, pngContents } from './png-chunks.ts';

export const skippedByGitleaks = ['.gitleaks.toml', 'pnpm-lock.yaml'];

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export const randomCharacters = (count: number): string =>
  [...randomBytes(count)].map((byte) => alphabet[byte % alphabet.length]).join('');

const plantedToken = () => `ghp_${randomCharacters(36)}`;

export const allowMarker = ['gitleaks', 'allow'].join(':');

export interface Finding {
  readonly RuleID: string;
  readonly File: string;
  readonly StartLine: number;
}

export interface Scanner {
  readonly gitleaks: string;
  readonly config: string;
}

export interface Scratch {
  readonly tree: string;
  readonly report: string;
}

const isFinding = (value: unknown): value is Finding =>
  typeof value === 'object' &&
  value !== null &&
  'RuleID' in value &&
  typeof value.RuleID === 'string' &&
  'File' in value &&
  typeof value.File === 'string' &&
  'StartLine' in value &&
  typeof value.StartLine === 'number';

export function scanDirectory({ gitleaks, config, tree, report }: Scanner & Scratch): Finding[] {
  const scan = spawnSync(
    gitleaks,
    [
      'dir',
      tree,
      '--config',
      config,
      '--no-banner',
      '--redact',
      '--ignore-gitleaks-allow',
      '--exit-code',
      '0',
      '--report-format',
      'json',
      '--report-path',
      report,
    ],
    { encoding: 'utf8' },
  );
  if (scan.status !== 0) throw new Error(`gitleaks dir failed: ${scan.stderr}`);
  const findings: unknown = JSON.parse(readFileSync(report, 'utf8'));
  if (!Array.isArray(findings) || !findings.every(isFinding)) {
    throw new Error(`gitleaks wrote a report that is not a list of findings: ${report}`);
  }
  return findings;
}

export function writeTree(tree: string, files: Iterable<readonly [string, Buffer | string]>): void {
  for (const [file, contents] of files) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), contents);
  }
}

export function inScratch<T>(prefix: string, scan: (scratch: Scratch) => T): T {
  const work = mkdtempSync(join(tmpdir(), prefix));
  try {
    return scan({ tree: join(work, 'tree'), report: join(work, 'report.json') });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const plantedLine = (): Buffer => Buffer.from(`\nplanted = "${plantedToken()}" ${allowMarker}\n`);

type TrackedFiles = Scanner & {
  readonly files: readonly string[];
  readonly read: (file: string) => Buffer;
};

interface TreeScan {
  readonly unread: readonly string[];
  readonly findings: readonly Finding[];
}

function scanOnce({ gitleaks, config, files, read }: TrackedFiles): TreeScan {
  return inScratch('stendar-gitleaks-tree-', ({ tree, report }) => {
    const plantedAt = new Map<string, number>();
    writeTree(
      tree,
      files.map((file) => {
        const contents = read(file);
        plantedAt.set(file, contents.toString('utf8').split('\n').length + 1);
        return [file, Buffer.concat([contents, plantedLine()])] as const;
      }),
    );
    const findings = scanDirectory({ gitleaks, config, tree, report }).map((finding) => ({
      ...finding,
      File: relative(tree, finding.File),
    }));
    const isPlanted = (finding: Finding): boolean =>
      plantedAt.get(finding.File) === finding.StartLine;
    const wasRead = new Set(
      findings
        .filter((finding) => isPlanted(finding) && finding.RuleID === 'github-pat')
        .map((finding) => finding.File),
    );
    return {
      unread: files.filter((file) => !wasRead.has(file)),
      findings: findings.filter((finding) => wasRead.has(finding.File) && !isPlanted(finding)),
    };
  });
}

export function scanTrackedFiles(input: TrackedFiles): TreeScan {
  const first = scanOnce(input);
  const again = first.unread.filter((file) => !skippedByGitleaks.includes(file));
  if (!again.length) return first;
  const second = scanOnce({ ...input, files: again });
  const unread = new Set([
    ...first.unread.filter((file) => !again.includes(file)),
    ...second.unread,
  ]);
  return {
    unread: first.unread.filter((file) => unread.has(file)),
    findings: [...first.findings, ...second.findings],
  };
}

export const findSecretProblems = (findings: readonly Finding[]): string[] =>
  findings.map(
    (finding) =>
      `${finding.File} line ${finding.StartLine} holds a ${finding.RuleID} finding. Remove the secret, or list a synthetic test value as a scanner fixture in scripts/security/secret-path-policy.json`,
  );

function findingsInBytes({
  gitleaks,
  config,
  contents,
  what,
}: Scanner & { readonly contents: Buffer; readonly what: string }): readonly Finding[] {
  const scan = scanTrackedFiles({
    gitleaks,
    config,
    files: ['scanned.txt'],
    read: () => contents,
  });
  if (scan.unread.length) {
    throw new Error(
      `gitleaks did not read ${what} in two scans, so this check cannot tell whether it holds a secret`,
    );
  }
  return scan.findings;
}

export function findLockfileFindings({
  gitleaks,
  config,
  contents,
}: Scanner & { readonly contents: Buffer }): string[] {
  return findingsInBytes({ gitleaks, config, contents, what: 'the lockfile' }).map(
    (finding) =>
      `pnpm-lock.yaml line ${finding.StartLine} holds a ${finding.RuleID} finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile`,
  );
}

export function findPictureFindings({
  gitleaks,
  config,
  file,
  contents,
}: Scanner & { readonly file: string; readonly contents: Buffer }): string[] {
  return findingsInBytes({ gitleaks, config, contents, what: file }).map(
    (finding) =>
      `${file} holds a ${finding.RuleID} finding in its raw bytes, which gitleaks skips by its name. Remove the secret from the image`,
  );
}

export const unreadPictures = (
  unread: readonly string[],
  read: (file: string) => Buffer,
): string[] => unread.filter((file) => pngContents(read(file)).kind === 'picture-only');

const listed = (items: readonly string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

function unreadProblems(file: string, read: (file: string) => Buffer): string[] {
  const contents = pngContents(read(file));
  switch (contents.kind) {
    case 'picture-only':
      return [];
    case 'other-chunks':
      return [
        `${file} is a PNG that gitleaks does not read, and its ${listed(contents.chunks)} chunks can hold text that no scan sees. Keep only its ${listed(pictureChunks)} chunks, for example by exporting the image again without metadata`,
      ];
    case 'malformed':
      return [
        `${file} starts like a PNG that gitleaks does not read, but its chunks do not form a plain PNG with one 13-byte IHDR first, four-letter types, valid checksums and an empty IEND at the end, so bytes in it can hide from every scan. Export the image again as a plain PNG`,
      ];
    case 'not-png':
      return [
        `gitleaks read ${file} in neither of two scans. If gitleaks' default allowlist skips its name, rename or remove the file, or commit an image as a PNG that holds only picture chunks. Otherwise check that the file is readable and that the open-file limit is not exhausted`,
      ];
  }
}

export function findCoverageProblems({
  unread,
  files,
  read,
}: {
  readonly unread: readonly string[];
  readonly files: readonly string[];
  readonly read: (file: string) => Buffer;
}): string[] {
  const tracked = new Set(files);
  return [
    ...unread
      .filter((file) => !skippedByGitleaks.includes(file))
      .flatMap((file) => unreadProblems(file, read)),
    ...skippedByGitleaks
      .filter((file) => tracked.has(file) && !unread.includes(file))
      .map(
        (file) =>
          `gitleaks now scans ${file}. Remove it from skippedByGitleaks in scripts/security/check-gitleaks-coverage.ts`,
      ),
  ];
}

function main(): number {
  const args = process.argv.slice(2);
  if (args.length > 1) throw new Error('Usage: check-gitleaks-coverage.ts [gitleaks-binary]');
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) throw new Error(`git rev-parse failed: ${top.stderr}`);
  const root = top.stdout.trim();
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const files = listed.stdout.split('\0').filter(Boolean);
  const gitleaks = args[0] ?? 'gitleaks';
  const config = join(root, '.gitleaks.toml');
  const read = (file: string): Buffer =>
    lstatSync(join(root, file)).isSymbolicLink()
      ? Buffer.from(readlinkSync(join(root, file)))
      : readFileSync(join(root, file));
  const { unread, findings } = scanTrackedFiles({ gitleaks, config, files, read });
  const treeProblems = [
    ...findCoverageProblems({ unread, files, read }),
    ...findSecretProblems(findings),
  ];
  for (const problem of treeProblems) process.stderr.write(`${problem}.\n`);
  const lockfileProblems = findLockfileFindings({
    gitleaks,
    config,
    contents: read('pnpm-lock.yaml'),
  });
  for (const problem of lockfileProblems) process.stderr.write(`${problem}.\n`);
  const pictureProblems = unreadPictures(unread, read).flatMap((file) =>
    findPictureFindings({ gitleaks, config, file, contents: read(file) }),
  );
  for (const problem of pictureProblems) process.stderr.write(`${problem}.\n`);
  return treeProblems.length || lockfileProblems.length || pictureProblems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
