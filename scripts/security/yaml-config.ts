import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { load } from 'js-yaml';

export type YamlMapping = { readonly [key: string]: unknown };

export type YamlParseResult =
  | { readonly value: unknown; readonly error?: undefined }
  | { readonly error: string; readonly value?: undefined };

export type MatchingFile = { readonly file: string; readonly content: string };

export const isMapping = (value: unknown): value is YamlMapping =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseYaml(file: string, source: string): YamlParseResult {
  try {
    return { value: load(source) };
  } catch (error) {
    return {
      error: `${file} is not valid YAML (${error instanceof Error ? error.message : String(error)}); fix the syntax`,
    };
  }
}

export function readMatchingFiles(directory: string, pattern: RegExp): MatchingFile[] {
  return readdirSync(directory)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => {
      const path = join(directory, name);
      return { file: relative(process.cwd(), path), content: readFileSync(path, 'utf8') };
    });
}

export function isDirectInvocation(moduleUrl: string): boolean {
  const invokedPath = process.argv[1];
  if (!invokedPath) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(invokedPath)).href;
  } catch {
    return false;
  }
}

export function reportViolations(violations: readonly string[]): void {
  for (const violation of violations) console.error(violation);
  if (violations.length > 0) process.exitCode = 1;
}
