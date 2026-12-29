import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener, once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createServer, type Socket } from 'node:net';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  readDaemonRunRecord,
  type LaunchedDaemonRunRecord,
  type ReadDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import { readVenueExternalRecord } from '@stendar/verification-venue';
import {
  COINBASE_FIXTURE_CONFIGURATION_VARIABLE,
  readCoinbaseFixtureOrders,
  readCoinbaseFixtureRecord,
} from '@stendar/verification-venue/coinbase';
import {
  TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE,
  TelegramFixtureConfigurationSchema,
  openTelegramFixtureControl,
  readTelegramFixtureRecord,
  type TelegramFixtureControl,
} from '@stendar/verification-venue/telegram';
import { Cause, Effect, Exit } from 'effect';
import { isArrayNonEmpty } from 'effect/Array';
import {
  processMayRun,
  processRunning,
  recordProcess,
  signalProcess,
} from '@stendar/control/resources/process-signal';
import {
  openEvidenceLog,
  publishReport,
  withEvidenceRecovery,
  writeEvidenceFile,
} from './evidence-file.js';
import { defectOnRejection } from '@stendar/control/resources';

import { delay } from './bounded-io.js';
import { readComposedLiveness } from './composed-client.js';
import { readDaemonHealth } from './daemon-http.js';
import {
  admitThroughDescriptor,
  enrollThroughDescriptor,
  type DescriptorAdmission,
} from './descriptor-enrollment.js';
import {
  phaseChildren,
  type PhaseChild,
  type ProductCommandResult,
  type runProductCommand,
} from './product-command.js';
import { LaunchReport } from './launch-report.js';
import { failedCommandStatus, failureDetail, reportedFailure } from './failure-detail.js';
import {
  ownershipMatches,
  processCommandLine,
  waitForProcessGone,
  type OwnedDaemonProof,
} from './process-ownership.js';
import {
  commandOnPath,
  elevationAvailable,
  elevationOptIn,
  hostRedirectCapability,
  namespaceCommands,
  type HostRedirectCapability,
} from './fake-coinbase/privilege.js';
import { NamespaceDaemonPlanSchema } from './fake-coinbase/configuration.js';
import { exchangeReport } from './fake-coinbase/helper.js';
import { namespaceDaemonLaunch, parseNamespacePid } from './fake-coinbase/namespace-daemon.js';
import { opensslCommand } from './fake-coinbase/tls.js';
import { openFakeCoinbaseWorld, type FakeCoinbaseWorld } from './fake-coinbase/world.js';
import { releaseDaemonLaunch } from './installed-daemon.js';
import { productionScenarios } from './scenarios/registry.js';
import { defaultScriptCommand, utilLinuxScriptAvailable } from './terminal-driver.js';
import { inheritedProcessEnvironment } from './process-environment.js';
import {
  cliCompileCache,
  createEvidenceWriter,
  createRunSecrets,
  createScenarioTools,
  definedEnvironment,
  localRuntimeBindings,
  prepareScratchLayout,
  verifierAdmissionDescriptor,
  verifierSetupArguments,
  verifierUnlockDescriptor,
  verifierUnlockPassphrase,
} from './scenario-support.js';
import {
  forbiddenEvidenceMaterial,
  fileContainsSecret,
  inspectAndRedactEvidence,
  redactText,
  rememberExactSecrets,
} from './evidence-redaction.js';
import {
  cleanupDetailLimit,
  scenarioSkip,
  scenarioNamePattern,
  summarySchema,
  type InstalledRelease,
  type InvariantResult,
  type ProductLaunch,
  type RequiredEndState,
  type RunVerifierInput,
  type RunVerifierResult,
  type ScenarioContext,
  type ScenarioModule,
  type VerifierSummary,
  builtCliEntry,
  builtDaemonEntry,
  builtFakeCoinbaseFront,
  builtMcpEntry,
  builtNamespaceDaemonLauncher,
  builtVerificationDaemonEntry,
} from './types.js';

interface DaemonHandle extends OwnedDaemonProof {
  readonly scratchRoot: string;
  readonly protocol: 'composed-ipc' | 'test-http';
}

type ProductEntrypoints =
  | {
      readonly kind: 'resolved';
      readonly cli: ProductLaunch;
      readonly mcp: ProductLaunch;
      readonly daemon: ProductLaunch;
      readonly installedRelease?: InstalledRelease;
    }
  | { readonly kind: 'refused'; readonly detail: string };

type ResolvedEntrypoints = Extract<ProductEntrypoints, { readonly kind: 'resolved' }>;

const present = (value: string | undefined): value is string => value !== undefined && value !== '';

const scriptExtensions = ['.js', '.mjs', '.cjs', '.ts'] as const;

function entryLaunch(entry: string): ProductLaunch {
  return scriptExtensions.some((extension) => entry.endsWith(extension))
    ? { command: process.execPath, args: [entry] }
    : { command: entry, args: [] };
}

function launchedEntry(launch: ProductLaunch): string {
  const [first] = launch.args;
  return first !== undefined && isAbsolute(first) ? first : launch.command;
}

function resolvedPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function commandLineEntry(pid: number, expected: string): string | undefined {
  const target = resolvedPath(expected);
  if (target === undefined) return undefined;
  return processCommandLine(pid)?.find(
    (argument) => isAbsolute(argument) && resolvedPath(argument) === target,
  );
}

function installedEntrypoints(input: RunVerifierInput): ProductEntrypoints {
  const refused = (reason: string): ProductEntrypoints => ({
    kind: 'refused',
    detail: `an installed build needs STENDAR_VERIFY_INSTALLED_BIN to name the bin directory of an installed release: ${reason}`,
  });
  const bin = input.installedBin;
  if (bin === undefined || !isAbsolute(bin)) return refused('it is not an absolute path');
  const cli = join(bin, 'stendar');
  const mcp = join(bin, 'stendar-mcp-stdio');
  let release: InstalledRelease;
  try {
    const program = realpathSync(cli);
    release = { bin, root: dirname(dirname(program)), program };
    realpathSync(mcp);
  } catch {
    return refused('the installed launchers could not be resolved');
  }
  let daemon: ProductLaunch;
  try {
    daemon =
      input.daemonEntry === undefined
        ? releaseDaemonLaunch(release)
        : entryLaunch(resolve(input.root, input.daemonEntry));
  } catch {
    return refused('the local runtime could not be resolved beside the installed CLI');
  }
  return {
    kind: 'resolved',
    cli: { command: cli, args: [] },
    mcp: { command: mcp, args: [] },
    daemon,
    installedRelease: release,
  };
}

function verificationEntryLaunch(input: RunVerifierInput): ProductLaunch {
  return entryLaunch(
    resolve(input.root, input.verificationDaemonEntry ?? builtVerificationDaemonEntry),
  );
}

function productEntrypoints(input: RunVerifierInput): ProductEntrypoints {
  if ((input.build ?? 'workspace') === 'installed') return installedEntrypoints(input);
  return {
    kind: 'resolved',
    cli: {
      command: process.execPath,
      args: [resolve(input.root, input.cliEntry ?? builtCliEntry)],
    },
    mcp: { command: process.execPath, args: [resolve(input.root, builtMcpEntry)] },
    daemon: entryLaunch(resolve(input.root, input.daemonEntry ?? builtDaemonEntry)),
  };
}

class ReleaseState {
  unresolved = false;
  readonly cleanupDetails: Set<string>;
  readonly refusedSignals: number[] = [];
  readonly leftRunning: number[] = [];
  readonly parent: ReleaseState | undefined;
  readonly deadline: AbortController;
  readonly releaseAttempts = new WeakSet<DaemonHandle>();

  constructor(parent?: ReleaseState) {
    this.parent = parent;
    this.cleanupDetails = parent?.cleanupDetails ?? new Set<string>();
    this.deadline = parent?.deadline ?? new AbortController();
  }

  beginCleanup() {
    void delay(
      verifierCleanupLimitMilliseconds - evidenceReserveMilliseconds,
      this.deadline.signal,
    ).then(() => this.deadline.abort());
  }

  record(kind: 'refusedSignals' | 'leftRunning', pid: number) {
    if (this[kind].includes(pid)) return;
    this[kind].push(pid);
    this.parent?.record(kind, pid);
  }

  confirmStopped(pid: number) {
    const index = this.leftRunning.indexOf(pid);
    if (index < 0) return;
    this.leftRunning.splice(index, 1);
    this.parent?.confirmStopped(pid);
  }

  blockLaunches() {
    this.unresolved = true;
    this.parent?.blockLaunches();
  }
}

function recordUnfinishedCommand(state: ReleaseState, report: LaunchReport) {
  const command = report.unfinishedCommand;
  if (!command) return;
  state.blockLaunches();
  if (command.pid !== undefined) state.record('leftRunning', command.pid);
  state.cleanupDetails.add(report.failure().message);
}

function incompleteCleanup(state: ReleaseState): string | undefined {
  if (state.unresolved) return 'incomplete daemon cleanup after an unresolved launch';
  const pids = [...state.refusedSignals, ...state.leftRunning];
  return pids.length ? 'incomplete daemon cleanup for PID ' + pids.join(', ') : undefined;
}

function readCliRecord(
  directory: string,
  report: LaunchReport,
  issue: 'previousRecord' | 'unreadableRecord',
  pids?: Set<number>,
): ReadDaemonRunRecord {
  let record: ReadDaemonRunRecord;
  try {
    record = readDaemonRunRecord(directory);
  } catch (cause) {
    report.note(issue, cause);
    return { kind: 'unreadable' };
  }
  if (record.kind === 'unreadable') report.note(issue);
  if (record.kind === 'present' && 'pid' in record.record) pids?.add(record.record.pid);
  return record;
}

function readNamespacePid(file: string) {
  try {
    const pid = parseNamespacePid(readFileSync(file, 'utf8'));
    return pid !== undefined ? { kind: 'recorded' as const, pid } : { kind: 'invalid' as const };
  } catch (cause) {
    return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'
      ? { kind: 'absent' as const, cause }
      : { kind: 'unreadable' as const, cause };
  }
}

function confirmedExit(pid: number, report?: LaunchReport): boolean {
  try {
    return !processMayRun(pid);
  } catch (cause) {
    report?.note('observation', cause);
    return false;
  }
}

function matchesStartTime(
  observed: string | undefined,
  expected: string | undefined,
  report: LaunchReport,
): observed is string {
  if (!present(observed)) report.note('startTime');
  else if (expected !== undefined && observed !== expected) report.note('changedStart');
  else return true;
  return false;
}

function newCliProcess(
  previous: ReadDaemonRunRecord,
  current: ReadDaemonRunRecord,
): LaunchedDaemonRunRecord | undefined {
  if (current.kind !== 'present' || !('pid' in current.record)) return undefined;
  if (
    previous.kind === 'present' &&
    'pid' in previous.record &&
    previous.record.pid === current.record.pid &&
    previous.record.startTimeTicks === current.record.startTimeTicks
  )
    return undefined;
  return current.record;
}

const unavailableAfterRestart = 'the daemon is unavailable after a failed restart';

interface DaemonSlot {
  ready: boolean;
  current: DaemonHandle;
  report: LaunchReport;
}

function observeDaemon(slot: DaemonSlot) {
  try {
    return processRunning(slot.current.pid);
  } catch (cause) {
    slot.report.note('observation', cause);
    throw slot.report.failure();
  }
}

function ordered(
  scenarios: readonly ScenarioModule[],
  registry: readonly ScenarioModule[],
): ScenarioModule[] {
  const position = new Map(registry.map((scenario, index) => [scenario.name, index]));
  return [...scenarios].sort(
    (left, right) =>
      (position.get(left.name) ?? registry.length) - (position.get(right.name) ?? registry.length),
  );
}

function executionScenarios(
  selected: readonly ScenarioModule[],
  registry: readonly ScenarioModule[],
): ScenarioModule[] {
  const names = new Set(selected.map((scenario) => scenario.name));
  let changed = true;
  while (changed) {
    changed = false;
    for (const scenario of registry) {
      if (!names.has(scenario.name)) continue;
      for (const prerequisite of scenario.prerequisites) {
        if (!names.has(prerequisite)) {
          names.add(prerequisite);
          changed = true;
        }
      }
    }
  }
  return ordered(
    registry.filter((scenario) => names.has(scenario.name)),
    registry,
  );
}

function reservePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(reportedFailure('loopback port was unavailable'));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

function planEvidence(scenarios: readonly ScenarioModule[]) {
  const production = scenarios.filter((scenario) => scenario.daemon.kind === 'production-entry');
  const shared = production.length === 1 ? production[0]?.name : undefined;
  const runner = new Map<string, string | undefined>([
    ['summary.json', undefined],
    ['manifest.json', undefined],
  ]);
  const artifacts = new Map<string, string>();
  for (const { name, daemon, artifacts: files } of scenarios) {
    for (const file of files) artifacts.set(file, name);
    runner.set(name + '.result.json', name);
    const productionEntry = daemon.kind === 'production-entry';
    const prefix = productionEntry ? 'daemon' : name + '.daemon';
    const owner = productionEntry ? shared : name;
    const logNames = ['stdout', 'stderr', 'cleanup', 'launcher'].map(
      (suffix) => prefix + '.' + suffix + '.log',
    );
    if (daemon.kind === 'production-entry-fake-coinbase') logNames.push(name + '.coinbase.log');
    for (const log of logNames) runner.set(log, owner);
  }
  const declared = new Set(artifacts.keys());
  const claimed = new Set<string>();
  const claim = (name: string, owner: string) => {
    const previous = artifacts.get(name);
    if (runner.has(name) || (previous !== undefined && previous !== owner))
      throw reportedFailure('The evidence destination is already reserved');
    artifacts.set(name, owner);
    claimed.add(name);
  };
  return { runner, artifacts, declared, claimed, shared, claim };
}

type EvidenceOwners = ReturnType<typeof planEvidence>;

export function scenarioDeclarationFailures(registry: readonly ScenarioModule[]): string[] {
  const kinds = new Map(registry.map((scenario) => [scenario.name, scenario.daemon.kind]));
  const names = new Set<string>();
  const artifacts = new Set<string>();
  const { runner } = planEvidence(registry);
  const claim = (used: Set<string>, value: string, kind: string) => {
    if (used.has(value)) return [`duplicate ${kind}: ${value}`];
    used.add(value);
    return [];
  };
  return registry.flatMap((scenario) => [
    ...claim(names, scenario.name, 'scenario'),
    ...scenario.artifacts.flatMap((file) =>
      runner.has(file)
        ? ['reserved evidence artifact: ' + file]
        : claim(artifacts, file, 'evidence artifact'),
    ),
    ...(scenario.daemon.kind === 'verification-entry' && scenario.prerequisites.length > 0
      ? [`${scenario.name} launches the verification entry and must declare no prerequisites`]
      : []),
    ...(scenario.daemon.kind === 'production-entry-own-installation' &&
    scenario.prerequisites.length > 0
      ? [`${scenario.name} launches its own installation and must declare no prerequisites`]
      : []),
    ...(scenario.daemon.kind === 'production-entry-fake-coinbase' &&
    scenario.prerequisites.length > 0
      ? [
          `${scenario.name} launches its own daemon against the fake Coinbase exchange and must declare no prerequisites`,
        ]
      : []),
    ...(scenario.daemon.kind === 'verification-entry' &&
    scenario.applicability.build !== 'workspace'
      ? [
          `${scenario.name} launches the verification entry, which composes workspace modules, and must declare the workspace build`,
        ]
      : []),
    ...scenario.prerequisites
      .filter((prerequisite) => {
        const kind = kinds.get(prerequisite);
        return kind !== undefined && kind !== scenario.daemon.kind;
      })
      .map(
        (prerequisite) =>
          `${scenario.name} names prerequisite ${prerequisite} that launches another daemon kind`,
      ),
  ]);
}

const privateMount = {
  capability: hostRedirectCapability,
  open: openFakeCoinbaseWorld,
  launch: namespaceDaemonLaunch,
};

export function selectScenarios(
  input: RunVerifierInput,
  capability = hostRedirectCapability,
): {
  readonly registry: readonly ScenarioModule[];
  readonly selected: readonly ScenarioModule[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
  readonly unmetPlatform: boolean;
  readonly missingPseudoTerminal: ReadonlySet<string>;
  readonly hostRedirect: HostRedirectCapability;
  readonly unknown: readonly string[];
  readonly context: 'local' | 'ci';
  readonly os: string;
  readonly build: NonNullable<RunVerifierInput['build']>;
} {
  const registry = input.scenarios ?? productionScenarios;
  const os = input.os ?? process.platform;
  const context = input.context ?? (present(process.env.GITHUB_ACTIONS) ? 'ci' : 'local');
  const requested = input.scenarioNames;
  const build = input.build ?? 'workspace';
  const candidates = ordered(
    requested ? registry.filter((scenario) => requested.includes(scenario.name)) : registry,
    registry,
  );
  const verdicts = candidates.map((scenario) => ({
    scenario,
    skip: scenarioSkip(scenario, context, os, build),
  }));
  const selected = verdicts.flatMap(({ scenario, skip }) => (skip ? [] : [scenario]));
  const needsPseudoTerminal = selected.filter(
    (scenario) => scenario.applicability.terminal === 'pseudo-terminal',
  );
  const missingPseudoTerminal = new Set(
    needsPseudoTerminal.length > 0 &&
      !utilLinuxScriptAvailable(input.scriptCommand ?? defaultScriptCommand)
      ? needsPseudoTerminal.map((scenario) => scenario.name)
      : [],
  );
  const hostRedirect = selected.some(
    (scenario) => scenario.daemon.kind === 'production-entry-fake-coinbase',
  )
    ? capability({
        uid: process.getuid?.(),
        commands: [...namespaceCommands, opensslCommand],
        locate: (command) => commandOnPath(command),
        canElevate: elevationAvailable,
        context,
        optIn: elevationOptIn(),
      })
    : { kind: 'available' as const, elevate: [] };
  return {
    registry,
    selected,
    skipped: verdicts.flatMap(({ scenario, skip }) =>
      skip ? [{ name: scenario.name, reason: skip.reason }] : [],
    ),
    unmetPlatform: verdicts.some(({ skip }) => skip?.kind === 'unmet-platform'),
    missingPseudoTerminal,
    hostRedirect,
    unknown: requested
      ? requested.filter(
          (name) =>
            !scenarioNamePattern.test(name) || !registry.some((scenario) => scenario.name === name),
        )
      : [],
    context,
    os,
    build,
  };
}

function requiredEndStateFailures(
  requiredEndStates: readonly RequiredEndState[],
  selection: ReturnType<typeof selectScenarios>,
): NonNullable<VerifierSummary['gateFailures']> {
  return requiredEndStates.flatMap((entry): NonNullable<VerifierSummary['gateFailures']> => {
    if (!selection.registry.some((scenario) => scenario.name === entry.name)) {
      return [{ name: entry.name, reason: 'not-registered' }];
    }
    if (
      entry.builds.includes(selection.build) &&
      entry.platforms.some((platform) => platform === selection.os) &&
      !selection.selected.some((scenario) => scenario.name === entry.name)
    ) {
      return [{ name: entry.name, reason: 'skipped' }];
    }
    return [];
  });
}

function evidenceParent(): string {
  if (present(process.env.STENDAR_VERIFY_EVIDENCE_DIR))
    return process.env.STENDAR_VERIFY_EVIDENCE_DIR;
  const state = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
  return join(state, 'stendar-verifier');
}

function ensureEvidenceParent(): string {
  const parent = evidenceParent();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return parent;
}

function removeOwnedScratch(scratchRoot: string): void {
  if (!existsSync(scratchRoot)) return;
  const info = lstatSync(scratchRoot);
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  if (!basename(scratchRoot).startsWith('verify-stendar.')) return;
  const real = realpathSync(scratchRoot);
  if (real !== resolve(scratchRoot)) return;
  if (dirname(real) !== realpathSync(dirname(scratchRoot))) return;
  rmSync(scratchRoot, { recursive: true, force: true });
}

const daemonShutdownMilliseconds = 10_000;
const evidenceReserveMilliseconds = 3_000;

export const verifierCleanupLimitMilliseconds = 2 * daemonShutdownMilliseconds;

async function releaseDaemon(
  daemon: DaemonHandle,
  state: ReleaseState,
  shutdownTimeoutMs: number,
  signal: AbortSignal,
  readStartTime: (pid: number) => string | undefined,
  restart = false,
): Promise<void> {
  if (state.releaseAttempts.has(daemon)) return;
  state.releaseAttempts.add(daemon);
  try {
    if (processMayRun(daemon.pid)) {
      const deadline = Date.now() + 1_000;
      const probe = AbortSignal.any([signal, state.deadline.signal]);
      let liveness = await readOwnedLiveness(daemon, probe);
      while (!liveness && Date.now() < deadline && processRunning(daemon.pid) && !probe.aborted) {
        await delay(20, probe);
        liveness = await readOwnedLiveness(daemon, probe);
      }
      const proved = ownershipMatches(daemon, liveness?.startupNonce, readStartTime);
      if (!proved) {
        state.record('refusedSignals', daemon.pid);
        return;
      }
      if (!state.deadline.signal.aborted && signalProcess(daemon, 'SIGTERM') === 'sent')
        await waitForProcessGone(daemon, shutdownTimeoutMs, state.deadline.signal);
      if (processMayRun(daemon.pid)) state.record('leftRunning', daemon.pid);
    }
    if (
      restart &&
      incompleteCleanup(state) === undefined &&
      (processMayRun(daemon.pid) ||
        !(await waitForProcessGone(daemon, releasedDaemonReapMs, state.deadline.signal)))
    )
      state.record('leftRunning', daemon.pid);
  } catch (cause) {
    state.record('leftRunning', daemon.pid);
    const failure = reportedFailure('The verifier could not confirm daemon release', { cause });
    state.cleanupDetails.add(failure.message);
    throw failure;
  }
}

function blankSummary(
  selection: ReturnType<typeof selectScenarios>,
  detail: string,
): VerifierSummary {
  return {
    schemaVersion: 1,
    result: 'failed',
    scenarios: selection.selected.map((scenario) => ({
      name: scenario.name,
      invariants: scenario.invariantIds.map((id) => ({ id, status: 'failed' as const, detail })),
    })),
    skipped: [...selection.skipped],
    refusedSignals: [],
    cleanup: 'not-acquired',
    runtime: { daemonPid: null, startupNonce: null, baseUrl: null },
  };
}

function evidenceJson(
  value: unknown,
  secrets: readonly string[],
  onForbidden?: () => void,
): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => {
      if (typeof item !== 'string') return item;
      const safe = redactText(item, secrets);
      if (safe !== item) onForbidden?.();
      if (forbiddenEvidenceMaterial(safe) === undefined) return safe;
      onForbidden?.();
      return '[redacted]';
    },
    2,
  );
}

function manifestFor(summary: VerifierSummary, runId: string, inspected: boolean) {
  return {
    schemaVersion: 1,
    runId,
    recordedAt: new Date().toISOString(),
    result: summary.result,
    detail: summary.detail,
    runtime: summary.runtime,
    verificationRuntimes: summary.verificationRuntimes,
    cleanup: summary.cleanup,
    cleanupDetail: summary.cleanupDetail,
    refusedSignals: summary.refusedSignals,
    leftRunning: summary.leftRunning,
    coveredFeatures: summary.scenarios.map((scenario) => scenario.name),
    invariants: summary.scenarios.flatMap((scenario) => scenario.invariants),
    secrets: {
      includedInEvidence:
        inspected && (summary.cleanup === 'released' || summary.cleanup === 'not-acquired')
          ? false
          : null,
    },
  };
}

function finishSummary(
  evidenceRoot: string,
  scratchRoot: string,
  scenarios: readonly ScenarioModule[],
  owners: EvidenceOwners,
  summary: VerifierSummary,
  scenarioResults: ReadonlyMap<string, readonly InvariantResult[]>,
  secrets: readonly string[],
): VerifierSummary {
  const leak = 'generated secret remained in evidence';
  const unreadable = 'The verifier could not inspect or redact all evidence';
  const publication = 'The verifier could not publish all reports';
  const reasons = new Set<string>();
  const rows = new Map(summary.scenarios.map((row) => [row.name, row]));
  const record = (
    owner: string | undefined,
    reason: string,
    detail = reason,
    unclaimed = false,
  ) => {
    reasons.add(reason);
    if (owner === undefined) return;
    const scenario = scenarios.find((row) => row.name === owner);
    const recorded = scenarioResults.get(owner);
    if (!scenario || !recorded) return;
    const invariants = rows.get(owner)?.invariants ?? completeInvariants(scenario, recorded);
    const keepCompleted = unclaimed && invariants.some((row) => row.status === 'failed');
    rows.set(owner, {
      name: owner,
      invariants: invariants.map((row) =>
        keepCompleted && row.status === 'passed'
          ? row
          : {
              ...row,
              status: 'failed',
              detail:
                row.detail?.split('. ').includes(detail) === true
                  ? row.detail
                  : [row.detail, detail].filter(present).join('. '),
            },
      ),
    });
  };
  const runId = basename(evidenceRoot);
  if (redactText(runId, secrets) !== runId) record(undefined, leak);
  evidenceJson(manifestFor(summary, runId, true), secrets, () => record(undefined, leak));
  evidenceJson(summary, secrets, () => record(undefined, leak));
  for (const [name, recorded] of scenarioResults) {
    const invariants = rows.get(name)?.invariants ?? recorded;
    evidenceJson({ name, invariants }, secrets, () => record(name, leak));
  }
  const { runner, artifacts, declared, shared } = owners;
  const required = new Set(artifacts.keys());
  const known = new Set([...required, ...runner.keys()]);
  const ownerOf = (name: string) => artifacts.get(name) ?? runner.get(name);
  const checkLog = (root: string, owner: string | undefined) => {
    const log = join(root, 'state', 'runtime.log');
    try {
      const file = lstatSync(log, { throwIfNoEntry: false });
      if (!file) return;
      if (!file.isFile()) record(owner, unreadable);
      else if (fileContainsSecret(log, secrets)) record(owner, leak);
    } catch {
      record(owner, unreadable);
    }
  };
  checkLog(scratchRoot, shared);
  for (const { name, daemon } of scenarios) {
    if (daemon.kind !== 'production-entry' && scenarioNamePattern.test(name))
      checkLog(join(scratchRoot, name), name);
  }
  inspectAndRedactEvidence(
    evidenceRoot,
    secrets,
    required,
    known,
    (name) => record(ownerOf(name), leak),
    (name, missing) =>
      record(
        name === undefined ? undefined : ownerOf(name),
        unreadable,
        missing === true && name !== undefined && declared.has(name)
          ? 'missing evidence artifact ' + name
          : unreadable,
        missing === true && name !== undefined && !owners.claimed.has(name),
      ),
  );
  const incomplete = 'The verifier could not confirm correction of all reports';
  const encode = (value: unknown) => evidenceJson(value, secrets) + '\n';
  for (const [name, recorded] of scenarioResults) {
    const contents = () => encode({ name, invariants: rows.get(name)?.invariants ?? recorded });
    const file = publishReport(evidenceRoot, name + '.result.json', contents());
    if (file.published) continue;
    record(name, publication);
    if (file.correct(contents()) === 'unconfirmed') {
      record(name, incomplete);
      file.correct(contents());
    }
  }
  const finalize = (): VerifierSummary => {
    const result: VerifierSummary =
      reasons.size === 0
        ? summary
        : {
            ...summary,
            result: 'failed',
            detail: [summary.detail, ...reasons].filter(present).join('. '),
            scenarios: scenarios.flatMap(({ name }) => rows.get(name) ?? []),
          };
    return summarySchema.parse(JSON.parse(evidenceJson(result, secrets)));
  };
  const result = finalize();
  const manifest = (row: VerifierSummary) => manifestFor(row, runId, !reasons.has(unreadable));
  const savedSummary = publishReport(evidenceRoot, 'summary.json', encode(result));
  const savedManifest = publishReport(evidenceRoot, 'manifest.json', encode(manifest(result)));
  if (savedSummary.published && savedManifest.published) return result;
  record(undefined, publication);
  const reconcile = (row: VerifierSummary) => {
    const summaryOk = savedSummary.correct(encode(row));
    const manifestOk = savedManifest.correct(encode(manifest(row)));
    return summaryOk === 'confirmed' && manifestOk === 'confirmed';
  };
  const failed = finalize();
  if (reconcile(failed) || reasons.has(incomplete)) return failed;
  record(undefined, incomplete);
  const unresolved = finalize();
  reconcile(unresolved);
  return unresolved;
}

export function runVerifier(
  input: RunVerifierInput,
  mount = privateMount,
): Promise<RunVerifierResult> {
  return withEvidenceRecovery(() => verify(input, mount));
}

async function verify(
  input: RunVerifierInput,
  mount: typeof privateMount,
): Promise<RunVerifierResult> {
  const selection = selectScenarios(input, mount.capability);
  const declarationFailures = scenarioDeclarationFailures(selection.registry);
  const entrypoints = productEntrypoints(input);
  const evidenceRoot = input.evidenceRoot ?? mkdtempSync(join(ensureEvidenceParent(), 'run-'));
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  chmodSync(evidenceRoot, 0o700);
  const releaseScratch = input.releaseScratch ?? !present(input.scratchRoot);
  const scratchRoot =
    input.scratchRoot ?? mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'verify-stendar.'));
  mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  chmodSync(scratchRoot, 0o700);
  const secrets = createRunSecrets();
  const secretValues = [secrets.daemonToken, secrets.passphrase, verifierUnlockPassphrase];
  const state = new ReleaseState();
  const controller = new AbortController();
  const abort = () => {
    state.beginCleanup();
    controller.abort();
  };
  let stopping: Disposable | undefined;
  if (input.signal?.aborted === true) abort();
  else if (input.signal !== undefined)
    stopping = addAbortListener(input.signal, AsyncLocalStorage.bind(abort));
  const scenarioResults = new Map<string, InvariantResult[]>();
  for (const { name } of selection.selected)
    if (scenarioNamePattern.test(name)) scenarioResults.set(name, []);
  const evidenceOwners = planEvidence(executionScenarios(selection.selected, selection.registry));
  const runtimes = new Map<LaunchGroup, DaemonHandle>();
  const collected = (failed: boolean, detail?: string): VerifierSummary => {
    const selected = new Set(selection.selected.map(({ name }) => name));
    const scenarios = executionScenarios(selection.selected, selection.registry).flatMap(
      (scenario) => {
        const recorded = scenarioResults.get(scenario.name);
        if (!selected.has(scenario.name) && !recorded) return [];
        const invariants = completeInvariants(scenario, recorded ?? [], detail);
        if (
          !selected.has(scenario.name) &&
          invariants.every((invariant) => invariant.status === 'passed')
        )
          return [];
        return [{ name: scenario.name, invariants }];
      },
    );
    let runtime: VerifierSummary['runtime'] = {
      daemonPid: null,
      startupNonce: null,
      baseUrl: null,
    };
    const acquired = new Map<
      string,
      NonNullable<VerifierSummary['verificationRuntimes']>[number]
    >();
    for (const [group, daemon] of runtimes) {
      const identity = { daemonPid: daemon.pid, startupNonce: daemon.startupNonce };
      if (group.kind === 'production-entry') runtime = { ...identity, baseUrl: daemon.baseUrl };
      else {
        const scenario = group.scenarios[0].name;
        acquired.set(scenario, { scenario, ...identity });
      }
    }
    const verificationRuntimes = selection.registry.flatMap(({ name }) => acquired.get(name) ?? []);
    const passed =
      !failed &&
      scenarios.every(({ invariants }) =>
        invariants.every((invariant) => invariant.status === 'passed'),
      );
    return {
      schemaVersion: 1,
      result: passed ? 'passed' : 'failed',
      scenarios,
      skipped: [...selection.skipped],
      refusedSignals: [],
      cleanup:
        runtime.daemonPid !== null || verificationRuntimes.length ? 'released' : 'not-acquired',
      runtime,
      verificationRuntimes,
      ...(detail === undefined ? {} : { detail }),
    };
  };
  let summary: VerifierSummary;
  try {
    if (declarationFailures.length > 0) {
      summary = blankSummary(selection, declarationFailures.join(', '));
    } else if (
      selection.unknown.length > 0 ||
      (input.scenarioNames && selection.selected.length === 0)
    ) {
      summary =
        selection.unknown.length > 0
          ? { ...blankSummary(selection, 'unknown scenario'), detail: 'unknown scenario' }
          : blankSummary(selection, 'scenario is not applicable');
    } else if (selection.selected.length === 0) {
      summary = {
        schemaVersion: 1,
        result: 'passed',
        scenarios: [],
        skipped: [...selection.skipped],
        refusedSignals: [],
        cleanup: 'not-acquired',
        runtime: { daemonPid: null, startupNonce: null, baseUrl: null },
      };
    } else if (entrypoints.kind === 'refused') {
      summary = { ...blankSummary(selection, entrypoints.detail), detail: entrypoints.detail };
    } else {
      const groupFailed = await Effect.runPromise(
        runProgram(
          input,
          entrypoints,
          selection,
          evidenceRoot,
          scratchRoot,
          secrets,
          secretValues,
          state,
          controller.signal,
          scenarioResults,
          evidenceOwners,
          runtimes,
          mount,
        ),
        {
          signal: controller.signal,
        },
      );
      summary = collected(groupFailed);
    }
  } catch (error) {
    summary = collected(true, failureDetail(error, 'verifier failed'));
  } finally {
    stopping?.[Symbol.dispose]();
    state.deadline.abort();
  }
  if (selection.selected.length === 0 && selection.unmetPlatform) {
    summary = {
      ...summary,
      result: 'failed',
      detail: [
        summary.detail,
        `no scenarios ran: no applicable scenario supports platform ${selection.os}`,
      ]
        .filter((part) => part !== undefined)
        .join('; '),
    };
  }
  if (input.requiredEndStates && !input.scenarioNames) {
    const gateFailures = requiredEndStateFailures(input.requiredEndStates, selection);
    summary = {
      ...summary,
      result: gateFailures.length > 0 ? 'failed' : summary.result,
      gateFailures,
    };
  }
  if (incompleteCleanup(state) !== undefined) {
    summary = {
      ...summary,
      result: 'failed',
      refusedSignals: state.refusedSignals,
      leftRunning: state.leftRunning,
      cleanupDetail: [...state.cleanupDetails].join('. ').slice(0, cleanupDetailLimit) || undefined,
      cleanup: state.unresolved
        ? 'unresolved-launch'
        : state.leftRunning.length > 0
          ? 'left-running'
          : 'refused-signal',
    };
  }
  const exactSecrets = rememberExactSecrets(secretValues);
  try {
    summary = finishSummary(
      evidenceRoot,
      scratchRoot,
      executionScenarios(selection.selected, selection.registry),
      evidenceOwners,
      summary,
      scenarioResults,
      exactSecrets,
    );
  } finally {
    if (releaseScratch) removeOwnedScratch(scratchRoot);
  }
  if (
    input.suppressMarker !== true &&
    process.env.STENDAR_VERIFY_SUPPRESS_MARKER !== '1' &&
    redactText(evidenceRoot, exactSecrets) === evidenceRoot &&
    forbiddenEvidenceMaterial(evidenceRoot) === undefined
  ) {
    process.stdout.write(`VERIFY_STENDAR_EVIDENCE=${evidenceRoot}\n`);
  }
  return {
    exitCode: summary.result === 'passed' ? 0 : 1,
    evidenceRoot,
    summary,
    refusedSignals: state.refusedSignals,
  };
}

const scenarioTelegram = (input: {
  readonly scenarioScratch: string;
  readonly stateDirectory: string;
  readonly configuration: unknown;
}):
  | {
      readonly configurationPath: string;
      readonly context: NonNullable<ScenarioContext['telegram']>;
    }
  | undefined => {
  if (input.configuration === undefined) return undefined;
  const configuration = TelegramFixtureConfigurationSchema.parse(input.configuration);
  const configurationPath = join(input.scenarioScratch, 'telegram.json');
  writeFileSync(configurationPath, JSON.stringify(configuration), { mode: 0o600 });
  const withControl = <A, E>(use: (control: TelegramFixtureControl) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          Effect.acquireRelease(
            openTelegramFixtureControl({
              stateDirectory: input.stateDirectory,
              configuration,
              clock: () => new Date(),
            }),
            (control) => control.close(),
          ),
          use,
        ),
      ),
    );
  return {
    configurationPath,
    context: {
      sendStart: (start) =>
        withControl((control) =>
          Effect.map(control.sendStart(start), ({ updateId }) => ({ updateId })),
        ),
      tapButton: (tap) => withControl((control) => control.tapButton(tap)),
      setWebhook: (webhook) => withControl((control) => control.setWebhook(webhook)),
      deleteWebhook: () => withControl((control) => control.deleteWebhook()),
      readRecord: () => Effect.runPromise(readTelegramFixtureRecord(input.stateDirectory)),
    },
  };
};

interface DaemonStart {
  readonly kind: 'create' | 'restart';
  readonly signal: AbortSignal;
}

const releasedDaemonReapMs = 10_000;

const setupArguments = [...verifierSetupArguments, '--unlock-secret-fd', '3'] as const;

const daemonStartArguments = [
  'daemon',
  'start',
  '--unlock-secret-fd',
  '3',
  '--automation',
] as const;

interface NamespaceLaunch {
  readonly world: FakeCoinbaseWorld;
  readonly elevate: readonly string[];
  readonly launcherProgram: string;
  readonly launch: typeof namespaceDaemonLaunch;
  readonly directory: string;
}

interface LaunchGroup {
  readonly kind: ScenarioModule['daemon']['kind'];
  readonly scenarios: readonly [ScenarioModule, ...ScenarioModule[]];
  readonly scratchRoot: string;
  readonly launch: ProductLaunch;
  readonly namespace?: NamespaceLaunch;
  readonly protocol: DaemonHandle['protocol'];
  readonly logName: string;
  readonly startupNonce: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly readVenueRecord?: ScenarioContext['readVenueRecord'];
  readonly readCoinbaseRecord?: ScenarioContext['readCoinbaseRecord'];
  readonly readCoinbaseOrders?: ScenarioContext['readCoinbaseOrders'];
  readonly telegram?: ScenarioContext['telegram'];
}

interface GroupRun {
  readonly input: RunVerifierInput;
  readonly entrypoints: ResolvedEntrypoints;
  readonly evidenceRoot: string;
  readonly secrets: ReturnType<typeof createRunSecrets>;
  readonly secretValues: string[];
  readonly state: ReleaseState;
  readonly signal: AbortSignal;
  readonly workspaceGate: boolean;
  readonly scenarioResults: Map<string, InvariantResult[]>;
  readonly evidenceOwners: EvidenceOwners;
  readonly runtimes: Map<LaunchGroup, DaemonHandle>;
  readonly selectedNames: ReadonlySet<string>;
  readonly readStartTime: (pid: number) => string | undefined;
}

const preparationFailure = 'The verifier could not prepare the installation';

function prepareGroup(group: LaunchGroup): LaunchGroup {
  if (group.namespace) return group;
  const scenarioScratch = group.scratchRoot;
  mkdirSync(scenarioScratch, { recursive: true, mode: 0o700 });
  prepareScratchLayout(scenarioScratch);
  const scenario = group.scenarios[0];
  if (scenario.daemon.kind !== 'verification-entry') return group;
  const configurationPath = join(scenarioScratch, 'venue.json');
  writeFileSync(configurationPath, JSON.stringify(scenario.daemon.venueConfiguration), {
    mode: 0o600,
  });
  const stateDirectory = join(scenarioScratch, 'state');
  const telegram = scenarioTelegram({
    scenarioScratch,
    stateDirectory,
    configuration: scenario.daemon.telegramConfiguration,
  });
  const coinbaseConfigurationPath =
    scenario.daemon.coinbaseConfiguration === undefined
      ? undefined
      : join(scenarioScratch, 'coinbase.json');
  if (coinbaseConfigurationPath !== undefined) {
    writeFileSync(
      coinbaseConfigurationPath,
      JSON.stringify(scenario.daemon.coinbaseConfiguration),
      { mode: 0o600 },
    );
  }
  return {
    ...group,
    environment: {
      STENDAR_VERIFICATION_VENUE_CONFIG: configurationPath,
      ...(telegram === undefined
        ? {}
        : { [TELEGRAM_FIXTURE_CONFIGURATION_VARIABLE]: telegram.configurationPath }),
      ...(coinbaseConfigurationPath === undefined
        ? {}
        : { [COINBASE_FIXTURE_CONFIGURATION_VARIABLE]: coinbaseConfigurationPath }),
    },
    readVenueRecord: () => Effect.runPromise(readVenueExternalRecord({ stateDirectory })),
    ...(coinbaseConfigurationPath === undefined
      ? {}
      : {
          readCoinbaseRecord: () => Effect.runPromise(readCoinbaseFixtureRecord(stateDirectory)),
          readCoinbaseOrders: () => Effect.runPromise(readCoinbaseFixtureOrders(stateDirectory)),
        }),
    ...(telegram === undefined ? {} : { telegram: telegram.context }),
  };
}

function runGroup(run: GroupRun, planned: LaunchGroup) {
  return Effect.gen(function* () {
    const blocked = incompleteCleanup(run.state);
    if (blocked !== undefined)
      return yield* Effect.fail(reportedFailure('installation blocked by ' + blocked));
    const group = yield* Effect.try({
      try: () => prepareGroup(planned),
      catch: (cause) => reportedFailure(preparationFailure, { cause }),
    });
    const state = new ReleaseState(run.state);
    const outcome = yield* runGroupDaemon({ ...run, state }, group);
    yield* Effect.tryPromise({
      try: () =>
        runAfterStop(
          group.scenarios,
          run.selectedNames,
          outcome.context,
          outcome.daemon.pid,
          outcome.commands,
          state,
          run.scenarioResults,
        ),
      catch: (cause) => cause,
    }).pipe(Effect.ensuring(defectOnRejection(outcome.commands.close)));
    return outcome;
  });
}

function phaseCommands(run: GroupRun, group: LaunchGroup) {
  const { state, signal } = run;
  let current: string | undefined;
  let latestLaunch: { report: LaunchReport; published: boolean } | undefined;
  let publicationFailure: Error | undefined;
  let pending: Promise<ProductCommandResult> | undefined;
  let closing = false;
  let owner: ScenarioModule | undefined;
  let offline = false;
  let installedStop: ReturnType<ScenarioContext['trackInstalledHome']>['close'] | undefined;
  let settling: Promise<string | undefined> | undefined;
  const pids = new Set<number>();
  const failures = new Map<string, Error>();
  const commands = new Set<Promise<ProductCommandResult>>();
  let phase = new AbortController();
  let children = new Set<PhaseChild>();
  let running: Promise<readonly InvariantResult[]> | undefined;
  const retainLaunch = (cleanup = false) => {
    if (!latestLaunch || (latestLaunch.published && !cleanup)) return;
    const failure = latestLaunch.report.failure();
    failures.set(failure.message, failure);
  };
  const tools = (context: ScenarioContext, scenario: string): ScenarioContext => {
    const write = createEvidenceWriter(context.evidenceRoot, (name) => {
      run.evidenceOwners.claim(name, scenario);
    });
    return {
      ...context,
      writeEvidence: (name, body) => {
        const launch = latestLaunch?.published === false ? latestLaunch.report : undefined;
        try {
          write(name, body);
          if (latestLaunch) latestLaunch.published = true;
        } catch (cause) {
          if (launch) {
            latestLaunch = undefined;
            const reason = failureDetail(cause, 'The verifier could not write evidence');
            publicationFailure = reportedFailure(reason + '. ' + launch.failure().message, {
              cause,
            });
          }
          throw cause;
        }
      },
    };
  };
  const invoke = (action: () => Promise<readonly InvariantResult[]>) => {
    running = phaseChildren.run(
      {
        signal: phase.signal,
        children,
        unconfirmedCleanup: (failure) => {
          state.blockLaunches();
          const detail = failureDetail(failure);
          failures.set(detail, failure);
          state.cleanupDetails.add(detail);
        },
      },
      action,
    );
    return running.catch((cause: unknown) => {
      retainLaunch();
      throw cause;
    });
  };

  const executeOrdinary: typeof runProductCommand = async (options) => {
    signal.throwIfAborted();
    if ((closing && !offline) || settling || incompleteCleanup(state) !== undefined)
      throw reportedFailure('scenario command blocked by cleanup');
    const report = new LaunchReport('Scenario command');
    const result = await report.command({
      ...options,
      signal: AbortSignal.any([signal, phase.signal]),
      timeoutMs: offline
        ? Math.min(options.timeoutMs ?? daemonShutdownMilliseconds, daemonShutdownMilliseconds)
        : options.timeoutMs,
      cleanupSignal: state.deadline.signal,
    });
    if (!('kind' in result)) return result;
    const error = report.failure();
    if (report.unfinishedCommand) {
      recordUnfinishedCommand(state, report);
      failures.set(error.message, error);
    }
    throw error;
  };
  const runCommand: typeof runProductCommand = (options) => {
    const result = executeOrdinary(options);
    commands.add(result);
    const finished = () => commands.delete(result);
    void result.then(finished, finished);
    return result;
  };

  const observeLaunch = (
    before: ReadDaemonRunRecord,
    after: ReadDaemonRunRecord,
    report: LaunchReport,
  ) => {
    const fresh = newCliProcess(before, after);
    if (fresh && report.exitStatus === 0) {
      if (fresh.end.kind !== 'started') report.note('missingRecord');
      else {
        try {
          if (!matchesStartTime(run.readStartTime(fresh.pid), fresh.startTimeTicks, report))
            state.blockLaunches();
        } catch (cause) {
          report.note('unreadableStart', cause);
          state.blockLaunches();
        }
      }
    }
    return fresh;
  };

  const execute = async (
    {
      installation,
      args,
      input,
      inputDescriptor,
      onRejectedOutput,
    }: Parameters<ScenarioContext['runCliInInstallation']>[0],
    home?: string,
  ) => {
    const scratchRoot = join(group.scratchRoot, installation);
    const directory =
      home === undefined ? join(scratchRoot, 'state') : join(home, '.local', 'state', 'stendar');
    const stop = args[0] === 'daemon' && args[1] === 'stop';
    const launch =
      args[0] === 'setup' || (args[0] === 'daemon' && ['start', 'unlock'].includes(args[1] ?? ''));
    const report = new LaunchReport(
      home !== undefined
        ? 'Installed home stop'
        : stop
          ? 'Nested installation stop'
          : 'Nested installation command',
    );
    const previous = readCliRecord(directory, report, 'previousRecord', pids);
    let confirmedRetry = false;
    if (launch) latestLaunch = undefined;
    if (launch && previous.kind === 'unreadable') {
      state.blockLaunches();
      const failure = report.failure();
      failures.set(failure.message, failure);
      throw failure;
    }
    let result: ProductCommandResult | undefined;
    try {
      if (home === undefined)
        for (const name of ['config', 'state', 'cli-state'])
          mkdirSync(join(scratchRoot, name), { recursive: true, mode: 0o700 });
      const outcome = await report.command({
        command: run.entrypoints.cli.command,
        args: [...run.entrypoints.cli.args, ...args],
        cwd: run.input.root,
        env: {
          ...inheritedProcessEnvironment(),
          ...(home === undefined
            ? {
                ...cliCompileCache(scratchRoot, run.workspaceGate),
                ...localRuntimeBindings({ scratchRoot, startupNonce: randomUUID() }),
              }
            : { HOME: home, PATH: '/usr/bin:/bin' }),
        },
        input,
        ...(inputDescriptor === undefined
          ? {}
          : { descriptor: { kind: 'input', content: inputDescriptor } }),
        cleanupSignal: state.deadline.signal,
        signal: stop
          ? AbortSignal.any([
              state.deadline.signal,
              AbortSignal.timeout(daemonShutdownMilliseconds),
            ])
          : signal,
      });
      if (!('kind' in outcome)) result = outcome;
    } catch (cause) {
      report.note('startup', cause);
    } finally {
      const after = readCliRecord(directory, report, 'unreadableRecord', pids);
      if (launch) {
        const fresh = observeLaunch(previous, after, report);
        const repeatedSetup =
          !fresh &&
          args[0] === 'setup' &&
          report.exitStatus === 0 &&
          previous.kind === 'present' &&
          'pid' in previous.record &&
          after.kind === 'present' &&
          'pid' in after.record;
        const rejected = report.exitStatus === 2;
        const missing = after.kind === 'unreadable' || (!fresh && !rejected && !repeatedSetup);
        if (
          repeatedSetup &&
          (after.record.end.kind !== 'started' || !isDeepStrictEqual(previous.record, after.record))
        )
          report.note('missingRecord');
        const unconfirmed =
          fresh !== undefined &&
          (result?.status !== 0 || fresh.end.kind !== 'started') &&
          !confirmedExit(fresh.pid, report);
        if (missing || unconfirmed) {
          state.blockLaunches();
          if (missing && report.exitStatus !== undefined) report.note('missingRecord');
          if (unconfirmed) report.note('nestedCleanup');
        }
        if (result) latestLaunch = { report, published: false };
        if (result && report.failed && (!rejected || missing || unconfirmed)) {
          const failure = report.failure();
          failures.set(failure.message, failure);
        }
      }
      if (stop) {
        current = undefined;
        const retry = [...pids].some((pid) => state.leftRunning.includes(pid));
        for (const pid of pids) {
          if (confirmedExit(pid, report)) {
            state.confirmStopped(pid);
            pids.delete(pid);
          } else state.record('leftRunning', pid);
        }
        const unreadable = previous.kind === 'unreadable' || after.kind === 'unreadable';
        confirmedRetry = retry && !unreadable && result?.status === 0 && pids.size === 0;
        if (unreadable || (pids.size === 0 && (retry || result?.status !== 0)))
          state.blockLaunches();
      }
    }
    recordUnfinishedCommand(state, report);
    const uncertain = stop && !confirmedRetry && incompleteCleanup(state) !== undefined;
    if (!result || uncertain || (home === undefined && stop && failures.size > 0)) {
      if (uncertain) report.note('nestedCleanup');
      const failure = report.failure();
      failures.set(failure.message, failure);
      if (stop) retainLaunch(true);
      if (home !== undefined && result) return result;
      if (result) onRejectedOutput?.(result);
      if (failures.size === 1) throw failure;
      throw reportedFailure([...failures.keys()].join('. '), {
        cause: new AggregateError([...failures.values()], failure.message, { cause: failure }),
      });
    }
    return result;
  };
  const waitForWalkthrough = async (operation: Promise<unknown>) => {
    const expired = Promise.withResolvers<false>();
    const deadline = state.deadline.signal;
    using _stopping = addAbortListener(deadline, () => expired.resolve(false));
    if (deadline.aborted) expired.resolve(false);
    const settled = await Promise.race([
      expired.promise,
      operation.then(
        () => true,
        () => true,
      ),
    ]);
    if (!settled) {
      state.blockLaunches();
      const detail = 'The installed walkthrough exceeded its cleanup deadline';
      failures.set(detail, reportedFailure(detail));
    }
  };
  let installedInvariant: string | undefined;
  const trackInstalledHome: ScenarioContext['trackInstalledHome'] = (home, cleanupInvariant) => {
    signal.throwIfAborted();
    if (
      !run.entrypoints.installedRelease ||
      group.kind !== 'production-entry' ||
      closing ||
      settling ||
      installedStop ||
      current !== undefined ||
      pending ||
      dirname(home) !== group.scratchRoot ||
      !scenarioNamePattern.test(basename(home)) ||
      incompleteCleanup(state) !== undefined
    )
      throw reportedFailure('the installed home cannot be registered for cleanup');
    installedInvariant = cleanupInvariant;
    const directory = join(home, '.local', 'state', 'stendar');
    let active: Promise<void> | undefined;
    const stop = async () => {
      if (active) await waitForWalkthrough(active);
      try {
        const result = await execute(
          { installation: basename(home), args: ['daemon', 'stop'] },
          home,
        );
        return { result, confirmed: result.status === 0 && incompleteCleanup(state) === undefined };
      } catch (cause) {
        state.blockLaunches();
        const detail = failureDetail(cause, 'Installed home stop could not run');
        if (!failures.size) failures.set(detail, reportedFailure(detail, { cause }));
        return { result: undefined, confirmed: false };
      }
    };
    let stopped: ReturnType<typeof stop> | undefined;
    installedStop = () => (stopped ??= stop());
    return {
      close: installedStop,
      observe: async (operation, action) => {
        signal.throwIfAborted();
        if (
          active ||
          stopped ||
          closing ||
          settling ||
          failures.size ||
          incompleteCleanup(state) !== undefined
        )
          throw reportedFailure('Installed operation blocked by cleanup');
        const report = new LaunchReport(
          operation === 'setup'
            ? 'Installed setup'
            : operation === 'restart'
              ? 'Installed restart'
              : 'Installed intermediate stop',
        );
        if (operation !== 'stop') latestLaunch = undefined;
        const previous = readCliRecord(directory, report, 'previousRecord', pids);
        if (previous.kind === 'unreadable') {
          if (operation === 'stop') retainLaunch(true);
          state.blockLaunches();
          const failure = report.failure();
          failures.set(failure.message, failure);
          throw failure;
        }
        const done = Promise.withResolvers<void>();
        active = done.promise;
        try {
          const result = await Promise.resolve()
            .then(action)
            .catch((cause: unknown) => {
              const status = failedCommandStatus(cause);
              if (status !== undefined) report.completed(status);
              const detail = failureDetail(cause, '');
              if (detail) failures.set(detail, reportedFailure(detail, { cause }));
              report.note('commandFailure', cause);
              return undefined;
            });
          if (result) report.completed(result.status);
          const after = readCliRecord(directory, report, 'unreadableRecord', pids);
          if (operation === 'stop') {
            if (after.kind === 'unreadable') state.blockLaunches();
            if (after.kind === 'unreadable' || [...pids].some((pid) => !confirmedExit(pid, report)))
              report.note('nestedCleanup');
            else pids.clear();
          } else if (!observeLaunch(previous, after, report)) {
            state.blockLaunches();
            report.note('missingRecord');
          }
          if (!result || report.failed) {
            if (operation === 'stop') retainLaunch(true);
            const error = report.failure();
            failures.set(error.message, error);
            throw error;
          }
          latestLaunch = { report, published: false };
          return result;
        } finally {
          active = undefined;
          done.resolve();
        }
      },
    };
  };
  const command: ScenarioContext['runCliInInstallation'] = async (input) => {
    if (group.kind !== 'production-entry' || !scenarioNamePattern.test(input.installation))
      throw reportedFailure('nested installations require the shared production group');
    if (
      closing ||
      settling ||
      installedStop ||
      pending ||
      (current !== undefined && current !== input.installation)
    )
      throw reportedFailure('nested installations must run one at a time');
    const stop = input.args[0] === 'daemon' && input.args[1] === 'stop';
    if (!stop) {
      signal.throwIfAborted();
      if (incompleteCleanup(state) !== undefined)
        throw reportedFailure('nested installation blocked by incomplete cleanup');
    }
    current = input.installation;
    pending = execute(input);
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  };
  const begin = (scenario: ScenarioModule) => {
    owner = scenario;
    offline = closing;
    installedStop = undefined;
    phase = new AbortController();
    children = new Set();
    running = undefined;
    settling = undefined;
    latestLaunch = undefined;
    publicationFailure = undefined;
    failures.clear();
  };
  const drain = async () => {
    phase.abort();
    const expired = Promise.withResolvers<false>();
    const until = AbortSignal.any([
      state.deadline.signal,
      AbortSignal.timeout(daemonShutdownMilliseconds),
    ]);
    using _deadline = addAbortListener(until, () => expired.resolve(false));
    if (until.aborted) expired.resolve(false);
    const drainChild = async (child: PhaseChild) => {
      const closed = await Promise.race([
        expired.promise,
        child.close().catch(() => false as const),
      ]);
      if (typeof closed === 'object') {
        const failure = closed.evidenceError;
        failures.set(failureDetail(failure), failure);
      }
      const live = child
        .pids()
        .filter((pid): pid is number => pid !== undefined && !confirmedExit(pid));
      if (closed !== false && live.length === 0) return;
      for (const pid of live) state.record('leftRunning', pid);
      state.blockLaunches();
      const detail = 'The verifier could not confirm scenario child cleanup';
      failures.set(detail, reportedFailure(detail));
    };
    await Promise.all([...Array.from(children, drainChild), Promise.allSettled(commands)]);
    await pending?.catch(() => undefined);
    if (installedStop) await installedStop();
    if (running && run.entrypoints.installedRelease) await waitForWalkthrough(running);
    if (current !== undefined) {
      try {
        await execute({ installation: current, args: ['daemon', 'stop'] });
      } catch {
        if (current !== undefined) state.blockLaunches();
      }
    }
    if (publicationFailure) failures.set(publicationFailure.message, publicationFailure);
    if (failures.size > 0 || signal.aborted) retainLaunch();
    if (failures.size === 0) return undefined;
    const detail = [...failures.keys()].join('. ');
    if (incompleteCleanup(state) !== undefined) state.cleanupDetails.add(detail);
    return detail;
  };
  const finish = () => (settling ??= drain());
  const close = async () => {
    closing = true;
    offline = false;
    const detail = await finish();
    if (owner && detail !== undefined) failScenario(owner, detail, run.scenarioResults, true);
  };
  const results = async (rows: readonly InvariantResult[]) => {
    const failed = rows.some((row) => row.status === 'failed');
    if (failed) retainLaunch();
    const detail = await finish();
    if (detail === undefined) return rows;
    if (!installedStop && !failed) throw reportedFailure(detail);
    return rows.map((row) => {
      if (row.status !== 'failed' && (failed || installedInvariant !== row.id)) return row;
      const reason = row.detail;
      return {
        ...row,
        status: 'failed' as const,
        detail:
          reason !== undefined && reason.includes(detail)
            ? reason
            : reason !== undefined && !detail.includes(reason)
              ? reason + '. ' + detail
              : detail,
      };
    });
  };
  return { command, trackInstalledHome, runCommand, tools, invoke, begin, finish, close, results };
}

function runGroupDaemon(run: GroupRun, group: LaunchGroup) {
  const { input, state, signal, readStartTime } = run;
  const writeCleanup = AsyncLocalStorage.bind(writeEvidenceFile);
  return Effect.scoped(
    Effect.gen(function* () {
      const testHttp = group.protocol === 'test-http';
      const port = testHttp
        ? yield* Effect.tryPromise({ try: () => reservePort(), catch: (cause) => cause })
        : 0;
      const baseUrl = testHttp ? `http://127.0.0.1:${port}` : 'local-ipc';
      const launcherEnvironment = (startupNonce: string): NodeJS.ProcessEnv => ({
        ...inheritedProcessEnvironment(),
        ...input.daemonEnvironment,
        ...localRuntimeBindings({ scratchRoot: group.scratchRoot, startupNonce }),
        ...(testHttp
          ? { STENDAR_LOCAL_RUNTIME_PORT: String(port), STENDAR_LOCAL_RUNTIME_BASE_URL: baseUrl }
          : {}),
        ...group.environment,
      });
      const daemonEnvironment = (startupNonce: string): NodeJS.ProcessEnv => ({
        ...launcherEnvironment(startupNonce),
        ...(testHttp ? { STENDAR_LOCAL_RUNTIME_TOKEN: run.secrets.daemonToken } : {}),
      });
      const handle = (
        pid: number,
        startTime: string,
        startupNonce: string,
        entry: string = launchedEntry(group.launch),
      ): DaemonHandle => {
        return {
          pid,
          startTime,
          entry,
          startupNonce,
          baseUrl,
          scratchRoot: group.scratchRoot,
          protocol: group.protocol,
        };
      };
      let admission: DescriptorAdmission | undefined;
      const startupTimeoutMs = input.startupTimeoutMs ?? 20_000;
      let pendingPid: number | undefined;
      const identifyDaemon = async (
        pid: number,
        startupNonce: string,
        start: DaemonStart | 'reconcile',
        report: LaunchReport,
        expectedStart?: string,
      ): Promise<DaemonHandle | undefined> => {
        const unreadable = (issue: 'unreadableStart' | 'unreadableEntry', cause: unknown) => {
          if (start !== 'reconcile') return report.note(issue, cause);
          report.note(issue);
          throw cause;
        };
        let startTime: string | undefined;
        try {
          startTime =
            start !== 'reconcile' && expectedStart === undefined
              ? await waitForStartTime(pid, start.signal, readStartTime)
              : readStartTime(pid);
        } catch (cause) {
          return unreadable('unreadableStart', cause);
        }
        if (!matchesStartTime(startTime, expectedStart, report)) return undefined;
        if (group.kind === 'verification-entry') return handle(pid, startTime, startupNonce);
        let entry: string | undefined;
        try {
          entry = commandLineEntry(pid, launchedEntry(group.launch));
        } catch (cause) {
          return unreadable('unreadableEntry', cause);
        }
        if (entry === undefined) return report.note('unexpectedEntry');
        return handle(pid, startTime, startupNonce, entry);
      };
      const launchVerificationEntry = async (
        startupNonce: string,
        start: DaemonStart,
        report: LaunchReport,
      ): Promise<DaemonHandle | undefined> => {
        const log = (stream: 'stdout' | 'stderr') => {
          try {
            return openEvidenceLog(
              join(run.evidenceRoot, group.logName + '.' + stream + '.log'),
              (cause) => report.note('logClose', cause),
            );
          } catch (cause) {
            return report.note('logWrite', cause);
          }
        };
        using stdout = log('stdout');
        if (!stdout) return undefined;
        using stderr = log('stderr');
        if (!stderr) return undefined;
        const child = spawn(group.launch.command, [...group.launch.args], {
          cwd: input.root,
          env: {
            ...daemonEnvironment(startupNonce),
            STENDAR_UNLOCK_PASSPHRASE_FD: String(verifierUnlockDescriptor),
            ...(start.kind === 'create'
              ? { STENDAR_ENROLLMENT_ADMISSION_FD: String(verifierAdmissionDescriptor) }
              : {}),
          },
          stdio: [
            'ignore',
            stdout.fd,
            stderr.fd,
            'pipe',
            start.kind === 'create' ? 'pipe' : 'ignore',
          ],
          detached: true,
        });
        pendingPid = child.pid === 0 ? undefined : child.pid;
        try {
          await once(child, 'spawn');
        } catch (cause) {
          return report.note('spawn', cause);
        }
        if (child.pid === undefined || child.pid === 0) return report.note('spawn');
        child.unref();
        const unlock = child.stdio[verifierUnlockDescriptor];
        if (unlock !== null && unlock !== undefined && 'end' in unlock) {
          unlock.on('error', () => undefined);
          unlock.once('finish', () => {
            unlock.destroy();
          });
          unlock.end(verifierUnlockPassphrase);
        }
        if (start.kind === 'create') {
          admission = admitThroughDescriptor(child.stdio[verifierAdmissionDescriptor]);
        }
        return await identifyDaemon(child.pid, startupNonce, start, report);
      };
      const launchInNamespace = async (
        startupNonce: string,
        start: DaemonStart,
        report: LaunchReport,
      ): Promise<DaemonHandle | undefined> => {
        const namespace = group.namespace;
        if (namespace === undefined) {
          throw reportedFailure('this group runs no daemon in a fake Coinbase mount namespace');
        }
        const unlockPassphraseFile = join(namespace.directory, 'unlock-passphrase');
        writeFileSync(unlockPassphraseFile, verifierUnlockPassphrase, { mode: 0o600 });
        const pidFile = join(namespace.directory, 'daemon.pid');
        const admissionSocketPath = join(namespace.directory, 'admit.sock');
        rmSync(pidFile, { force: true });
        rmSync(admissionSocketPath, { force: true });
        const admissionServer = start.kind === 'create' ? createServer() : undefined;
        let received: Socket | undefined;
        const connected =
          admissionServer === undefined
            ? undefined
            : new Promise<Socket>((settle, refuse) => {
                admissionServer.once('connection', (socket) => {
                  received = socket;
                  settle(socket);
                });
                admissionServer.once('error', refuse);
              });
        void connected?.catch(() => undefined);
        if (admissionServer !== undefined) {
          await new Promise<void>((settle, refuse) => {
            admissionServer.once('error', refuse);
            admissionServer.listen(admissionSocketPath, () => settle());
          });
        }
        try {
          const planPath = join(namespace.directory, 'daemon-plan.json');
          writeFileSync(
            planPath,
            JSON.stringify(
              NamespaceDaemonPlanSchema.parse({
                hostsFile: namespace.world.hostsFile,
                loopbackHosts: [...namespace.world.loopbackHosts],
                loopbackAddress: namespace.world.loopbackAddress,
                uid: process.getuid?.() ?? 0,
                gid: process.getgid?.() ?? 0,
                unlockPassphraseFile,
                unlockDescriptor: verifierUnlockDescriptor,
                admission:
                  start.kind === 'create'
                    ? {
                        socketPath: admissionSocketPath,
                        descriptor: verifierAdmissionDescriptor,
                      }
                    : null,
                pidFile,
                stdoutLog: join(run.evidenceRoot, `${group.logName}.stdout.log`),
                stderrLog: join(run.evidenceRoot, `${group.logName}.stderr.log`),
                command: group.launch.command,
                args: [...group.launch.args],
                environment: definedEnvironment({
                  ...daemonEnvironment(startupNonce),
                  STENDAR_UNLOCK_PASSPHRASE_FD: String(verifierUnlockDescriptor),
                  ...(start.kind === 'create'
                    ? { STENDAR_ENROLLMENT_ADMISSION_FD: String(verifierAdmissionDescriptor) }
                    : {}),
                }),
                plannedAt: Date.now(),
              }),
            ),
            { mode: 0o600 },
          );
          const launcher = namespace.launch({
            elevate: namespace.elevate,
            nodeExecutable: process.execPath,
            programPath: namespace.launcherProgram,
            planPath,
          });
          state.unresolved = true;
          await report.run(
            {
              command: launcher.command,
              args: [...launcher.args],
              cwd: input.root,
              env: inheritedProcessEnvironment(),
              cleanupSignal: state.deadline.signal,
              signal: start.signal,
            },
            join(run.evidenceRoot, group.logName),
          );
          const record = readNamespacePid(pidFile);
          const receipt = report.namespacePid;
          if (receipt !== undefined) {
            if (record.kind === 'recorded' && record.pid !== receipt) {
              state.record('refusedSignals', record.pid);
              state.record('refusedSignals', receipt);
              return report.note('invalidPid');
            }
            pendingPid = receipt;
            if (record.kind === 'invalid') report.note('invalidPid');
            if (record.kind === 'unreadable') report.note('unreadablePid', record.cause);
            return undefined;
          }
          switch (record.kind) {
            case 'recorded':
              pendingPid = record.pid;
              break;
            case 'absent':
              return report.exitStatus === 0 ? report.note('absentPid', record.cause) : undefined;
            case 'invalid':
              return report.note('invalidPid');
            case 'unreadable':
              return report.note('unreadablePid', record.cause);
          }
          if (report.failed) return undefined;
          const daemon = await identifyDaemon(record.pid, startupNonce, start, report);
          if (daemon && connected !== undefined) {
            const until = AbortSignal.any([
              start.signal,
              state.deadline.signal,
              AbortSignal.timeout(startupTimeoutMs),
            ]);
            const expired = Promise.withResolvers<void>();
            using _deadline = addAbortListener(until, () => expired.resolve());
            try {
              until.throwIfAborted();
              const socket = await Promise.race([connected, expired.promise]);
              if (!socket) return report.note('admission');
              admission = admitThroughDescriptor(socket);
              received = undefined;
            } catch (cause) {
              return report.note('admission', cause);
            }
          }
          return daemon;
        } finally {
          try {
            received?.destroy();
            admissionServer?.close();
            rmSync(admissionSocketPath, { force: true });
          } catch (cause) {
            report.note('admissionCleanup', cause);
          }
        }
      };
      const launchThroughCli = async (
        startupNonce: string,
        start: DaemonStart,
        report: LaunchReport,
      ): Promise<DaemonHandle | undefined> => {
        const launcher = start.kind === 'create' ? setupArguments : daemonStartArguments;
        state.unresolved = true;
        const directory = join(group.scratchRoot, 'state');
        const previous = readCliRecord(directory, report, 'previousRecord');
        if (previous.kind === 'unreadable') return undefined;
        let launched: LaunchedDaemonRunRecord | undefined;
        try {
          await report.run(
            {
              command: run.entrypoints.cli.command,
              args: [...run.entrypoints.cli.args, ...launcher],
              cwd: input.root,
              env: launcherEnvironment(startupNonce),
              ...(start.kind === 'create' ? { input: `${run.secrets.passphrase}\n` } : {}),
              descriptor: { kind: 'input', content: `${verifierUnlockPassphrase}\n` },
              signal: start.signal,
              cleanupSignal: state.deadline.signal,
            },
            join(run.evidenceRoot, group.logName),
          );
        } finally {
          const after = readCliRecord(directory, report, 'unreadableRecord');
          launched = newCliProcess(previous, after);
          if (!launched && after.kind !== 'unreadable' && report.exitStatus !== undefined)
            report.note('missingRecord');
          pendingPid = launched?.pid;
          state.unresolved = launched?.end.kind !== 'started';
          if (launched?.end.kind === 'failed_to_start' && confirmedExit(launched.pid, report)) {
            pendingPid = undefined;
            state.unresolved = false;
          }
        }
        const status = report.exitStatus;
        if (status === undefined) return undefined;
        if (status !== 0) {
          if (start.kind === 'restart' && start.signal.aborted) report.note('restartTimeout');
          else if (launched?.end.kind === 'started' && confirmedExit(launched.pid, report))
            pendingPid = undefined;
        } else if (launched?.end.kind !== 'started') {
          report.note('missingRecord');
        }
        if (report.failed || !launched) return undefined;
        return identifyDaemon(launched.pid, startupNonce, start, report, launched.startTimeTicks);
      };
      const reconcileLaunch = async (
        startupNonce: string,
        report: LaunchReport,
        identified: DaemonHandle | undefined,
      ) => {
        if (pendingPid === undefined) return;
        const pid = pendingPid;
        let mayRun: boolean;
        try {
          mayRun = processMayRun(pid);
        } catch (cause) {
          report.note('observation');
          throw cause;
        }
        if (mayRun) {
          const daemon =
            identified ?? (await identifyDaemon(pid, startupNonce, 'reconcile', report));
          if (daemon) {
            pendingPid = undefined;
            await releaseDaemon(
              daemon,
              state,
              input.shutdownTimeoutMs ?? daemonShutdownMilliseconds,
              AbortSignal.timeout(2_000),
              readStartTime,
            );
            if (state.refusedSignals.includes(pid) || state.leftRunning.includes(pid))
              report.note('daemonCleanup');
          } else state.record('refusedSignals', pid);
        }
        pendingPid = undefined;
        state.unresolved = false;
      };
      const acquireDaemon = async (startupNonce: string, start: DaemonStart) => {
        const attempt = async (report: LaunchReport, launch: typeof launchThroughCli) => {
          let daemon: DaemonHandle | undefined;
          try {
            daemon = await launch(startupNonce, start, report);
            if (daemon && !report.failed) {
              state.unresolved = false;
              return { daemon, report };
            }
          } catch (cause) {
            report.note('startup', cause);
          }
          if (daemon || (state.unresolved && group.namespace)) {
            try {
              await reconcileLaunch(startupNonce, report, daemon);
            } catch (cause) {
              report.note('daemonCleanup', cause);
            }
          }
          if (start.kind === 'restart' && start.signal.aborted) report.note('restartTimeout');
          recordUnfinishedCommand(state, report);
          const failure = report.failure();
          if (start.kind === 'create' && signal.aborted) {
            for (const scenario of group.scenarios)
              failScenario(scenario, failure.message, run.scenarioResults, true);
          }
          throw failure;
        };
        switch (group.kind) {
          case 'production-entry':
          case 'production-entry-own-installation':
            return attempt(
              new LaunchReport(start.kind === 'create' ? 'stendar setup' : 'stendar daemon start'),
              launchThroughCli,
            );
          case 'production-entry-fake-coinbase':
            return attempt(new LaunchReport('namespace'), launchInNamespace);
          case 'verification-entry':
            return attempt(new LaunchReport('verification'), launchVerificationEntry);
        }
      };
      const launchDaemon = async (startupNonce: string, start: DaemonStart) => {
        if (incompleteCleanup(state) !== undefined)
          throw reportedFailure('a previous daemon launch is unresolved');
        try {
          const daemon = await acquireDaemon(startupNonce, start);
          pendingPid = undefined;
          return daemon;
        } catch (cause) {
          if (pendingPid !== undefined) state.record('refusedSignals', pendingPid);
          if (state.unresolved) state.blockLaunches();
          throw cause;
        }
      };
      const launchReplacement = async (slot: DaemonSlot) => {
        const cleanup = new AbortController();
        const stopping = addAbortListener(signal, () => {
          void delay(daemonShutdownMilliseconds, cleanup.signal).then(() => cleanup.abort());
        });
        try {
          const acquisition = AbortSignal.any([
            AbortSignal.timeout(startupTimeoutMs),
            cleanup.signal,
            state.deadline.signal,
          ]);
          const { daemon, report } = await launchDaemon(randomUUID(), {
            kind: 'restart',
            signal: acquisition,
          });
          slot.current = daemon;
          slot.report = report;
          run.runtimes.set(group, daemon);
          if (acquisition.aborted) {
            report.note('restartTimeout');
            throw report.failure();
          }
        } finally {
          stopping[Symbol.dispose]();
          cleanup.abort();
        }
      };
      const commands = phaseCommands(run, group);
      let closing = false;
      let restarting: Promise<void> | undefined;
      let initiallyReady = false;
      const daemon = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const { daemon: current, report } = await launchDaemon(group.startupNonce, {
              kind: 'create',
              signal,
            });
            run.runtimes.set(group, current);
            return { current, report, ready: false };
          },
          catch: (cause) => cause,
        }),
        (slot) =>
          Effect.tryPromise({
            try: async () => {
              closing = true;
              if (signal.aborted && !initiallyReady) {
                slot.report.note('readinessInterrupted');
                const detail = slot.report.failure().message;
                for (const scenario of group.scenarios)
                  failScenario(scenario, detail, run.scenarioResults, true);
              }
              const drained = commands.close();
              try {
                await restarting;
                await releaseDaemon(
                  slot.current,
                  state,
                  input.shutdownTimeoutMs ?? daemonShutdownMilliseconds,
                  AbortSignal.timeout(2_000),
                  readStartTime,
                );
              } finally {
                await drained;
              }
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch(() =>
              Effect.sync(() => {
                state.record('leftRunning', slot.current.pid);
                try {
                  writeCleanup(
                    join(run.evidenceRoot, group.logName + '.cleanup.log'),
                    `daemon ${slot.current.pid} may still run: its release failed\n`,
                    'append',
                  );
                } catch {
                  state.cleanupDetails.add('The verifier could not record the daemon cleanup log');
                }
              }),
            ),
          ),
      );
      daemon.ready = yield* Effect.tryPromise({
        try: () => waitForReady(daemon, startupTimeoutMs, input.startupIntervalMs ?? 250, signal),
        catch: (cause) => cause,
      });
      initiallyReady = daemon.ready;
      if (!daemon.ready) {
        if (group.kind === 'verification-entry')
          return yield* Effect.fail(
            reportedFailure('verification daemon did not reach nonce-bound liveness'),
          );
        const readiness = {
          'production-entry': 'startupNonce',
          'production-entry-own-installation': 'installationReadiness',
          'production-entry-fake-coinbase': 'namespaceReadiness',
        } as const;
        daemon.report.note(readiness[group.kind]);
        return yield* Effect.fail(daemon.report.failure());
      }
      const createdAdmission = admission;
      const context = createScenarioTools({
        root: input.root,
        scratchRoot: group.scratchRoot,
        evidenceRoot: run.evidenceRoot,
        baseUrl,
        port,
        daemonPid: daemon.current.pid,
        startupNonce: group.startupNonce,
        daemonToken: run.secrets.daemonToken,
        passphrase: run.secrets.passphrase,
        signal,
        cacheCli: run.workspaceGate,
        runCommand: commands.runCommand,
        trackInstalledHome: commands.trackInstalledHome,
        runCliInInstallation: commands.command,
        cli: run.entrypoints.cli,
        mcp: run.entrypoints.mcp,
        ...(run.entrypoints.installedRelease === undefined
          ? {}
          : { installedRelease: run.entrypoints.installedRelease }),
        secrets: run.secretValues,
        scriptCommand: input.scriptCommand ?? defaultScriptCommand,
        readVenueRecord: group.readVenueRecord,
        readCoinbaseRecord: group.readCoinbaseRecord,
        readCoinbaseOrders: group.readCoinbaseOrders,
        telegram: group.telegram,
        ...(createdAdmission === undefined
          ? {}
          : {
              enrollThroughDescriptor: () =>
                enrollThroughDescriptor({
                  admission: createdAdmission,
                  scratchRoot: group.scratchRoot,
                  passphrase: run.secrets.passphrase,
                  signal,
                }),
            }),
        restartDaemon: async (options) => {
          if (
            options?.seedState !== undefined &&
            group.kind !== 'production-entry-own-installation'
          ) {
            throw reportedFailure('only a scenario with its own installation can seed its state');
          }
          signal.throwIfAborted();
          if (closing || restarting) throw reportedFailure('the daemon is already stopping');
          if (!daemon.ready) throw reportedFailure(unavailableAfterRestart);
          daemon.ready = false;
          const complete = Promise.withResolvers<void>();
          restarting = complete.promise;
          try {
            await releaseDaemon(
              daemon.current,
              state,
              input.shutdownTimeoutMs ?? daemonShutdownMilliseconds,
              AbortSignal.timeout(2_000),
              readStartTime,
              true,
            );
            if (incompleteCleanup(state) !== undefined)
              throw reportedFailure('owned daemon did not release for restart');
            signal.throwIfAborted();
            if (options?.seedState) {
              const expired = Promise.withResolvers<void>();
              using _deadline = addAbortListener(state.deadline.signal, () => expired.resolve());
              try {
                await Promise.race([
                  options.seedState({ stateDirectory: join(group.scratchRoot, 'state') }),
                  expired.promise,
                ]);
              } catch (cause) {
                throw reportedFailure('The verifier could not prepare the replacement daemon', {
                  cause,
                });
              }
              if (state.deadline.signal.aborted) {
                state.blockLaunches();
                state.cleanupDetails.add(
                  'The replacement preparation exceeded the cleanup deadline',
                );
              }
            }
            signal.throwIfAborted();
            const launchedAt = performance.now();
            await launchReplacement(daemon);
            daemon.ready = await waitForReady(
              daemon,
              startupTimeoutMs,
              input.startupIntervalMs ?? 250,
              signal,
            );
            if (!daemon.ready) {
              daemon.report.note('replacementReadiness');
              throw daemon.report.failure();
            }
            return { launchToReadyMilliseconds: performance.now() - launchedAt };
          } finally {
            restarting = undefined;
            complete.resolve();
          }
        },
      });
      yield* Effect.tryPromise({
        try: () => runPhases(group.scenarios, context, daemon, run, commands),
        catch: (cause) => cause,
      });
      if (!daemon.ready) return yield* Effect.fail(reportedFailure(unavailableAfterRestart));
      return { daemon: daemon.current, context, commands };
    }),
  );
}

function runProgram(
  input: RunVerifierInput,
  entrypoints: ResolvedEntrypoints,
  selection: ReturnType<typeof selectScenarios>,
  evidenceRoot: string,
  scratchRoot: string,
  secrets: ReturnType<typeof createRunSecrets>,
  secretValues: string[],
  state: ReleaseState,
  signal: AbortSignal,
  scenarioResults: Map<string, InvariantResult[]>,
  evidenceOwners: EvidenceOwners,
  runtimes: GroupRun['runtimes'],
  mount: typeof privateMount,
) {
  return Effect.gen(function* () {
    const readStartTime =
      input.readProcessStartTime ?? ((pid: number) => recordProcess(pid)?.startTime);
    const noStartTime = 'this host cannot prove daemon process start time';
    const hostStart = yield* Effect.try({
      try: () => readStartTime(process.pid),
      catch: (cause) => reportedFailure(noStartTime, { cause }),
    });
    if (!present(hostStart)) throw reportedFailure(noStartTime);
    for (const scenario of selection.selected) {
      if (selection.missingPseudoTerminal.has(scenario.name)) {
        failScenario(
          scenario,
          'util-linux script is not available for the pseudo-terminal',
          scenarioResults,
          true,
        );
      }
    }
    const executing = executionScenarios(selection.selected, selection.registry);
    const runnable = executing.filter(
      (scenario) => !selection.missingPseudoTerminal.has(scenario.name),
    );
    const selectedNames = new Set(selection.selected.map((scenario) => scenario.name));
    const run: GroupRun = {
      workspaceGate:
        input.requiredEndStates !== undefined &&
        !input.scenarioNames &&
        selection.context === 'local' &&
        selection.build === 'workspace',
      input,
      entrypoints,
      evidenceRoot,
      secrets,
      secretValues,
      state,
      signal,
      scenarioResults,
      evidenceOwners,
      runtimes,
      selectedNames,
      readStartTime,
    };
    const productionGroup = runnable.filter(
      (scenario) => scenario.daemon.kind === 'production-entry',
    );
    const groups: LaunchGroup[] = [];
    if (isArrayNonEmpty(productionGroup)) {
      groups.push({
        kind: 'production-entry',
        scenarios: productionGroup,
        scratchRoot,
        launch: entrypoints.daemon,
        protocol: input.daemonEntry === undefined ? 'composed-ipc' : 'test-http',
        logName: 'daemon',
        startupNonce: secrets.startupNonce,
        environment: {},
      });
    }
    for (const scenario of runnable) {
      if (scenario.daemon.kind !== 'verification-entry') continue;
      const scenarioScratch = join(scratchRoot, scenario.name);
      groups.push({
        kind: 'verification-entry',
        scenarios: [scenario],
        scratchRoot: scenarioScratch,
        launch: verificationEntryLaunch(input),
        protocol: input.verificationDaemonEntry === undefined ? 'composed-ipc' : 'test-http',
        logName: `${scenario.name}.daemon`,
        startupNonce: randomUUID(),
        environment: {},
      });
    }
    for (const scenario of runnable) {
      if (scenario.daemon.kind !== 'production-entry-own-installation') continue;
      const scenarioScratch = join(scratchRoot, scenario.name);
      groups.push({
        kind: 'production-entry-own-installation',
        scenarios: [scenario],
        scratchRoot: scenarioScratch,
        launch: entrypoints.daemon,
        protocol: input.daemonEntry === undefined ? 'composed-ipc' : 'test-http',
        logName: `${scenario.name}.daemon`,
        startupNonce: randomUUID(),
        environment: {},
      });
    }
    let groupFailed = false;
    const recordGroup = (
      group: LaunchGroup,
      result: Exit.Exit<Effect.Success<ReturnType<typeof runGroup>>, unknown>,
    ) => {
      if (Exit.isFailure(result)) {
        groupFailed = true;
        const detail = failureDetail(Cause.squash(result.cause), 'verification group failed');
        for (const scenario of group.scenarios)
          failScenario(scenario, detail, scenarioResults, true);
      }
    };
    const execute = (group: LaunchGroup) =>
      Effect.map(Effect.exit(runGroup(run, group)), (result) => recordGroup(group, result));
    for (const group of groups) if (group.kind === 'production-entry') yield* execute(group);
    yield* Effect.forEach(
      groups.filter((group) => group.kind === 'verification-entry'),
      execute,
      {
        concurrency: run.workspaceGate ? 4 : 1,
        discard: true,
      },
    );
    for (const group of groups)
      if (group.kind === 'production-entry-own-installation') yield* execute(group);
    for (const scenario of runnable) {
      const daemon = scenario.daemon;
      if (daemon.kind !== 'production-entry-fake-coinbase') continue;
      const blocked = incompleteCleanup(state);
      if (blocked !== undefined) {
        failScenario(scenario, 'private mount blocked by ' + blocked, scenarioResults, true);
        continue;
      }
      if (selection.hostRedirect.kind === 'unavailable') {
        failScenario(scenario, selection.hostRedirect.detail, scenarioResults, true);
        continue;
      }
      const elevate = selection.hostRedirect.elevate;
      const scenarioScratch = join(scratchRoot, scenario.name);
      const worldDirectory = join(scenarioScratch, 'coinbase');
      try {
        mkdirSync(scenarioScratch, { recursive: true, mode: 0o700 });
        prepareScratchLayout(scenarioScratch);
        mkdirSync(worldDirectory, { recursive: true, mode: 0o700 });
      } catch {
        failScenario(scenario, preparationFailure, scenarioResults, true);
        groupFailed = true;
        continue;
      }
      const unresolvedFront = (report: ReturnType<typeof exchangeReport>) => {
        state.unresolved = true;
        state.cleanupDetails.add(
          report?.detail ?? 'the fake Coinbase exchange could not be stopped',
        );
        for (const pid of report?.pids ?? []) state.record('leftRunning', pid);
      };
      yield* Effect.acquireUseRelease(
        defectOnRejection(async () => {
          try {
            return await mount.open({
              directory: worldDirectory,
              exchangeConfiguration: daemon.coinbaseConfiguration,
              elevate,
              uid: process.getuid?.() ?? 0,
              gid: process.getgid?.() ?? 0,
              logPath: join(evidenceRoot, `${scenario.name}.coinbase.log`),
              programPath: resolve(input.root, builtFakeCoinbaseFront),
              signal,
              cleanupSignal: state.deadline.signal,
            });
          } catch (cause) {
            const report = exchangeReport(cause);
            if (report?.pids) unresolvedFront(report);
            failScenario(
              scenario,
              report?.detail ?? 'the fake Coinbase exchange did not open',
              scenarioResults,
              true,
            );
            return undefined;
          }
        }),
        (world) => {
          if (!world) return Effect.void;
          const group: LaunchGroup = {
            kind: 'production-entry-fake-coinbase',
            scenarios: [scenario],
            scratchRoot: scenarioScratch,
            launch: entrypoints.daemon,
            namespace: {
              world,
              elevate,
              launcherProgram: resolve(input.root, builtNamespaceDaemonLauncher),
              launch: mount.launch,
              directory: worldDirectory,
            },
            protocol: input.daemonEntry === undefined ? 'composed-ipc' : 'test-http',
            logName: `${scenario.name}.daemon`,
            startupNonce: randomUUID(),
            environment: { NODE_EXTRA_CA_CERTS: world.caCertificatePath },
            readCoinbaseRecord: () =>
              Effect.runPromise(readCoinbaseFixtureRecord(world.stateDirectory)),
            readCoinbaseOrders: () =>
              Effect.runPromise(readCoinbaseFixtureOrders(world.stateDirectory)),
          };
          return execute(group);
        },
        (world) =>
          defectOnRejection(async () => {
            try {
              await world?.close();
            } catch (cause) {
              unresolvedFront(exchangeReport(cause));
              groupFailed = true;
            }
          }),
      );
    }
    return groupFailed;
  });
}

async function waitForStartTime(
  pid: number,
  signal: AbortSignal,
  readStartTime: (pid: number) => string | undefined,
): Promise<string | undefined> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const startTime = readStartTime(pid);
    if (present(startTime)) return startTime;
    if (signal.aborted || !processRunning(pid)) return undefined;
    await delay(20, signal);
  }
  return readStartTime(pid);
}

async function waitForReady(
  slot: DaemonSlot,
  timeoutMs: number,
  intervalMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted || !observeDaemon(slot)) return false;
    try {
      const liveness = await readOwnedLiveness(slot.current, signal);
      if (liveness?.startupNonce === slot.current.startupNonce) return true;
    } catch (cause) {
      slot.report.note('observation', cause);
      throw slot.report.failure();
    }
    await delay(intervalMs, signal);
  }
  return false;
}

async function readOwnedLiveness(
  daemon: DaemonHandle,
  signal: AbortSignal,
): Promise<{ readonly startupNonce?: string | undefined } | undefined> {
  if (daemon.protocol === 'composed-ipc') return readComposedLiveness(daemon.scratchRoot, signal);
  const read = await readDaemonHealth(daemon.baseUrl, signal);
  return read.kind === 'health' ? read.health : undefined;
}

async function runPhases(
  executing: readonly ScenarioModule[],
  context: ReturnType<typeof createScenarioTools>,
  daemon: DaemonSlot,
  group: GroupRun,
  commands: ReturnType<typeof phaseCommands>,
): Promise<void> {
  const { state, signal, selectedNames, scenarioResults } = group;
  const phases = ['beforeMutation', 'mutation', 'afterMutation'] as const;
  for (const phase of phases) {
    for (const scenario of executing) {
      const run = scenario.phases[phase];
      if (!run) continue;
      const record = selectedNames.has(scenario.name);
      if (phase !== 'mutation' && !record) continue;
      if (signal.aborted) return;
      const blocked = incompleteCleanup(state);
      if (blocked !== undefined) {
        failScenario(scenario, 'installation blocked by ' + blocked, scenarioResults, true);
        continue;
      }
      if (
        scenario.prerequisites.some(
          (name) =>
            scenarioResults.get(name)?.some((result) => result.status === 'failed') === true,
        )
      ) {
        failScenario(scenario, 'prerequisite failed', scenarioResults, record);
        continue;
      }
      if (!daemon.ready) {
        failScenario(scenario, unavailableAfterRestart, scenarioResults, true);
        continue;
      }
      if (!observeDaemon(daemon)) {
        failScenario(scenario, 'daemon exited before the scenario finished', scenarioResults, true);
        if (!record) {
          failDependents(
            scenario.name,
            executing,
            selectedNames,
            scenarioResults,
            'prerequisite failed',
          );
        }
        continue;
      }
      commands.begin(scenario);
      try {
        const produced = await commands.results(
          await commands.invoke(() => run(commands.tools(context, scenario.name))),
        );
        const current = scenarioResults.get(scenario.name) ?? [];
        current.push(...produced);
        scenarioResults.set(scenario.name, current);
        if (!record && produced.some((result) => result.status === 'failed')) {
          failDependents(
            scenario.name,
            executing,
            selectedNames,
            scenarioResults,
            'prerequisite failed',
          );
        }
      } catch (error) {
        const reason = failureDetail(error);
        const cleanup = await commands.finish();
        const detail =
          cleanup === undefined
            ? reason
            : cleanup === reason || cleanup.startsWith(reason + '. ')
              ? cleanup
              : reason + '. ' + cleanup;
        failScenario(scenario, detail, scenarioResults, true);
        if (!record) {
          failDependents(scenario.name, executing, selectedNames, scenarioResults, detail);
        }
      }
    }
  }
}

async function runAfterStop(
  scenarios: readonly ScenarioModule[],
  selectedNames: ReadonlySet<string>,
  context: ScenarioContext,
  daemonPid: number,
  commands: ReturnType<typeof phaseCommands>,
  state: ReleaseState,
  scenarioResults: Map<string, InvariantResult[]>,
): Promise<void> {
  for (const scenario of scenarios) {
    const run = scenario.phases.afterStop;
    if (!run || !selectedNames.has(scenario.name)) continue;
    const blocked = incompleteCleanup(state);
    if (blocked === undefined && !confirmedExit(daemonPid)) {
      state.record('leftRunning', daemonPid);
      failScenario(
        scenario,
        'The verifier could not confirm daemon release',
        scenarioResults,
        true,
      );
      continue;
    }
    if (blocked !== undefined) {
      failScenario(
        scenario,
        !state.leftRunning.includes(daemonPid)
          ? 'afterStop blocked by ' + blocked
          : 'the scenario daemon was still running when afterStop was due',
        scenarioResults,
        true,
      );
      continue;
    }
    if (context.signal.aborted) return;
    commands.begin(scenario);
    try {
      const produced = await commands.results(
        await commands.invoke(() => run(commands.tools(context, scenario.name))),
      );
      const current = scenarioResults.get(scenario.name) ?? [];
      const failedEarlier = new Set(
        current.filter((result) => result.status === 'failed').map((result) => result.id),
      );
      current.push(...produced.filter((result) => !failedEarlier.has(result.id)));
      scenarioResults.set(scenario.name, current);
    } catch (error) {
      const detail = failureDetail(error);
      const cleanup = await commands.finish();
      failScenario(
        scenario,
        cleanup === undefined || cleanup === detail ? detail : detail + '. ' + cleanup,
        scenarioResults,
        true,
      );
    }
  }
}

function failScenario(
  scenario: ScenarioModule,
  detail: string,
  scenarioResults: Map<string, InvariantResult[]>,
  record: boolean,
): void {
  if (!record) return;
  const current = scenarioResults.get(scenario.name) ?? [];
  const seen = new Set(current.map((result) => result.id));
  for (const id of scenario.invariantIds) {
    if (!seen.has(id)) current.push({ id, status: 'failed', detail });
  }
  scenarioResults.set(scenario.name, current);
}

function failDependents(
  prerequisite: string,
  executing: readonly ScenarioModule[],
  selectedNames: ReadonlySet<string>,
  scenarioResults: Map<string, InvariantResult[]>,
  detail: string,
): void {
  for (const scenario of executing) {
    if (!selectedNames.has(scenario.name)) continue;
    if (!scenario.prerequisites.includes(prerequisite)) continue;
    failScenario(scenario, detail, scenarioResults, true);
  }
}

function completeInvariants(
  scenario: ScenarioModule,
  results: readonly InvariantResult[],
  detail = 'invariant was not proved',
): InvariantResult[] {
  const byId = new Map(results.map((result) => [result.id, result]));
  return scenario.invariantIds.map((id) => byId.get(id) ?? { id, status: 'failed', detail });
}
