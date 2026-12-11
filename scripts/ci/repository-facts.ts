import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import { manifestDependencySections } from '../security/ioc-rules.ts';

export type JsonRecord = Readonly<Record<string, unknown>>;

interface PackageManifest extends JsonRecord {
  readonly name: string;
  readonly scripts: Readonly<Record<string, string>>;
}

export interface WorkspacePackage {
  readonly path: string;
  readonly name: string;
}

export interface PackageExportMap {
  readonly packagePath: string;
  readonly packageName: string;
  readonly exports: unknown;
}

interface CiWorkflowStep {
  readonly name: string | null;
  readonly uses: string | null;
  readonly run: string | null;
  readonly workingDirectory: string | null;
}

interface CiWorkflowJob {
  readonly id: string;
  readonly name: string | null;
  readonly runsOn: unknown;
  readonly uses: string | null;
  readonly matrix: unknown;
  readonly steps: readonly CiWorkflowStep[];
}

export interface CiWorkflow {
  readonly path: string;
  readonly name: string | null;
  readonly jobs: readonly CiWorkflowJob[];
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectValue(value: unknown, location: string): JsonRecord {
  if (!isRecord(value)) {
    throw new Error(`${location}: expected an object`);
  }
  return value;
}

function optionalString(value: unknown, location: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`${location}: expected a string`);
  return value;
}

function stringValue(value: unknown, location: string): string {
  const result = optionalString(value, location);
  if (result === null) throw new Error(`${location}: expected a string`);
  return result;
}

function stringMap(value: unknown, location: string): Record<string, string> {
  if (value === undefined) return {};
  const entries = Object.entries(objectValue(value, location));
  return Object.fromEntries(
    entries.map(([key, entry]) => [key, stringValue(entry, `${location}["${key}"]`)]),
  );
}

const dependencyValidationOrder = manifestDependencySections.toSorted(
  (left, right) => Number(left === 'devDependencies') - Number(right === 'devDependencies'),
);

function packageManifest(repoRoot: string, packagePath: string): PackageManifest {
  const manifestPath = packagePath ? `${packagePath}/package.json` : 'package.json';
  const manifest = objectValue(readJson(join(repoRoot, manifestPath)), manifestPath);
  if (typeof manifest.name !== 'string') {
    throw new Error(`${manifestPath}: expected name to be a string`);
  }
  const scripts = stringMap(manifest.scripts, `${manifestPath}#scripts`);
  for (const dependencyClass of dependencyValidationOrder) {
    stringMap(manifest[dependencyClass], `${manifestPath}#${dependencyClass}`);
  }
  return {
    ...manifest,
    name: manifest.name,
    scripts,
  };
}

function trackedFiles(repoRoot: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .sort();
}

function workspacePaths(root: string): string[] {
  return enumerateWorkspacePackages(root, readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'));
}

export function deriveWorkspacePackages(repoRoot: string): WorkspacePackage[] {
  return workspacePaths(repoRoot).map((path) => ({
    path,
    name: packageManifest(repoRoot, path).name,
  }));
}

export function workspaceManifests(root: string): Map<string, PackageManifest> {
  return new Map(['.', ...workspacePaths(root)].map((path) => [path, packageManifest(root, path)]));
}

export function derivePackageExportMaps(repoRoot: string): PackageExportMap[] {
  return [...workspaceManifests(repoRoot)].map(([path, manifest]) => ({
    packagePath: path === '.' ? '' : path,
    packageName: manifest.name,
    exports: manifest.exports ?? null,
  }));
}

function defaultWorkingDirectory(config: JsonRecord): string | null {
  const run = isRecord(config.defaults) ? config.defaults.run : undefined;
  return isRecord(run)
    ? optionalString(run['working-directory'], 'workflow working-directory')
    : null;
}

function workflowStep(step: JsonRecord, directory: string | null): CiWorkflowStep {
  return {
    name: optionalString(step.name, 'workflow step name'),
    uses: optionalString(step.uses, 'workflow step uses'),
    run: optionalString(step.run, 'workflow step run'),
    workingDirectory:
      optionalString(step['working-directory'], 'workflow step working-directory') ?? directory,
  };
}

export function deriveCiWorkflows(repoRoot: string): CiWorkflow[] {
  return trackedFiles(repoRoot)
    .filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))
    .map((workflowPath) => {
      const workflow = objectValue(
        load(readFileSync(join(repoRoot, workflowPath), 'utf8')) ?? {},
        workflowPath,
      );
      if (
        workflow.jobs !== undefined &&
        (typeof workflow.jobs !== 'object' ||
          workflow.jobs === null ||
          Array.isArray(workflow.jobs))
      ) {
        throw new Error(`${workflowPath}: expected jobs to be an object`);
      }
      const jobs = workflow.jobs ?? {};
      return {
        path: workflowPath,
        name: optionalString(workflow.name, `${workflowPath}: name`),
        jobs: Object.entries(jobs).map(([id, value]) => {
          const job = objectValue(value, `${workflowPath}: jobs.${id}`);
          const strategy =
            job.strategy === undefined
              ? {}
              : objectValue(job.strategy, `${workflowPath}: jobs.${id}.strategy`);
          const directory = defaultWorkingDirectory(job) ?? defaultWorkingDirectory(workflow);
          const steps = job.steps ?? [];
          if (!Array.isArray(steps)) {
            throw new Error(`${workflowPath}: jobs.${id}.steps expected an array`);
          }
          return {
            id,
            name: optionalString(job.name, `${workflowPath}: jobs.${id}.name`),
            runsOn: job['runs-on'] ?? null,
            uses: optionalString(job.uses, `${workflowPath}: jobs.${id}.uses`),
            matrix: strategy.matrix ?? null,
            steps: steps.map((step, index) =>
              workflowStep(
                objectValue(step, `${workflowPath}: jobs.${id}.steps[${index}]`),
                directory,
              ),
            ),
          };
        }),
      };
    });
}
