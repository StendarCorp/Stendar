import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from './isolated-home.js';

export const repositoryRoot = resolve(import.meta.dirname, '..');

export const nestedRunLimitMilliseconds = 25_000;

export const temporaryTests = (files: Readonly<Record<string, string>>): string => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-nested-vitest-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  symlinkSync(join(repositoryRoot, 'node_modules'), join(directory, 'node_modules'));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
  return directory;
};

export const runVitest = async (
  args: readonly string[],
  {
    env = {},
    onOutput = () => {},
  }: {
    readonly env?: Readonly<Record<string, string>>;
    readonly onOutput?: (output: string) => void;
  } = {},
): Promise<{ readonly exitCode: number | null; readonly output: string }> => {
  const child = spawn(
    process.execPath,
    [join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', ...args],
    {
      cwd: repositoryRoot,
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, CI: 'true', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: nestedRunLimitMilliseconds,
    },
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += stripVTControlCharacters(chunk);
      onOutput(output);
    });
  await once(child, 'close');
  return { exitCode: child.exitCode, output };
};
