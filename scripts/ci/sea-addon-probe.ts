import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { build } from 'esbuild';

import {
  packagedAddons,
  releaseAddonDirectory,
  releaseBinDirectory,
  releaseLauncherProgram,
} from '../../control/src/resources/packaged.ts';
import { nodeArtifact } from '../security/node-artifact.ts';
import { refuseBundleWarnings, releaseBundleOptions } from './release-bundle.ts';
import {
  databasePackage,
  releaseAddonFiles,
  releaseAddonPackages,
  writeSingleExecutable,
} from './release-tarball.ts';

const probeProgramEntry = 'scripts/ci/sea-addon-probe-program.ts';

const probeProgramFile = (platform: NodeJS.Platform): string =>
  platform === 'win32' ? `${releaseLauncherProgram}.exe` : releaseLauncherProgram;

interface ProbeReport {
  readonly platform: string;
  readonly arch: string;
  readonly node: string;
  readonly sqlite: string;
  readonly addon: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const textField = (report: Readonly<Record<string, unknown>>, field: string): string => {
  const value = report[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(
      `the probe program reported no ${field}, so it did not finish its SQLite check`,
    );
  }
  return value;
};

export function parseProbeReport({
  stdout,
  stored,
  expected,
}: {
  readonly stdout: string;
  readonly stored: string;
  readonly expected: { readonly platform: string; readonly arch: string; readonly node: string };
}): ProbeReport {
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed) || !isRecord(parsed.row)) {
    throw new Error(`the probe program printed ${stdout.trim()}, which is not a probe report`);
  }
  if (parsed.sea !== true) {
    throw new Error(
      'the probe program ran as plain Node, not as a single executable, so it proves nothing about the release build',
    );
  }
  if (parsed.row.value !== stored) {
    throw new Error(
      `the probe program read ${JSON.stringify(parsed.row.value)} back from SQLite, not the ${stored} it wrote`,
    );
  }
  const report = {
    platform: textField(parsed, 'platform'),
    arch: textField(parsed, 'arch'),
    node: textField(parsed, 'node'),
    sqlite: textField(parsed.row, 'sqlite'),
    addon: textField(parsed, 'addon'),
  };
  for (const field of ['platform', 'arch', 'node'] as const) {
    if (report[field] !== expected[field]) {
      throw new Error(
        `the probe program ran with ${field} ${report[field]}, not the ${expected[field]} that built it`,
      );
    }
  }
  return report;
}

export async function buildSeaAddonProbe({
  repositoryRoot,
  directory,
}: {
  readonly repositoryRoot: string;
  readonly directory: string;
}): Promise<string> {
  const pinned = `v${nodeArtifact('linux_x64').version}`;
  if (process.version !== pinned) {
    throw new Error(
      `the probe runs on Node ${process.version}, not the ${pinned} that .nvmrc pins, so it would not prove the release build. Run it with the pinned Node.`,
    );
  }
  const work = mkdtempSync(join(tmpdir(), 'stendar-sea-probe-build-'));
  try {
    const mainFile = join(work, 'probe.mjs');
    const bundled = realpathSync(
      dirname(
        createRequire(join(repositoryRoot, 'package.json')).resolve(
          `${databasePackage}/package.json`,
        ),
      ),
    );
    const shipped = realpathSync(releaseAddonPackages(repositoryRoot)['better-sqlite3']);
    if (bundled !== shipped) {
      throw new Error(
        `the probe would bundle ${databasePackage} from ${bundled}, but the release ships the SQLite module of ${shipped}. Pin the same version in the root package.json as in apps/local-runtime and install again.`,
      );
    }
    const bundle = await build(
      releaseBundleOptions({ repositoryRoot, entry: probeProgramEntry, outputFile: mainFile }),
    );
    refuseBundleWarnings({ entry: probeProgramEntry, warnings: bundle.warnings });
    const program = join(directory, releaseBinDirectory, probeProgramFile(process.platform));
    mkdirSync(dirname(program), { recursive: true });
    writeSingleExecutable({
      mainFile,
      output: program,
      nodeExecutable: process.execPath,
      assets: {},
      workingDirectory: work,
    });
    if (process.platform === 'darwin')
      execFileSync('codesign', ['--force', '--sign', '-', program]);
    const addonDirectory = join(directory, releaseAddonDirectory);
    mkdirSync(addonDirectory, { recursive: true });
    copyFileSync(
      releaseAddonFiles(repositoryRoot)['better-sqlite3'],
      join(addonDirectory, packagedAddons['better-sqlite3'].file),
    );
    return program;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const probeEnvironmentNames = ['PATH', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot'] as const;

const probeEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    probeEnvironmentNames.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );

export function runSeaAddonProbe({
  program,
  env,
}: {
  readonly program: string;
  readonly env: NodeJS.ProcessEnv;
}): ProbeReport {
  const stored = `stendar-sea-probe-${randomUUID()}`;
  const stdout = execFileSync(program, [stored], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return parseProbeReport({
    stdout,
    stored,
    expected: { platform: process.platform, arch: process.arch, node: process.version },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, target: { type: 'string' } },
  });
  if (values.out === undefined || values.target === undefined) {
    throw new Error(
      'pass --target <platform>-<arch> for the system to prove and --out <directory> for the probe program and its SQLite module',
    );
  }
  const running = `${process.platform}-${process.arch}`;
  if (running !== values.target) {
    throw new Error(
      `the probe runs on ${running}, not the ${values.target} it should prove. Run it on a ${values.target} runner.`,
    );
  }
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const program = await buildSeaAddonProbe({ repositoryRoot, directory: resolve(values.out) });
  const report = runSeaAddonProbe({ program, env: probeEnvironment() });
  const line = `The single executable on ${report.platform}-${report.arch} (Node ${report.node}) loaded ${report.addon} and read back a row from SQLite ${report.sqlite}.`;
  process.stdout.write(`${line}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined) appendFileSync(summary, `${line}\n`);
}
