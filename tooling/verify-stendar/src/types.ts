import type {
  VenueExternalRecord,
  VerificationVenueConfigurationSchema,
} from '@stendar/verification-venue';
import type {
  CoinbaseFixtureConfigurationInput,
  CoinbaseFixtureOrdersRecord,
  CoinbaseFixtureRecord,
} from '@stendar/verification-venue/coinbase';
import type {
  TelegramFixtureConfigurationInput,
  TelegramFixtureMessageKey,
  TelegramFixtureRecord,
} from '@stendar/verification-venue/telegram';
import { z } from 'zod';
import type { ProductCommandResult } from './product-command.js';
import type { TerminalResult, TerminalStep } from './terminal-driver.js';

export const scenarioNamePattern = /^[a-z0-9-]{1,64}$/;

export interface InvariantResult {
  readonly id: string;
  readonly status: 'passed' | 'failed';
  readonly detail?: string;
}

interface ScenarioApplicability {
  readonly local: boolean;
  readonly ci: readonly string[];
  readonly build: 'any' | 'workspace' | 'installed';
  readonly platforms: readonly NodeJS.Platform[];
  readonly terminal: 'none' | 'pseudo-terminal';
}

export type ScenarioDaemon =
  | { readonly kind: 'production-entry' }
  | { readonly kind: 'production-entry-own-installation' }
  | {
      readonly kind: 'production-entry-fake-coinbase';
      readonly coinbaseConfiguration: CoinbaseFixtureConfigurationInput;
    }
  | {
      readonly kind: 'verification-entry';
      readonly venueConfiguration: z.input<typeof VerificationVenueConfigurationSchema>;
      readonly telegramConfiguration?: TelegramFixtureConfigurationInput;
      readonly coinbaseConfiguration?: CoinbaseFixtureConfigurationInput;
    };

interface ScenarioTelegram {
  sendStart(input: {
    readonly user: string;
    readonly payload?: string;
  }): Promise<{ readonly updateId: number }>;
  tapButton(input: {
    readonly user: string;
    readonly message: TelegramFixtureMessageKey;
    readonly button: string;
    readonly deliveredOn?: TelegramFixtureMessageKey;
  }): Promise<{ readonly updateId: number; readonly callbackQueryId: string }>;
  setWebhook(input: { readonly url: string }): Promise<void>;
  deleteWebhook(): Promise<void>;
  readRecord(): Promise<TelegramFixtureRecord>;
}

interface RunningProductCommand {
  stdout(): string;
  readonly result: Promise<ProductCommandResult>;
}

export interface ProductLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

export interface InstalledRelease {
  readonly bin: string;
  readonly root: string;
  readonly program: string;
}

interface DaemonRestart {
  readonly launchToReadyMilliseconds: number;
}

interface StoppedInstallation {
  readonly stateDirectory: string;
}

interface DaemonRestartOptions {
  readonly seedState?: (installation: StoppedInstallation) => void | Promise<void>;
}

export interface InstalledStop {
  readonly result: ProductCommandResult | undefined;
  readonly confirmed: boolean;
}

export interface ScenarioContext {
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
  restartDaemon(options?: DaemonRestartOptions): Promise<DaemonRestart>;
  enrollThroughDescriptor?(): Promise<string>;
  runCli(args: readonly string[], input?: string): Promise<string>;
  runCliWithOutputDescriptor(
    args: readonly string[],
    input?: string,
  ): Promise<ProductCommandResult>;
  runCliResult(
    args: readonly string[],
    input?: string,
  ): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>;
  trackInstalledHome(
    home: string,
    cleanupInvariant: string,
  ): {
    observe<T extends { readonly status: number | null }>(
      operation: 'setup' | 'restart' | 'stop',
      action: () => Promise<T>,
    ): Promise<T>;
    close(): Promise<InstalledStop>;
  };
  runCliInInstallation(input: {
    readonly installation: string;
    readonly onRejectedOutput?: (output: ProductCommandResult) => void;
    readonly args: readonly string[];
    readonly input?: string;
    readonly inputDescriptor?: string;
  }): Promise<ProductCommandResult>;
  startCli(
    args: readonly string[],
    options: { readonly input?: string; readonly inputDescriptor?: string },
  ): RunningProductCommand;
  runProduct(
    command: string,
    args: readonly string[],
    environment?: Readonly<Record<string, string>>,
    timeoutMs?: number,
    environmentMode?: 'replace',
  ): Promise<Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr' | 'timedOut'>>;
  runProductWithInput(input: {
    readonly command: string;
    readonly args: readonly string[];
    readonly environment?: Readonly<Record<string, string>>;
    readonly input?: string;
    readonly inputDescriptor?: string;
  }): Promise<ProductCommandResult>;
  runTerminal(input: {
    readonly command: string;
    readonly args: readonly string[];
    readonly steps: readonly TerminalStep[];
    readonly pagePrompt?: string;
    readonly environment?: Readonly<Record<string, string>>;
    readonly promptTimeoutMs?: number;
    readonly exitTimeoutMs?: number;
    readonly onOutput?: (terminal: string) => void;
  }): Promise<TerminalResult>;
  readonly writeEvidence: (name: string, body: string) => void;
  rememberSecret(value: string): void;
  readVenueRecord?(): Promise<VenueExternalRecord>;
  readCoinbaseRecord?(): Promise<CoinbaseFixtureRecord>;
  readCoinbaseOrders?(): Promise<CoinbaseFixtureOrdersRecord>;
  readonly telegram?: ScenarioTelegram;
}

interface ScenarioPhases {
  readonly beforeMutation?: (context: ScenarioContext) => Promise<readonly InvariantResult[]>;
  readonly mutation?: (context: ScenarioContext) => Promise<readonly InvariantResult[]>;
  readonly afterMutation?: (context: ScenarioContext) => Promise<readonly InvariantResult[]>;
  readonly afterStop?: (context: ScenarioContext) => Promise<readonly InvariantResult[]>;
}

export interface ScenarioModule {
  readonly name: string;
  readonly invariantIds: readonly string[];
  readonly prerequisites: readonly string[];
  readonly applicability: ScenarioApplicability;
  readonly artifacts: readonly string[];
  readonly ownedProcess: 'runner-daemon';
  readonly daemon: ScenarioDaemon;
  readonly phases: ScenarioPhases;
}

const invariantResultSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['passed', 'failed']),
  detail: z.string().optional(),
});

export const cleanupDetailLimit = 512;

export const summarySchema = z.object({
  schemaVersion: z.literal(1),
  result: z.enum(['passed', 'failed']),
  scenarios: z.array(
    z.object({
      name: z.string().min(1),
      invariants: z.array(invariantResultSchema),
    }),
  ),
  skipped: z.array(
    z.object({
      name: z.string(),
      reason: z.string(),
    }),
  ),
  refusedSignals: z.array(z.number().int().nonnegative()),
  leftRunning: z.array(z.number().int().positive()).optional(),
  cleanupDetail: z.string().max(cleanupDetailLimit).optional(),
  cleanup: z.enum([
    'released',
    'refused-signal',
    'left-running',
    'unresolved-launch',
    'not-acquired',
  ]),
  runtime: z.object({
    daemonPid: z.number().int().positive().nullable(),
    startupNonce: z.string().nullable(),
    baseUrl: z.string().nullable(),
  }),
  verificationRuntimes: z
    .array(
      z.object({
        scenario: z.string().min(1),
        daemonPid: z.number().int().positive(),
        startupNonce: z.string(),
      }),
    )
    .optional(),
  detail: z.string().optional(),
  gateFailures: z
    .array(
      z.object({
        name: z.string().min(1),
        reason: z.enum(['not-registered', 'skipped']),
      }),
    )
    .optional(),
});

export type VerifierSummary = z.infer<typeof summarySchema>;

export interface RequiredEndState {
  readonly name: string;
  readonly builds: readonly NonNullable<RunVerifierInput['build']>[];
  readonly platforms: readonly NodeJS.Platform[];
}

export interface RunVerifierInput {
  readonly root: string;
  readonly scenarioNames?: readonly string[] | undefined;
  readonly scenarios?: readonly ScenarioModule[];
  readonly requiredEndStates?: readonly RequiredEndState[] | undefined;
  readonly evidenceRoot?: string | undefined;
  readonly scratchRoot?: string | undefined;
  readonly releaseScratch?: boolean;
  readonly context?: 'local' | 'ci';
  readonly os?: string;
  readonly daemonEntry?: string;
  readonly verificationDaemonEntry?: string;
  readonly build?: 'workspace' | 'installed';
  readonly cliEntry?: string;
  readonly installedBin?: string | undefined;
  readonly daemonEnvironment?: Readonly<Record<string, string>>;
  readonly startupTimeoutMs?: number;
  readonly startupIntervalMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly suppressMarker?: boolean;
  readonly signal?: AbortSignal;
  readonly readProcessStartTime?: (pid: number) => string | undefined;
  readonly scriptCommand?: string;
}

export interface RunVerifierResult {
  readonly exitCode: number;
  readonly evidenceRoot: string;
  readonly summary: VerifierSummary;
  readonly refusedSignals: readonly number[];
}

export const builtDaemonEntry = 'apps/local-runtime/dist/composition/executable-entry.js';
export const builtCliEntry = 'interfaces/cli/dist/bin/stendar.js';
export const builtMcpEntry = 'ai/mcp/dist/bin/stdio.js';
export const builtVerificationDaemonEntry = 'tooling/verification-venue/dist/entrypoint.js';
export const builtFakeCoinbaseFront = 'tooling/verify-stendar/dist/fake-coinbase/front-program.js';
export const builtNamespaceDaemonLauncher =
  'tooling/verify-stendar/dist/fake-coinbase/namespace-daemon-program.js';

export type ScenarioSkip =
  | { readonly kind: 'unmet-platform'; readonly reason: string }
  | { readonly kind: 'not-applicable'; readonly reason: 'not-applicable' };

export function scenarioSkip(
  scenario: ScenarioModule,
  runContext: 'local' | 'ci',
  os: string,
  build: 'workspace' | 'installed',
): ScenarioSkip | undefined {
  const { platforms } = scenario.applicability;
  if (!platforms.some((platform) => platform === os)) {
    return {
      kind: 'unmet-platform',
      reason: `unmet platform: requires ${platforms.join(', ')}, this run is ${os}`,
    };
  }
  const notApplicable = { kind: 'not-applicable', reason: 'not-applicable' } as const;
  if (scenario.applicability.build !== 'any' && scenario.applicability.build !== build) {
    return notApplicable;
  }
  if (runContext === 'ci') {
    return os === 'linux' && scenario.applicability.ci.includes('ubuntu')
      ? undefined
      : notApplicable;
  }
  return scenario.applicability.local ? undefined : notApplicable;
}

export function scenarioApplies(
  scenario: ScenarioModule,
  runContext: 'local' | 'ci',
  os: string,
  build: 'workspace' | 'installed',
): boolean {
  return scenarioSkip(scenario, runContext, os, build) === undefined;
}
