#!/usr/bin/env node

import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLASSIFICATIONS = new Set<unknown>(['public', 'private']);

export const CLASSIFICATIONS_PATH = 'scripts/open-source/readiness-classifications.json';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export interface ClassificationEntry {
  readonly path: string;
  readonly classification: unknown;
}

export interface SurfaceConflict {
  readonly surface: string;
  readonly classifications: unknown[];
}

export interface ReadinessResult {
  readonly ok: boolean;
  readonly issues: string[];
  readonly surfaceCount: number;
  readonly entryCount: number;
  readonly fatal: boolean;
}

const property = (value: unknown, key: string): unknown => {
  if (typeof value !== 'object' || value === null) return undefined;
  const found: unknown = Reflect.get(value, key);
  return found;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function parseRows(jsonText: string): { rows: unknown; errors: string[] } {
  try {
    const rows: unknown = JSON.parse(jsonText);
    return { rows, errors: [] };
  } catch (error) {
    return {
      rows: [],
      errors: [
        `${CLASSIFICATIONS_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

export function parseClassifications(jsonText: string): {
  entries: ClassificationEntry[];
  errors: string[];
} {
  const { rows, errors } = parseRows(jsonText);
  if (!Array.isArray(rows)) {
    return { entries: [], errors: [`${CLASSIFICATIONS_PATH} must be a JSON array of rows.`] };
  }

  const entries: ClassificationEntry[] = [];
  const seenPaths = new Set<string>();
  const rowList: readonly unknown[] = rows;

  rowList.forEach((row, index) => {
    const rowPath = property(row, 'path');
    const classification = property(row, 'classification');
    const path = isNonEmptyString(rowPath) ? rowPath.trim().replace(/\/$/, '') : '';
    if (path === '') {
      errors.push(`Classification row ${index} has no path`);
      return;
    }
    if (seenPaths.has(path)) {
      errors.push(`Duplicate classification row for ${path}`);
    }
    seenPaths.add(path);
    if (!CLASSIFICATIONS.has(classification)) {
      errors.push(`Invalid classification "${String(classification)}" for ${path}`);
    }
    if (!isNonEmptyString(property(row, 'reason'))) {
      errors.push(`Classification row for ${path} has no reason`);
    }
    entries.push({ path, classification });
  });

  return { entries, errors };
}

export function privateClassifiedPaths(repoRoot: string): string[] {
  const classificationsFile = join(repoRoot, CLASSIFICATIONS_PATH);
  if (!existsSync(classificationsFile)) return [];
  return parseClassifications(readFileSync(classificationsFile, 'utf8'))
    .entries.filter((entry) => entry.classification === 'private')
    .map((entry) => entry.path);
}

export function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function pathMatchesSurface(path: string, surface: string): boolean {
  return path === surface || (path.includes('*') && patternToRegExp(path).test(surface));
}

function isContainerOf(surface: string, path: string): boolean {
  return path.startsWith(`${surface}/`);
}

export function classificationsForSurface(
  surface: string,
  entries: readonly ClassificationEntry[],
): unknown[] {
  const classifications = new Set<unknown>();
  for (const entry of entries) {
    if (pathMatchesSurface(entry.path, surface)) {
      classifications.add(entry.classification);
    }
  }
  return [...classifications].sort();
}

export function findConflictingSurfaces(
  surfaces: readonly string[],
  entries: readonly ClassificationEntry[],
): SurfaceConflict[] {
  return surfaces
    .map((surface) => ({ surface, classifications: classificationsForSurface(surface, entries) }))
    .filter((match) => match.classifications.length > 1);
}

export function findUnclassifiedSurfaces(
  surfaces: readonly string[],
  entries: readonly ClassificationEntry[],
): string[] {
  return surfaces.filter(
    (surface) =>
      !entries.some(
        (entry) => pathMatchesSurface(entry.path, surface) || isContainerOf(surface, entry.path),
      ),
  );
}

export function parseWorkspaceGlobs(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const globs: string[] = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) {
      continue;
    }
    const itemMatch = line.match(/^\s*-\s*['"]?([^'"]+?)['"]?\s*$/);
    if (itemMatch) {
      globs.push((itemMatch[1] ?? '').trim());
      continue;
    }
    if (/^\S/.test(line)) {
      break;
    }
  }
  return globs;
}

export function enumerateWorkspacePackages(repoRoot: string, workspaceYaml: string): string[] {
  const globs = parseWorkspaceGlobs(workspaceYaml);
  const packages = new Set<string>();
  for (const glob of globs) {
    if (glob.includes('*')) {
      const base = glob.replace(/\/\*$/, '');
      const baseDir = join(repoRoot, base);
      if (!existsSync(baseDir)) {
        continue;
      }
      for (const name of readdirSync(baseDir)) {
        const dir = join(baseDir, name);
        if (statSync(dir).isDirectory() && existsSync(join(dir, 'package.json'))) {
          packages.add(`${base}/${name}`);
        }
      }
    } else if (existsSync(join(repoRoot, glob, 'package.json'))) {
      packages.add(glob);
    }
  }
  return [...packages].sort();
}

export function gitTrackedFiles(repoRoot: string): string[] | null {
  try {
    const output = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return output.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

export function topLevelTrackedDirectories(trackedFiles: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const file of trackedFiles) {
    const slashIndex = file.indexOf('/');
    if (slashIndex > 0) {
      directories.add(file.slice(0, slashIndex));
    }
  }
  return [...directories].sort();
}

export function topLevelTrackedFiles(trackedFiles: readonly string[]): string[] {
  return trackedFiles.filter((file) => !file.includes('/')).sort();
}

export function workflowFiles(trackedFiles: readonly string[]): string[] {
  return trackedFiles.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)).sort();
}

export function collectReadinessIssues(repoRoot: string): ReadinessResult {
  const { entries, errors } = parseClassifications(
    readFileSync(join(repoRoot, CLASSIFICATIONS_PATH), 'utf8'),
  );

  const issues = [...errors];

  const trackedFiles = gitTrackedFiles(repoRoot);
  if (!trackedFiles) {
    return {
      ok: false,
      issues: ['Unable to enumerate tracked files via git'],
      surfaceCount: 0,
      entryCount: entries.length,
      fatal: true,
    };
  }

  const workspaceYaml = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const surfaces = [
    ...new Set([
      ...enumerateWorkspacePackages(repoRoot, workspaceYaml),
      ...topLevelTrackedDirectories(trackedFiles),
      ...topLevelTrackedFiles(trackedFiles),
      ...workflowFiles(trackedFiles),
    ]),
  ].sort();

  for (const surface of findUnclassifiedSurfaces(surfaces, entries)) {
    issues.push(`Unclassified repo surface: ${surface}`);
  }

  for (const conflict of findConflictingSurfaces(surfaces, entries)) {
    issues.push(
      `Conflicting classifications for ${conflict.surface}: ${conflict.classifications.join(', ')}`,
    );
  }

  return {
    ok: issues.length === 0,
    issues,
    surfaceCount: surfaces.length,
    entryCount: entries.length,
    fatal: false,
  };
}

function main(): void {
  const result = collectReadinessIssues(REPO_ROOT);

  if (result.ok) {
    console.log(
      `open-source readiness: ${result.surfaceCount} surfaces classified across ${result.entryCount} rows; all rows valid.`,
    );
    return;
  }

  for (const issue of result.issues) {
    console.error(issue);
  }
  console.error(
    `Update ${CLASSIFICATIONS_PATH} so every workspace package, top-level file and directory, and workflow has exactly one classification, public or private, and a one-line reason.`,
  );
  process.exitCode = result.fatal ? 2 : 1;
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
