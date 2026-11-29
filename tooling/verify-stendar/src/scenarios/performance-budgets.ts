import { readFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg } from 'node:os';
import { join } from 'node:path';

import { z } from 'zod';

import { delay } from '../bounded-io.js';
import { baseVenueConfiguration, buyPlanInput, enroll, issueAgent } from '../financial-support.js';
import {
  openMcpStdioSession,
  type McpStdioSession,
  type McpToolCall,
} from '../mcp-stdio-client.js';
import { inheritedProcessEnvironment } from '../process-environment.js';
import { verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtMcpEntry, builtVerificationDaemonEntry } from '../types.js';
import { exchangeProtocol, writeCredentialFile } from './mcp-stdio-slice.js';

const performanceRevision = 'stendar-performance.v1';
const performanceReportArtifact = 'performance.json';
const performanceTableArtifact = 'performance.md';

export const performanceWorkload = {
  warmupCalls: 20,
  proposals: 1_000,
  reads: 200,
  restarts: 7,
  memorySamples: 5,
  memorySampleMilliseconds: 200,
  settleMilliseconds: 2_000,
  callSpacingMilliseconds: 50,
  readyPollMilliseconds: 10,
} as const;

export const performanceBudgets = {
  'daemon-launch-to-ready': { unit: 'ms', median: 2_450 },
  'idle-resident-memory': { unit: 'MiB', median: 230 },
  'resident-memory-after-proposals': { unit: 'MiB', median: 200 },
  'mcp-propose-latency': { unit: 'ms', median: 19 },
  'mcp-read-latency': { unit: 'ms', median: 13 },
} as const satisfies Readonly<Record<string, { readonly unit: string; readonly median: number }>>;

type MeasurementId = keyof typeof performanceBudgets;

const measurementIds = Object.keys(performanceBudgets).filter(
  (id): id is MeasurementId => id in performanceBudgets,
);

export interface Measurement {
  readonly id: MeasurementId;
  readonly unit: (typeof performanceBudgets)[MeasurementId]['unit'];
  readonly samples: readonly number[];
  readonly median: number;
  readonly p95: number;
  readonly min: number;
  readonly max: number;
  readonly budget: number;
  readonly withinBudget: boolean;
}

export interface PerformanceObservation {
  readonly samples: Readonly<Record<MeasurementId, readonly number[]>>;
  readonly failedCalls: readonly string[];
  readonly acceptedProposals: number;
}

const rankedValue = (sorted: readonly number[], fraction: number): number => {
  const value =
    sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1))];
  if (value === undefined) throw new Error('a measurement needs at least one sample');
  return value;
};

const median = (sorted: readonly number[]): number => {
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.ceil(sorted.length / 2) - 1];
  if (upper === undefined || lower === undefined) {
    throw new Error('a measurement needs at least one sample');
  }
  return (lower + upper) / 2;
};

export const measure = (id: MeasurementId, samples: readonly number[]): Measurement => {
  const sorted = [...samples].sort((left, right) => left - right);
  const budget = performanceBudgets[id];
  const middle = median(sorted);
  return {
    id,
    unit: budget.unit,
    samples,
    median: middle,
    p95: rankedValue(sorted, 0.95),
    min: rankedValue(sorted, 0),
    max: rankedValue(sorted, 1),
    budget: budget.median,
    withinBudget: middle <= budget.median,
  };
};

const rounded = (value: number): string => value.toFixed(1);

export const performanceTable = (measurements: readonly Measurement[]): string =>
  [
    '| Measurement | Median | p95 | Range | Budget (median) | Samples |',
    '| --- | --- | --- | --- | --- | --- |',
    ...measurements.map(
      (entry) =>
        `| ${entry.id} | ${rounded(entry.median)} ${entry.unit} | ${rounded(entry.p95)} ${entry.unit} | ${rounded(entry.min)} to ${rounded(entry.max)} ${entry.unit} | ${rounded(entry.budget)} ${entry.unit} | ${entry.samples.length} |`,
    ),
    '',
  ].join('\n');

const callsInvariant = 'performance-calls-succeeded';
const budgetInvariant = (id: MeasurementId) => `performance-${id}-within-budget`;

export const performanceInvariants: readonly string[] = [
  callsInvariant,
  ...measurementIds.map(budgetInvariant),
];

const measured = (observation: PerformanceObservation): Measurement[] =>
  measurementIds
    .filter((id) => observation.samples[id].length > 0)
    .map((id) => measure(id, observation.samples[id]));

export const performanceResults = (observation: PerformanceObservation): InvariantResult[] => {
  const measurements = new Map(measured(observation).map((entry) => [entry.id, entry]));
  return [
    verdict(callsInvariant, [
      ...observation.failedCalls,
      ...(observation.acceptedProposals === performanceWorkload.proposals
        ? []
        : [
            `${observation.acceptedProposals} of ${performanceWorkload.proposals} proposals were accepted`,
          ]),
    ]),
    ...measurementIds.map((id) => {
      const entry = measurements.get(id);
      return verdict(
        budgetInvariant(id),
        entry === undefined
          ? ['the run stopped before this measurement had a sample']
          : entry.withinBudget
            ? []
            : [
                `median ${rounded(entry.median)} ${entry.unit} exceeds the budget of ${rounded(entry.budget)} ${entry.unit}`,
              ],
      );
    }),
  ];
};

const residentKibibytes = /^VmRSS:\s+(\d+) kB$/mu;

const residentMebibytes = (pid: number): number => {
  const match = residentKibibytes.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
  if (match?.[1] === undefined) throw new Error(`process ${pid} reported no resident memory`);
  return Number(match[1]) / 1024;
};

const sampleResidentMemory = async (pid: number): Promise<number[]> => {
  await delay(performanceWorkload.settleMilliseconds);
  const samples: number[] = [];
  for (let index = 0; index < performanceWorkload.memorySamples; index += 1) {
    samples.push(residentMebibytes(pid));
    await delay(performanceWorkload.memorySampleMilliseconds);
  }
  return samples;
};

const plannedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ kind: z.literal('planned'), planId: z.string(), planDigest: z.string() }),
});
const acceptedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ kind: z.literal('accepted'), action: z.object({ id: z.string() }) }),
});
const readSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ action: z.object({ id: z.string() }) }),
});

const performanceBuy = { quantity: '0.01', limitPrice: '1' };

type TimedCall<T> =
  | { readonly kind: 'answered'; readonly milliseconds: number; readonly value: T }
  | { readonly kind: 'failed' };

const rejectionSchema = z.object({ error: z.object({ code: z.string() }) });

const failureOf = (call: McpToolCall, structuredContent: unknown): string => {
  const rejection = rejectionSchema.safeParse(structuredContent);
  return rejection.success
    ? `${call.name} was rejected with ${rejection.data.error.code}`
    : `${call.name} returned no expected result`;
};

export interface PacedSession {
  failureList(): string[];
  call<T>(call: McpToolCall, schema: z.ZodType<T>): Promise<TimedCall<T>>;
  fail(failure: string): void;
}

export const pacedSession = (session: Pick<McpStdioSession, 'callTool'>): PacedSession => {
  const failures = new Map<string, number>();
  const fail = (failure: string) => {
    failures.set(failure, (failures.get(failure) ?? 0) + 1);
  };
  let nextStart = 0;
  return {
    failureList: () =>
      [...failures].map(([failure, count]) =>
        count === 1 ? failure : `${failure} (${String(count)} times)`,
      ),
    fail,
    call: async (call, schema) => {
      for (let wait = nextStart - performance.now(); wait > 0; wait = nextStart - performance.now())
        await delay(Math.ceil(wait));
      const started = performance.now();
      nextStart = started + performanceWorkload.callSpacingMilliseconds;
      const answered = await session.callTool(call);
      const milliseconds = performance.now() - started;
      const parsed = answered.isError ? undefined : schema.safeParse(answered.structuredContent);
      if (parsed?.success === true) return { kind: 'answered', milliseconds, value: parsed.data };
      fail(failureOf(call, answered.structuredContent));
      return { kind: 'failed' };
    },
  };
};

const proposeOnce = async (
  session: PacedSession,
  key: string,
): Promise<TimedCall<z.infer<typeof acceptedSchema>>> => {
  const planned = await session.call(
    { name: 'stendar_exchange_plan', arguments: buyPlanInput(performanceBuy) },
    plannedSchema,
  );
  if (planned.kind === 'failed') return planned;
  const { planId, planDigest } = planned.value.result;
  return session.call(
    { name: 'stendar_plan_propose', arguments: { idempotencyKey: key, planId, planDigest } },
    acceptedSchema,
  );
};

const readCall = (actionId: string): McpToolCall => ({
  name: 'stendar_query',
  arguments: { kind: 'action.read', arguments: { actionId } },
});

export const readOnce = async (
  session: PacedSession,
  actionId: string,
): Promise<TimedCall<z.infer<typeof readSchema>>> => {
  const answered = await session.call(readCall(actionId), readSchema);
  if (answered.kind === 'answered' && answered.value.result.action.id !== actionId) {
    session.fail('action.read returned another action');
    return { kind: 'failed' };
  }
  return answered;
};

const measureMcp = async (context: ScenarioContext, mcp: McpStdioSession) => {
  const session = pacedSession(mcp);
  const warmup = await proposeOnce(session, 'performance-warmup-0');
  if (warmup.kind === 'failed') {
    return {
      failures: session.failureList(),
      propose: [],
      read: [],
      accepted: 0,
      idle: [],
      afterProposals: [],
    };
  }
  const readAction = warmup.value.result.action.id;
  for (let index = 0; index < performanceWorkload.warmupCalls; index += 1) {
    if (index > 0) await proposeOnce(session, `performance-warmup-${index}`);
    await readOnce(session, readAction);
  }
  const idle = await sampleResidentMemory(context.daemonPid);
  const propose: number[] = [];
  const actions = new Set<string>();
  for (let index = 0; index < performanceWorkload.proposals; index += 1) {
    const proposed = await proposeOnce(session, `performance-proposal-${index}`);
    if (proposed.kind === 'failed') continue;
    propose.push(proposed.milliseconds);
    actions.add(proposed.value.result.action.id);
  }
  const afterProposals = await sampleResidentMemory(context.daemonPid);
  const read: number[] = [];
  for (let index = 0; index < performanceWorkload.reads; index += 1) {
    const answered = await readOnce(session, readAction);
    if (answered.kind === 'answered') read.push(answered.milliseconds);
  }
  return {
    failures: session.failureList(),
    propose,
    read,
    accepted: actions.size,
    idle,
    afterProposals,
  };
};

const machine = () => ({
  cpuModel: cpus()[0]?.model ?? 'unknown',
  cpus: availableParallelism(),
  loadAverage: loadavg(),
});

const runPerformanceBudgets = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  const machineAtStart = machine();
  await enroll(context);
  const agent = await issueAgent(context, 'Verifier performance agent');
  writeCredentialFile(context, agent.secret);
  const session = await openMcpStdioSession({
    command: context.mcp.command,
    args: [...context.mcp.args, '--credential', 'verifier-mcp'],
    cwd: context.root,
    env: {
      ...inheritedProcessEnvironment(),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(context.scratchRoot, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: join(context.scratchRoot, 'state'),
    },
    protocol: exchangeProtocol,
    stderrPath: join(context.evidenceRoot, 'performance-mcp-stderr.log'),
    signal: context.signal,
  });
  let mcp: Awaited<ReturnType<typeof measureMcp>>;
  try {
    mcp = await measureMcp(context, session);
  } finally {
    await session.close();
  }
  const ready: number[] = [];
  for (let index = 0; index < performanceWorkload.restarts; index += 1) {
    ready.push((await context.restartDaemon()).launchToReadyMilliseconds);
  }
  const observation: PerformanceObservation = {
    samples: {
      'daemon-launch-to-ready': ready,
      'idle-resident-memory': mcp.idle,
      'resident-memory-after-proposals': mcp.afterProposals,
      'mcp-propose-latency': mcp.propose,
      'mcp-read-latency': mcp.read,
    },
    failedCalls: mcp.failures,
    acceptedProposals: mcp.accepted,
  };
  const measurements = measured(observation);
  context.writeEvidence(
    performanceReportArtifact,
    `${JSON.stringify(
      {
        revision: performanceRevision,
        measuredAt: new Date().toISOString(),
        machine: machineAtStart,
        workload: performanceWorkload,
        failedCalls: observation.failedCalls,
        acceptedProposals: observation.acceptedProposals,
        measurements,
      },
      null,
      2,
    )}\n`,
  );
  context.writeEvidence(performanceTableArtifact, performanceTable(measurements));
  return performanceResults(observation);
};

export const performanceBudgetsScenario: ScenarioModule = {
  name: 'performance-budgets',
  invariantIds: performanceInvariants,
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry, builtMcpEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [performanceReportArtifact, performanceTableArtifact, 'performance-mcp-stderr.log'],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runPerformanceBudgets },
};
