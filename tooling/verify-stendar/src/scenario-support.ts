import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { recordEncryptedFileCustody } from '@stendar/client-protocol/installation';

import { inheritedProcessEnvironment } from './process-environment.js';
import { runProductCommand } from './product-command.js';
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

export const reasonSeparator = '; ';

export function reasonsDetail(reasons: readonly string[]): string {
  return reasons.join(reasonSeparator);
}

export function failed(id: string, reason: string, ...more: readonly string[]): InvariantResult {
  return { id, status: 'failed', detail: reasonsDetail([reason, ...more]) };
}

export function verdict(id: string, failures: readonly string[]): InvariantResult {
  const [first, ...rest] = failures;
  return first === undefined ? passed(id) : failed(id, first, ...rest);
}

export function failedBecause(
  id: string,
  reasons: readonly string[],
  otherwise: string,
): InvariantResult {
  const [first = otherwise, ...rest] = reasons;
  return failed(id, first, ...rest);
}

function createEvidenceWriter(evidenceRoot: string): (name: string, body: string) => void {
  return (name, body) => {
    if (!evidenceNamePattern.test(name)) {
      throw new Error('evidence file name rejected');
    }
    const path = join(evidenceRoot, name);
    if (resolve(dirname(path)) !== resolve(evidenceRoot)) {
      throw new Error('evidence path rejected');
    }
    writeFileSync(path, body.endsWith('\n') ? body : `${body}\n`, { mode: 0o600 });
  };
}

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
  readonly cli: ProductLaunch;
  readonly mcp: ProductLaunch;
  readonly installedRelease?: InstalledRelease;
  readonly secrets: string[];
  readonly scriptCommand: string;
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
    ...localRuntimeBindings({
      scratchRoot: options.scratchRoot,
      startupNonce: options.startupNonce,
    }),
  };
  const cliArgs = (args: readonly string[]) => [...options.cli.args, ...args];
  const runResult = (args: readonly string[], input?: string) =>
    runProductCommand({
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
    restartDaemon: options.restartDaemon,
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
      });
    },
    runCli: async (args, input) => {
      const result = await runResult(args, input);
      if (result.status !== 0) {
        const detail = result.stderr.trim().slice(0, 400);
        throw new Error(
          `CLI ${args.join(' ')} exited ${result.status ?? 'null'}${detail ? `: ${detail}` : ''}`,
        );
      }
      return result.stdout;
    },
    runCliResult: runResult,
    runCliInInstallation: async ({ installation, args, input, inputDescriptor }) => {
      if (!evidenceNamePattern.test(installation)) {
        throw new Error(`invalid installation name ${installation}`);
      }
      const installationRoot = join(options.scratchRoot, installation);
      for (const name of ['config', 'state', 'cli-state']) {
        mkdirSync(join(installationRoot, name), { recursive: true, mode: 0o700 });
      }
      return runProductCommand({
        command: options.cli.command,
        args: cliArgs(args),
        cwd: options.root,
        env: {
          ...inheritedProcessEnvironment(),
          ...localRuntimeBindings({ scratchRoot: installationRoot, startupNonce: randomUUID() }),
        },
        input,
        ...(inputDescriptor === undefined
          ? {}
          : { descriptor: { kind: 'input' as const, content: inputDescriptor } }),
        signal: options.signal,
      });
    },
    startCli: (args, { input, inputDescriptor }) => {
      let stdout = '';
      const result = runProductCommand({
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
      runProductCommand({
        command: options.cli.command,
        args: cliArgs(args),
        cwd: options.root,
        env: cliEnv,
        input,
        descriptor: { kind: 'output' },
        signal: options.signal,
      }),
    runProductWithInput: ({ command, args, environment = {}, input, inputDescriptor }) =>
      runProductCommand({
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
    runProduct: (command, args, environment = {}, timeoutMs) =>
      runProductCommand({
        command,
        args,
        cwd: options.root,
        env: { ...inheritedProcessEnvironment(), ...environment },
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
