#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODELLED_PATHS } from './drift.ts';

const TLA2TOOLS = {
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
};

const formalDirectory = dirname(fileURLToPath(import.meta.url));
const configDirectory = join(formalDirectory, 'configs');
const specification = 'MoneyActions.tla';

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export const cachedJar = async (): Promise<string> => {
  const override = process.env.STENDAR_TLA2TOOLS_JAR;
  const cacheRoot = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  const path = override ?? join(cacheRoot, 'stendar', `tla2tools-${TLA2TOOLS.version}.jar`);
  const existing = await readFile(path).catch(() => null);
  if (existing !== null) {
    if (sha256(existing) !== TLA2TOOLS.sha256) {
      throw new Error(`${path} does not match the pinned tla2tools ${TLA2TOOLS.version} digest`);
    }
    return path;
  }
  if (override !== undefined) throw new Error(`STENDAR_TLA2TOOLS_JAR names a missing file`);
  const response = await fetch(TLA2TOOLS.url);
  if (!response.ok) throw new Error(`downloading tla2tools failed with HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== TLA2TOOLS.sha256) {
    throw new Error(
      `the downloaded tla2tools ${TLA2TOOLS.version} does not match its pinned digest`,
    );
  }
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.partial`;
  await writeFile(partial, bytes);
  await rename(partial, path);
  return path;
};

type Expectation =
  | { readonly kind: 'pass' }
  | { readonly kind: 'violation'; readonly property: string };

interface TlcRun {
  readonly status: number | null;
  readonly output: string;
}

export const reproducedViolations: Readonly<Record<string, string>> = {
  'repro-allowance-count': 'OrdersWithinGrantCount',
  'repro-early-close': 'LedgerCoversVenue',
  'repro-phone-approval': 'ApprovalNeedsConfirmingRoute',
  'repro-plan-twice': 'PlanOrderedOnce',
  'repro-weak-close': 'LedgerCoversVenue',
};

const expectation = (name: string): Expectation => {
  const property = Object.hasOwn(reproducedViolations, name)
    ? reproducedViolations[name]
    : undefined;
  return property === undefined ? { kind: 'pass' } : { kind: 'violation', property };
};

export const runTlc = (jar: string, options: readonly string[]): Promise<TlcRun> =>
  new Promise((resolve, reject) => {
    const child = spawn('java', ['-cp', jar, 'tlc2.TLC', ...options, specification], {
      cwd: formalDirectory,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, output }));
  });

const checkConfiguration = (jar: string, config: string, metadir: string): Promise<TlcRun> =>
  runTlc(jar, [
    '-workers',
    'auto',
    '-deadlock',
    '-cleanup',
    '-metadir',
    metadir,
    '-config',
    config,
  ]);

const verdict = (expected: Expectation, { status, output }: TlcRun): string | null => {
  const passed =
    status === 0 && output.includes('Model checking completed. No error has been found.');
  const violation =
    /Error: (?:Invariant|Temporal properties were violated|Action property) ?(\w*)/u.exec(output);
  if (expected.kind === 'pass') return passed ? null : 'TLC found an error';
  if (passed) return `expected ${expected.property} to be violated, but TLC found no error`;
  return output.includes(`Invariant ${expected.property} is violated`)
    ? null
    : `expected ${expected.property} to be violated, got: ${violation?.[0] ?? 'no verdict'}`;
};

export const modelRelevant = (base: string, head: string): boolean =>
  execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' })
    .split('\n')
    .some((path) => path.startsWith('formal/') || MODELLED_PATHS.includes(path));

const main = async (): Promise<void> => {
  let requested = process.argv.slice(2);
  if (requested[0] === '--if-changed') {
    const [, base, head] = requested;
    if (base === undefined || head === undefined) {
      throw new Error('usage: node formal/check.ts --if-changed <base> <head>');
    }
    if (!modelRelevant(base, head)) {
      console.log('the change touches neither the model nor modelled code; nothing to check');
      return;
    }
    requested = [];
  }
  const available = (await readdir(configDirectory))
    .filter((name) => name.endsWith('.cfg'))
    .map((name) => basename(name, '.cfg'))
    .sort();
  const unknown = requested.filter((name) => !available.includes(name));
  if (unknown.length > 0) throw new Error(`unknown configuration: ${unknown.join(', ')}`);
  const selected = requested.length > 0 ? requested : available;
  const jar = await cachedJar();
  const scratch = await mkdtemp(join(tmpdir(), 'stendar-tlc-'));
  const failures: string[] = [];
  try {
    for (const name of selected) {
      const config = join(configDirectory, `${name}.cfg`);
      const expected = expectation(name);
      const started = Date.now();
      const run = await checkConfiguration(jar, config, join(scratch, name));
      const { output } = run;
      const problem = verdict(expected, run);
      const seconds = ((Date.now() - started) / 1000).toFixed(0);
      if (problem === null) {
        console.log(`ok   ${name} (${seconds}s)`);
      } else {
        console.log(`FAIL ${name} (${seconds}s): ${problem}`);
        console.log(output);
        failures.push(name);
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.error(`model check failed: ${failures.join(', ')}`);
    process.exitCode = 1;
  }
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
