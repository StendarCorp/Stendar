#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODELS, touchedModels } from './drift.ts';
import { javaEnvironment } from './environment.ts';
import { readSetting } from './settings.ts';

const TLA2TOOLS = {
  version: '1.7.4',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar',
  sha256: '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88',
};

const formalDirectory = dirname(fileURLToPath(import.meta.url));
const configDirectory = join(formalDirectory, 'configs');

export const specificationFor = (configuration: string): string => {
  const owner = MODELS.find(({ configurations }) =>
    configurations.some((listed) => listed === configuration),
  );
  if (owner === undefined) {
    throw new Error(
      `formal/configs/${configuration}.cfg belongs to no model in formal/models.json`,
    );
  }
  return basename(owner.model);
};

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
  | { readonly kind: 'violation'; readonly property: string }
  | { readonly kind: 'simulation' };

interface TlcRun {
  readonly status: number | null;
  readonly output: string;
}

type Sources = Readonly<Record<string, string>>;

export const reproducedViolations: Readonly<Record<string, string>> = Object.fromEntries(
  MODELS.flatMap(({ violations }) => Object.entries(violations)),
);

const expectation = (name: string): Expectation => {
  const property = Object.hasOwn(reproducedViolations, name)
    ? reproducedViolations[name]
    : undefined;
  return property === undefined ? { kind: 'pass' } : { kind: 'violation', property };
};

const spawnTlc = (
  directory: string,
  args: readonly string[],
  take: (line: string) => boolean,
): Promise<TlcRun> =>
  new Promise((resolve, reject) => {
    const child = spawn('java', args, {
      cwd: directory,
      env: javaEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let complaints = '';
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const read = new Promise<void>((done) => {
      lines.on('close', () => done());
    });
    lines.on('line', (line) => {
      if (!take(line)) output += line + '\n';
    });
    child.stderr.on('data', (chunk: Buffer) => {
      complaints += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (status) => {
      void read.then(() => resolve({ status, output: output + complaints }));
    });
  });

export const sourceOf = (specification: string): Promise<string> =>
  readFile(join(formalDirectory, specification), 'utf8');

export const runTlc = async (
  jar: string,
  specification: string,
  options: readonly string[],
  { sources, take = () => false }: { sources?: Sources; take?: (line: string) => boolean } = {},
): Promise<TlcRun> => {
  const scratch = await mkdtemp(join(tmpdir(), 'stendar-tlc-run-'));
  const model = join(scratch, 'model');
  const modules = join(scratch, 'modules');
  try {
    await Promise.all([mkdir(model), mkdir(modules)]);
    const files = sources ?? { [specification]: await sourceOf(specification) };
    for (const [name, source] of Object.entries(files)) await writeFile(join(model, name), source);
    return await spawnTlc(
      model,
      [`-Djava.io.tmpdir=${modules}`, '-cp', jar, 'tlc2.TLC', ...options, specification],
      take,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const checkConfiguration = async (jar: string, name: string, metadir: string): Promise<TlcRun> => {
  const config = join(configDirectory, `${name}.cfg`);
  readSetting(`formal/configs/${name}.cfg`, await readFile(config, 'utf8'));
  return runTlc(jar, specificationFor(name), [
    '-workers',
    'auto',
    '-deadlock',
    '-cleanup',
    '-metadir',
    metadir,
    '-config',
    config,
  ]);
};

const completed = 'Model checking completed. No error has been found.';
const wholeSearch =
  /^[\d,]+ states generated, [1-9][\d,]* distinct states found, 0 states left on queue\.$/u;
const invariantViolated = /^Error: Invariant (\w+) is violated(?:\.| by the initial state:)$/u;
const violationStatus = 12;

export const problemWith = (expected: Expectation, { status, output }: TlcRun): string | null => {
  const lines = output.split('\n');
  const errors = lines.filter((line) => line.startsWith('Error:'));
  if (expected.kind === 'simulation')
    return status === 0 && errors.length === 0 ? null : 'the simulation failed';
  const ended = lines.includes(completed);
  if (expected.kind === 'pass') {
    if (status !== 0 || errors.length > 0 || !ended) return 'TLC found an error';
    return lines.some((line) => wholeSearch.test(line))
      ? null
      : 'TLC saw no state, or stopped before the last one';
  }
  if (ended) return `expected ${expected.property} to be violated, but TLC found no error`;
  const violated = errors.flatMap((line) => invariantViolated.exec(line)?.[1] ?? []);
  return status === violationStatus && violated.join() === expected.property
    ? null
    : `expected ${expected.property} to be violated, got: ${errors[0] ?? 'no verdict'}`;
};

export const relevantSpecifications = (changed: readonly string[]): ReadonlySet<string> =>
  new Set(touchedModels(changed).map(({ model }) => basename(model)));

export const replayedSpecifications: ReadonlySet<string> = new Set(
  MODELS.filter(({ replays }) => replays.length > 0).map(({ model }) => basename(model)),
);

export const changedBetween = (base: string, head: string): readonly string[] =>
  execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' })
    .split('\n')
    .filter((path) => path.length > 0);

const main = async (): Promise<void> => {
  let requested = process.argv.slice(2);
  let relevant: ReadonlySet<string> | null = null;
  if (requested[0] === '--if-changed') {
    const [, base, head] = requested;
    if (base === undefined || head === undefined) {
      throw new Error('usage: node formal/check.ts --if-changed <base> <head>');
    }
    relevant = relevantSpecifications(changedBetween(base, head));
    if (relevant.size === 0) {
      console.log('the change touches neither a model nor modelled code; nothing to check');
      return;
    }
    requested = [];
  }
  const available = (await readdir(configDirectory))
    .filter((name) => name.endsWith('.cfg'))
    .map((name) => basename(name, '.cfg'))
    .filter((name) => relevant === null || relevant.has(specificationFor(name)))
    .sort();
  const unknown = requested.filter((name) => !available.includes(name));
  if (unknown.length > 0) throw new Error(`unknown configuration: ${unknown.join(', ')}`);
  const selected = requested.length > 0 ? requested : available;
  const jar = await cachedJar();
  const scratch = await mkdtemp(join(tmpdir(), 'stendar-tlc-'));
  const failures: string[] = [];
  try {
    for (const name of selected) {
      const expected = expectation(name);
      const started = Date.now();
      const run = await checkConfiguration(jar, name, join(scratch, name));
      const { output } = run;
      const problem = problemWith(expected, run);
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
