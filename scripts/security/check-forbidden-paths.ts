#!/usr/bin/env node

import process from 'node:process';
import { readSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { isForbiddenBasename } from './check-secret-path-policy.ts';

function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = normalized.split('/');

  return parts[parts.length - 1] ?? normalized;
}

export function isForbiddenPath(filePath: string): boolean {
  return isForbiddenBasename(basename(filePath));
}

export function findForbiddenPaths(paths: readonly string[]): string[] {
  return paths.filter((filePath) => filePath !== '' && isForbiddenPath(filePath));
}

type Options = { context: string; stdin0: boolean; help?: boolean };

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    context: 'paths',
    stdin0: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === '--stdin0') {
      options.stdin0 = true;
      continue;
    }

    if (arg === '--context') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error(
          '--context requires a value. Name where the paths came from, such as --context tracked.',
        );
      }
      options.context = value;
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
  console.log(`Usage: node scripts/security/check-forbidden-paths.ts --stdin0 [--context NAME]

Reads repository-relative paths from stdin and rejects committed secret-bearing
filenames by path alone, including empty files that content scanners cannot see.`);
}

function readFdToUtf8(fd: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(65536);

  for (;;) {
    let bytesRead;
    try {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null);
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK' || error.code === 'EINTR')
      ) {
        continue;
      }
      throw error;
    }

    if (bytesRead === 0) {
      break;
    }

    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
  }

  return Buffer.concat(chunks).toString('utf8');
}

function readStdinPaths(stdin0: boolean): string[] {
  return readFdToUtf8(0).split(stdin0 ? '\0' : /\r?\n/);
}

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

  if (!options.stdin0) {
    console.error(
      'check-forbidden-paths: --stdin0 is required. Pipe NUL-separated paths in, such as git ls-files -z | node scripts/security/check-forbidden-paths.ts --stdin0.',
    );
    printHelp();
    process.exitCode = 2;
    return;
  }

  const forbiddenPaths = findForbiddenPaths(readStdinPaths(options.stdin0));
  if (forbiddenPaths.length === 0) {
    return;
  }

  for (const filePath of forbiddenPaths) {
    console.error(`Forbidden ${options.context} file path: ${filePath}`);
  }
  console.error(
    'Commit documented env templates only (.env.example or .env.sample); do not commit credentials, wallet, keypair, authority, private key, token, or service-account files.',
  );
  process.exitCode = 1;
}

function isDirectInvocation(): boolean {
  const invokedPath = process.argv[1];
  if (!invokedPath) {
    return false;
  }

  try {
    return import.meta.url === pathToFileURL(realpathSync(invokedPath)).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main();
}
