import { AsyncLocalStorage } from 'node:async_hooks';
import { writeEvidenceFile } from './evidence-file.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { recordEncryptedFileCustody } from '@stendar/client-protocol/installation';

import { reportedFailure, failureDetail, failedCommandStatus } from './failure-detail.js';
import { inheritedProcessEnvironment } from './process-environment.js';
import type { runProductCommand } from './product-command.js';
import { driveTerminal, type TerminalResult } from './terminal-driver.js';
import type { InstalledRelease, InvariantResult, ProductLaunch, ScenarioContext } from './types.js';

export interface Unparsed {
  readonly kind: 'unparsed';
  readonly toString: () => string;
  readonly toJSON: () => string;
}

export const unparsed: Unparsed = {
  kind: 'unparsed',
  toString: () => 'unparsed',
  toJSON: () => 'unparsed',
};

export const isUnparsed = (value: unknown): value is Unparsed => value === unparsed;

export const fileText = (path: string): string | undefined =>
  existsSync(path) ? readFileSync(path, 'utf8') : undefined;

export const parsedJson = (text: string | undefined): unknown => {
  if (text === undefined) return unparsed;
  try {
    return JSON.parse(text);
  } catch {
    return unparsed;
  }
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  isRecord(value) ? value : undefined;

export const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export const serialized = (value: unknown): string => JSON.stringify(value);

const decimalScale = 18;
export const decimalUnit = 10n ** BigInt(decimalScale);

export const decimalUnits = (text: string): bigint | undefined => {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/u.exec(text);
  const fraction = match?.[2] ?? '';
  if (match?.[1] === undefined || fraction.length > decimalScale) return undefined;
  return BigInt(match[1]) * decimalUnit + BigInt(fraction.padEnd(decimalScale, '0'));
};

export const decimalText = (units: bigint): string => {
  const whole = units / decimalUnit;
  const fraction = (units % decimalUnit).toString().padStart(decimalScale, '0').replace(/0+$/u, '');
  return fraction.length === 0 ? whole.toString() : `${whole.toString()}.${fraction}`;
};

export const sameAmount = (actual: string | null | undefined, expected: string): boolean => {
  if (actual === null || actual === undefined) return false;
  const units = decimalUnits(actual);
  return units !== undefined && units === decimalUnits(expected);
};

const evidenceNamePattern = /^[A-Za-z0-9._-]{1,128}$/;
export const verifierUnlockPassphrase = 'verify-stendar scratch installation custody';
export const verifierUnlockDescriptor = 3;
export const verifierAdmissionDescriptor = 4;
export const verifierSetupArguments = [
  'setup',
  '--route',
  'global',
  '--recovery-codes',
  'decline',
  '--automation',
] as const;

export function passed(id: string): InvariantResult {
  return { id, status: 'passed' };
}

export function failed(id: string, detail: string): InvariantResult {
  return { id, status: 'failed', detail };
}

export function verdict(id: string, failures: readonly string[]): InvariantResult {
  return failures.length === 0 ? passed(id) : failed(id, failures.join('; '));
}

export function createEvidenceWriter(
  evidenceRoot: string,
  record?: (name: string) => void,
): (name: string, body: string) => void {
  const write = AsyncLocalStorage.bind(writeEvidenceFile);
  return (name, body) => {
    if (!evidenceNamePattern.test(name)) {
      throw reportedFailure('evidence file name rejected');
    }
    const path = join(evidenceRoot, name);
    if (resolve(dirname(path)) !== resolve(evidenceRoot)) {
      throw reportedFailure('evidence path rejected');
    }
    record?.(name);
    write(path, body.endsWith('\n') ? body : `${body}\n`);
  };
}

export const cliCompileCache = (scratchRoot: string, enabled = false) =>
  enabled ? { NODE_COMPILE_CACHE: join(scratchRoot, 'cli-compile-cache') } : {};

export function createScenarioTools(options: {
  readonly root: string;
  readonly scratchRoot: string;
  readonly evidenceRoot: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly daemonPid: number;
  readonly startupNonce: string;
  readonly daemonToken: string;
  readonly passphrase: string;
  readonly signal: AbortSignal;
  readonly cacheCli?: boolean;
  readonly cli: ProductLaunch;
  readonly mcp: ProductLaunch;
  readonly installedRelease?: InstalledRelease;
  readonly secrets: string[];
  readonly scriptCommand: string;
  readonly runCommand: typeof runProductCommand;
  readonly trackInstalledHome: ScenarioContext['trackInstalledHome'];
  readonly runCliInInstallation: ScenarioContext['runCliInInstallation'];
  readonly restartDaemon: ScenarioContext['restartDaemon'];
  readonly enrollThroughDescriptor?: ScenarioContext['enrollThroughDescriptor'];
  readonly readVenueRecord?: ScenarioContext['readVenueRecord'];
  readonly readCoinbaseRecord?: ScenarioContext['readCoinbaseRecord'];
  readonly readCoinbaseOrders?: ScenarioContext['readCoinbaseOrders'];
  readonly telegram?: ScenarioContext['telegram'];
}): ScenarioContext {
  const writeEvidence = createEvidenceWriter(options.evidenceRoot);
  const cliEnv: NodeJS.ProcessEnv = {
    ...inheritedProcessEnvironment(),
    ...cliCompileCache(options.scratchRoot, options.cacheCli),
    ...localRuntimeBindings({
      scratchRoot: options.scratchRoot,
      startupNonce: options.startupNonce,
    }),
  };
  const cliArgs = (args: readonly string[]) => [...options.cli.args, ...args];
  const runResult = (args: readonly string[], input?: string) =>
    options.runCommand({
      command: options.cli.command,
      args: cliArgs(args),
      cwd: options.root,
      env: cliEnv,
      input,
      signal: options.signal,
    });
  return {
    root: options.root,
    scratchRoot: options.scratchRoot,
    evidenceRoot: options.evidenceRoot,
    baseUrl: options.baseUrl,
    port: options.port,
    daemonPid: options.daemonPid,
    startupNonce: options.startupNonce,
    daemonToken: options.daemonToken,
    passphrase: options.passphrase,
    signal: options.signal,
    cli: options.cli,
    mcp: options.mcp,
    ...(options.installedRelease ? { installedRelease: options.installedRelease } : {}),
    restartDaemon: AsyncLocalStorage.bind(options.restartDaemon),
    ...(options.enrollThroughDescriptor
      ? { enrollThroughDescriptor: options.enrollThroughDescriptor }
      : {}),
    ...(options.readVenueRecord ? { readVenueRecord: options.readVenueRecord } : {}),
    ...(options.readCoinbaseRecord ? { readCoinbaseRecord: options.readCoinbaseRecord } : {}),
    ...(options.readCoinbaseOrders ? { readCoinbaseOrders: options.readCoinbaseOrders } : {}),
    ...(options.telegram ? { telegram: options.telegram } : {}),
    rememberSecret: (value) => {
      if (value.length >= 16) options.secrets.push(value);
    },
    writeEvidence,
    runTerminal: ({
      command,
      args,
      steps,
      pagePrompt,
      environment = {},
      promptTimeoutMs,
      exitTimeoutMs,
      onOutput,
    }) => {
      for (const step of steps) {
        if (step.secret) options.secrets.push(step.input);
      }
      return driveTerminal({
        scriptCommand: options.scriptCommand,
        command,
        args,
        cwd: options.root,
        env: { ...inheritedProcessEnvironment(), ...environment },
        steps,
        secrets: () => options.secrets,
        ...(pagePrompt === undefined ? {} : { pagePrompt }),
        ...(promptTimeoutMs === undefined ? {} : { promptTimeoutMs }),
        ...(exitTimeoutMs === undefined ? {} : { exitTimeoutMs }),
        ...(onOutput === undefined ? {} : { onOutput }),
        signal: options.signal,
      }).catch((cause: unknown) => {
        throw reportedFailure(
          failureDetail(cause, 'The terminal interaction failed'),
          { cause },
          failedCommandStatus(cause),
        );
      });
    },
    runCli: async (args, input) => {
      const result = await runResult(args, input);
      if (result.status !== 0) {
        throw reportedFailure(
          result.status === null
            ? 'CLI ended without an exit code'
            : 'CLI exited ' + String(result.status),
          { cause: result },
        );
      }
      return result.stdout;
    },
    runCliResult: runResult,
    runCliInInstallation: AsyncLocalStorage.bind(options.runCliInInstallation),
    trackInstalledHome: options.trackInstalledHome,
    startCli: (args, { input, inputDescriptor }) => {
      let stdout = '';
      const result = options.runCommand({
        command: options.cli.command,
        args: cliArgs(args),
        cwd: options.root,
        env: cliEnv,
        input,
        ...(inputDescriptor === undefined
          ? {}
          : { descriptor: { kind: 'input' as const, content: inputDescriptor } }),
        onStdout: (text) => {
          stdout += text;
        },
        signal: options.signal,
      });
      return { stdout: () => stdout, result };
    },
    runCliWithOutputDescriptor: (args, input) =>
      options.runCommand({
        command: options.cli.command,
        args: cliArgs(args),
        cwd: options.root,
        env: cliEnv,
        input,
        descriptor: { kind: 'output' },
        signal: options.signal,
      }),
    runProductWithInput: ({ command, args, environment = {}, input, inputDescriptor }) =>
      options.runCommand({
        command,
        args,
        cwd: options.root,
        env: { ...inheritedProcessEnvironment(), ...environment },
        input,
        ...(inputDescriptor === undefined
          ? {}
          : { descriptor: { kind: 'input' as const, content: inputDescriptor } }),
        signal: options.signal,
      }),
    runProduct: (command, args, environment = {}, timeoutMs, environmentMode) =>
      options.runCommand({
        command,
        args,
        cwd: options.root,
        env:
          environmentMode === 'replace'
            ? { ...environment }
            : { ...inheritedProcessEnvironment(), ...environment },
        signal: options.signal,
        timeoutMs,
      }),
  };
}

export function prepareScratchLayout(scratchRoot: string): void {
  for (const name of ['config', 'state', 'cli-state', 'workspace', 'secrets']) {
    mkdirSync(join(scratchRoot, name), { recursive: true, mode: 0o700 });
  }
  recordEncryptedFileCustody(join(scratchRoot, 'config'));
}

export function createRunSecrets(): {
  readonly daemonToken: string;
  readonly passphrase: string;
  readonly startupNonce: string;
} {
  return {
    daemonToken: randomBytes(32).toString('base64url'),
    passphrase: 'verify stendar composed passphrase',
    startupNonce: randomUUID(),
  };
}

export function localRuntimeBindings(input: {
  readonly scratchRoot: string;
  readonly startupNonce: string;
}): NodeJS.ProcessEnv {
  return {
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(input.scratchRoot, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(input.scratchRoot, 'state'),
    STENDAR_LOCAL_RUNTIME_LOG_PATH: join(input.scratchRoot, 'state', 'runtime.log'),
    STENDAR_LOCAL_RUNTIME_STARTUP_NONCE: input.startupNonce,
    STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: join(input.scratchRoot, 'state', 'secrets.enc.json'),
    STENDAR_CLI_STATE_DIR: join(input.scratchRoot, 'cli-state'),
  };
}

export const definedEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );

const loginPrompt = 'Login passphrase: ';

export const shownRecoveryCodes = (output: string): readonly string[] =>
  output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[0-9A-Z]{4}(?:-[0-9A-Z]{4}){4}$/u.test(line));

export const terminalEvidence = (run: TerminalResult) => ({
  status: run.status,
  stdout: run.stdout,
  transcript: run.transcript,
});

export const runCliAtTerminal = (
  context: Pick<
    ScenarioContext,
    'runTerminal' | 'cli' | 'scratchRoot' | 'startupNonce' | 'passphrase'
  >,
  input: {
    readonly args: readonly string[];
    readonly confirmations: readonly {
      readonly prompt: string;
      readonly input: string;
      readonly timeoutMs?: number;
    }[];
    readonly pagePrompt?: string;
    readonly promptTimeoutMs?: number;
    readonly exitTimeoutMs?: number;
    readonly onOutput?: (terminal: string) => void;
  },
): Promise<TerminalResult> =>
  context.runTerminal({
    ...(input.pagePrompt === undefined ? {} : { pagePrompt: input.pagePrompt }),
    ...(input.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: input.promptTimeoutMs }),
    ...(input.exitTimeoutMs === undefined ? {} : { exitTimeoutMs: input.exitTimeoutMs }),
    ...(input.onOutput === undefined ? {} : { onOutput: input.onOutput }),
    command: context.cli.command,
    args: [...context.cli.args, ...input.args],
    environment: definedEnvironment(
      localRuntimeBindings({
        scratchRoot: context.scratchRoot,
        startupNonce: context.startupNonce,
      }),
    ),
    steps: [
      { prompt: loginPrompt, input: context.passphrase, secret: true },
      ...input.confirmations.map((confirmation) => ({ ...confirmation, secret: false })),
    ],
  });
