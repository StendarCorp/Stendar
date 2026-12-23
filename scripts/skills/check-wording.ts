#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

import { instructionRoots } from '../security/check-agent-reads.ts';
import { withoutRepositoryEnvironment } from '../security/git-environment.ts';
import { isDirectInvocation } from '../security/yaml-config.ts';

import { findForbiddenNames, findForbiddenText, namesIn, readVendored } from './refresh-pstack.ts';

export interface ForbiddenWording {
  readonly file: string;
  readonly name: string;
}

const manifestFile = '.agents/pstack.json';

const provenancePaths = [
  '.agents/patches/',
  '.agents/third-party/',
  manifestFile,
  '.agents/skill-sources.json',
];

function trackedInstructions(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...instructionRoots, '.github'], {
    cwd: root,
    encoding: 'utf8',
    env: withoutRepositoryEnvironment(process.env),
  })
    .split('\0')
    .filter((file) => file && !provenancePaths.some((path) => file.startsWith(path)));
}

function readableText(root: string, file: string): string | undefined {
  const path = join(root, file);
  if (!lstatSync(path).isSymbolicLink()) return readFileSync(path, 'utf8');
  const target = realpathSync(path);
  const inside = relative(realpathSync(root), target);
  if (inside.startsWith('..') || !statSync(target).isFile()) return undefined;
  return readFileSync(target, 'utf8');
}

export function findForbiddenInstructionNames(
  root: string,
  { manifest: { forbiddenNames = [] } } = readVendored(root),
): ForbiddenWording[] {
  const files = trackedInstructions(root);
  if (!files.includes('AGENTS.md')) {
    throw new Error(
      'git ls-files found no tracked AGENTS.md, so the wording check would read nothing; run it from the repository root',
    );
  }
  return files.flatMap((file) => {
    const text = readableText(root, file);
    return text === undefined ? [] : namesIn(text, forbiddenNames).map((name) => ({ file, name }));
  });
}

export function findForbiddenWording(root: string): ForbiddenWording[] {
  const vendored = readVendored(root);
  return [
    ...findForbiddenNames(root, vendored),
    ...findForbiddenInstructionNames(root, vendored),
    ...findForbiddenText(root, vendored).map(({ file, phrase }) => ({ file, name: phrase })),
  ];
}

if (isDirectInvocation(import.meta.url)) {
  const found = findForbiddenWording(process.cwd());
  for (const { file, name } of found) {
    process.stderr.write(`${file}: uses "${name}", which ${manifestFile} forbids.\n`);
  }
  if (found.length > 0) process.exitCode = 1;
  else
    process.stdout.write(
      'Agent instructions and vendored skills use no forbidden name or phrase.\n',
    );
}
