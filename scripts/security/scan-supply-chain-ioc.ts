#!/usr/bin/env node

import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import {
  type IocScanResult,
  hasBlockingFindings,
  scanHostForIocs,
  scanPatchesForIocs,
  scanRepoForIocs,
} from './ioc-rules.ts';

type Options = { host: boolean; patches: boolean; repoRoot: string; help?: boolean };

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    host: false,
    patches: false,
    repoRoot: process.cwd(),
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--host') {
      options.host = true;
      continue;
    }

    if (arg === '--patches') {
      options.patches = true;
      continue;
    }

    if (arg === '--repo-root') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(
          '--repo-root requires a path. Pass the root of a Stendar checkout after it.',
        );
      }
      options.repoRoot = value;
      index += 1;
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}. Use only the options in the usage below.`);
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage: node scripts/security/scan-supply-chain-ioc.ts [--patches] [--host] [--repo-root PATH]

Scans the repository for supply-chain IOC indicators. With --patches, scans only
the pnpm patches under patches/ and those named in patchedDependencies, and needs
no installed packages. With --host, also performs read-only checks of local
Claude/Cursor/MCP persistence surfaces. Findings print path, type, severity, and
summary only; matched command contents are not dumped.`);
}

function printResult(title: string, result: IocScanResult<object>): void {
  console.log(`\n${title}`);
  console.log('-'.repeat(title.length));

  if (result.findings.length === 0) {
    console.log('No IOC findings.');
  } else {
    for (const finding of result.findings) {
      console.log(
        `[${finding.severity.toUpperCase()}] ${finding.type} ${finding.path}: ${finding.message}`,
      );
    }
  }

  if (result.metadata.skipped.length > 0) {
    for (const skipped of result.metadata.skipped) {
      console.log(`[INFO] ${skipped}`);
    }
  }
}

const repoRootRemedy =
  'Pass --repo-root the root of a Stendar checkout, the directory that holds package.json, pnpm-workspace.yaml and pnpm-lock.yaml.';
const blockingFindingRemedy =
  'Blocking IOC findings are incident-response blockers: do not merge, install or run the flagged code. Follow the incident response order in SECURITY.md: remove rogue hooks, MCP servers and persistence units first, then rotate credentials. Remove the flagged dependency, patch or script, or move to a clean version. Only a gypfile finding on a pnpm patch can pass, and only when the SECURITY.md dependency review names the patch path and matches its exact byte hash. Do not add an allow list entry or skip this scan.';

function main(): void {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    printHelp();
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(options.repoRoot);
  let repoRootStat;
  try {
    repoRootStat = fs.statSync(repoRoot);
  } catch {
    console.error(
      `Invalid --repo-root: ${repoRoot} does not exist or is not accessible. ${repoRootRemedy}`,
    );
    process.exitCode = 2;
    return;
  }

  if (!repoRootStat.isDirectory()) {
    console.error(`Invalid --repo-root: ${repoRoot} is not a directory. ${repoRootRemedy}`);
    process.exitCode = 2;
    return;
  }

  const invalidRepoRootReason = validateRepoRoot(repoRoot);
  if (invalidRepoRootReason) {
    console.error(`Invalid --repo-root: ${repoRoot} ${invalidRepoRootReason}. ${repoRootRemedy}`);
    process.exitCode = 2;
    return;
  }

  const [repoTitle, scanRepo] = options.patches
    ? ['pnpm patch IOC scan', scanPatchesForIocs]
    : ['Repository IOC scan', scanRepoForIocs];
  const repoResult = scanRepo(repoRoot);
  printResult(repoTitle, repoResult);

  let hostResult: IocScanResult<{ readonly homeDir: string }> | null = null;
  if (options.host) {
    hostResult = scanHostForIocs();
    printResult('Host IOC sweep', hostResult);
  }

  const hasBlockingRepoFindings = hasBlockingFindings(repoResult.findings, 'repo');
  const hasBlockingHostFindings = hostResult
    ? hasBlockingFindings(hostResult.findings, 'host')
    : false;

  if (hasBlockingRepoFindings || hasBlockingHostFindings) {
    console.log(`\n${blockingFindingRemedy}`);
    process.exitCode = 1;
    return;
  }

  console.log('\nSupply-chain IOC scan passed.');
}

function validateRepoRoot(repoRoot: string): string | null {
  const requiredFiles = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'];
  for (const requiredFile of requiredFiles) {
    const requiredPath = path.join(repoRoot, requiredFile);
    try {
      const stat = fs.statSync(requiredPath);
      if (!stat.isFile()) {
        return `is missing required repository marker ${requiredFile}`;
      }
    } catch {
      return `is missing required repository marker ${requiredFile}`;
    }
  }

  return null;
}

main();
