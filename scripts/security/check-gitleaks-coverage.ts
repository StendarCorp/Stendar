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

export const skippedByGitleaks = ['.gitleaks.toml', 'pnpm-lock.yaml'];

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const plantedToken = () =>
  `ghp_${[...randomBytes(36)].map((byte) => alphabet[byte % alphabet.length]).join('')}`;

const allowMarker = ['gitleaks', 'allow'].join(':');

interface Finding {
  readonly RuleID: string;
  readonly File: string;
  readonly StartLine: number;
}

interface Scanner {
  readonly gitleaks: string;
  readonly config: string;
}

interface Scratch {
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

function scanDirectory({ gitleaks, config, tree, report }: Scanner & Scratch): Finding[] {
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

function inScratch<T>(prefix: string, scan: (scratch: Scratch) => T): T {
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

function findMissedFiles({ gitleaks, config, files, read }: TrackedFiles): string[] {
  return inScratch('stendar-gitleaks-coverage-', ({ tree, report }) => {
    for (const file of files) {
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      writeFileSync(join(tree, file), Buffer.concat([read(file), plantedLine()]));
    }
    const found = new Set(
      scanDirectory({ gitleaks, config, tree, report })
        .filter((finding) => finding.RuleID === 'github-pat')
        .map((finding) => relative(tree, finding.File)),
    );
    return files.filter((file) => !found.has(file));
  });
}

export function findUnscannedFiles(input: TrackedFiles): string[] {
  const missed = findMissedFiles(input);
  return missed.length ? findMissedFiles({ ...input, files: missed }) : missed;
}

type LockfileScan =
  | { readonly kind: 'read'; readonly findings: readonly Finding[] }
  | { readonly kind: 'not-read' };

function scanLockfile({
  gitleaks,
  config,
  contents,
}: Scanner & { readonly contents: Buffer }): LockfileScan {
  const plantedAt = contents.toString('utf8').split('\n').length + 1;
  return inScratch('stendar-gitleaks-lockfile-', ({ tree, report }) => {
    mkdirSync(tree);
    writeFileSync(join(tree, 'lockfile.txt'), Buffer.concat([contents, plantedLine()]));
    const findings = scanDirectory({ gitleaks, config, tree, report });
    const read = findings.some(
      (finding) => finding.RuleID === 'github-pat' && finding.StartLine === plantedAt,
    );
    return read
      ? { kind: 'read', findings: findings.filter((finding) => finding.StartLine !== plantedAt) }
      : { kind: 'not-read' };
  });
}

export function findLockfileFindings(scan: Scanner & { readonly contents: Buffer }): string[] {
  const first = scanLockfile(scan);
  const scanned = first.kind === 'read' ? first : scanLockfile(scan);
  if (scanned.kind === 'not-read')
    throw new Error(
      'gitleaks did not read the lockfile in two scans, so this check cannot tell whether it holds a secret',
    );
  return scanned.findings.map(
    (finding) =>
      `pnpm-lock.yaml line ${finding.StartLine} holds a ${finding.RuleID} finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile`,
  );
}

export function findCoverageProblems(
  unscanned: readonly string[],
  files: readonly string[],
): string[] {
  const tracked = new Set(files);
  return [
    ...unscanned
      .filter((file) => !skippedByGitleaks.includes(file))
      .map(
        (file) =>
          `gitleaks skips ${file}. Its default allowlist skips files by name, so rename or remove the file`,
      ),
    ...skippedByGitleaks
      .filter((file) => tracked.has(file) && !unscanned.includes(file))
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
  const unscanned = findUnscannedFiles({ gitleaks, config, files, read });
  const problems = [
    ...findCoverageProblems(unscanned, files),
    ...findLockfileFindings({ gitleaks, config, contents: read('pnpm-lock.yaml') }),
  ];
  for (const problem of problems) process.stderr.write(`${problem}.\n`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
