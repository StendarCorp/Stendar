import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { McpToolCall, McpToolCallEvidence } from '../src/mcp-stdio-client.js';
import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  measure,
  pacedSession,
  performanceBudgets,
  performanceInvariants,
  performanceResults,
  performanceTable,
  performanceWorkload,
  readOnce,
  type PerformanceObservation,
} from '../src/scenarios/performance-budgets.js';
import { performanceScenarios, productionScenarios } from '../src/scenarios/registry.js';

const underBudget = (id: keyof typeof performanceBudgets) => {
  const { median } = performanceBudgets[id];
  return [median * 0.8, median * 0.9, median * 0.95];
};

const withinBudget: PerformanceObservation = {
  samples: {
    'daemon-launch-to-ready': underBudget('daemon-launch-to-ready'),
    'idle-resident-memory': underBudget('idle-resident-memory'),
    'resident-memory-after-proposals': underBudget('resident-memory-after-proposals'),
    'mcp-propose-latency': [
      ...underBudget('mcp-propose-latency'),
      performanceBudgets['mcp-propose-latency'].median * 10,
    ],
    'mcp-read-latency': underBudget('mcp-read-latency'),
  },
  failedCalls: [],
  acceptedProposals: performanceWorkload.proposals,
};

const statuses = (observation: PerformanceObservation) =>
  performanceResults(observation).map(({ id, status, detail }) => ({ id, status, detail }));

const answer = (call: McpToolCall, isError: boolean, structuredContent: unknown) =>
  ({
    ...call,
    isError,
    structuredContent,
    text: '',
    textBytes: 0,
  }) satisfies McpToolCallEvidence;

const recordingSession = (answers: readonly ((call: McpToolCall) => McpToolCallEvidence)[]) => {
  const starts: number[] = [];
  let next = 0;
  return {
    starts,
    session: {
      callTool: async (call: McpToolCall) => {
        starts.push(performance.now());
        const reply = answers[next];
        next += 1;
        if (reply === undefined) throw new Error('the test session has no answer left');
        return reply(call);
      },
    },
  };
};

const readCall = { name: 'stendar_query', arguments: { kind: 'action.read' } };
const succeeded = z.object({ outcome: z.literal('succeeded') });

describe('performance-budgets scenario', () => {
  it('runs only in the performance run, never in the end-state run, and passes the runner declaration rules', () => {
    expect(performanceScenarios.some((scenario) => productionScenarios.includes(scenario))).toBe(
      false,
    );
    expect(scenarioDeclarationFailures(performanceScenarios)).toEqual([]);
  });

  it('reports the median, the 95th percentile and the range of the samples, and compares the median with the budget', () => {
    const budget = performanceBudgets['mcp-read-latency'].median;
    const samples = [budget + 3, budget - 3, budget + 1, budget - 2];

    expect(measure('mcp-read-latency', samples)).toEqual({
      id: 'mcp-read-latency',
      unit: 'ms',
      samples,
      median: budget - 0.5,
      p95: budget + 3,
      min: budget - 3,
      max: budget + 3,
      budget,
      withinBudget: true,
    });
    expect(measure('mcp-read-latency', [budget + 1, budget + 2]).withinBudget).toBe(false);
  });

  it('passes every invariant, in declaration order, when every call succeeded and every median is inside its budget, even with one slow outlier', () => {
    expect(statuses(withinBudget)).toEqual(
      performanceInvariants.map((id) => ({ id, status: 'passed', detail: undefined })),
    );
  });

  it('fails only the budget whose median is over it, naming the median and the budget', () => {
    const results = statuses({
      ...withinBudget,
      samples: { ...withinBudget.samples, 'mcp-propose-latency': [1, 501.25, 502] },
    });

    expect(results.filter(({ status }) => status === 'failed')).toEqual([
      {
        id: 'performance-mcp-propose-latency-within-budget',
        status: 'failed',
        detail: `median 501.3 ms exceeds the budget of ${String(performanceBudgets['mcp-propose-latency'].median)}.0 ms`,
      },
    ]);
  });

  it('fails the calls invariant for a refused call or a missing proposal, and fails a measurement that has no sample', () => {
    const results = statuses({
      ...withinBudget,
      samples: { ...withinBudget.samples, 'mcp-read-latency': [] },
      failedCalls: ['stendar_plan_propose was rejected with RATE_LIMITED (3 times)'],
      acceptedProposals: 997,
    });

    expect(results.filter(({ status }) => status === 'failed')).toEqual([
      {
        id: 'performance-calls-succeeded',
        status: 'failed',
        detail: `stendar_plan_propose was rejected with RATE_LIMITED (3 times); 997 of ${String(performanceWorkload.proposals)} proposals were accepted`,
      },
      {
        id: 'performance-mcp-read-latency-within-budget',
        status: 'failed',
        detail: 'the run stopped before this measurement had a sample',
      },
    ]);
  });

  it('prints one table row per measurement with its unit, median, 95th percentile, range, budget and sample count', () => {
    expect(performanceTable([measure('idle-resident-memory', [150, 151, 152])])).toBe(
      [
        '| Measurement | Median | p95 | Range | Budget (median) | Samples |',
        '| --- | --- | --- | --- | --- | --- |',
        `| idle-resident-memory | 151.0 MiB | 152.0 MiB | 150.0 to 152.0 MiB | ${String(performanceBudgets['idle-resident-memory'].median)}.0 MiB | 3 |`,
        '',
      ].join('\n'),
    );
  });
});

describe('paced MCP session of the performance run', () => {
  it('starts each call at least the workload spacing after the previous one, even when a call takes a fraction of a millisecond, so the daemon rate limit refuses none of them', async () => {
    const recorded = recordingSession(
      Array.from({ length: 4 }, () => (call: McpToolCall) => {
        vi.advanceTimersByTime(0.3);
        return answer(call, false, { outcome: 'succeeded' });
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const session = pacedSession(recorded.session);
      const calls = (async () => {
        for (let index = 0; index < 4; index += 1) await session.call(readCall, succeeded);
      })();
      await vi.runAllTimersAsync();
      await calls;
    } finally {
      vi.useRealTimers();
    }

    const gaps = recorded.starts
      .slice(1)
      .map((start, index) => start - (recorded.starts[index] ?? 0));
    expect(gaps).toHaveLength(3);
    expect(gaps.every((gap) => gap >= performanceWorkload.callSpacingMilliseconds)).toBe(true);
  });

  it('counts each failure by its kind: a rejection by its error code, any other unexpected answer as no expected result', async () => {
    const rejected = (call: McpToolCall) =>
      answer(call, false, { outcome: 'rejected', error: { code: 'RATE_LIMITED' } });
    const recorded = recordingSession([
      rejected,
      rejected,
      (call) => answer(call, true, null),
      (call) => answer(call, false, { outcome: 'succeeded' }),
    ]);
    const session = pacedSession(recorded.session);
    const kinds = [];
    for (let index = 0; index < 4; index += 1) {
      kinds.push((await session.call(readCall, succeeded)).kind);
    }

    expect(kinds).toEqual(['failed', 'failed', 'failed', 'answered']);
    expect(session.failureList()).toEqual([
      'stendar_query was rejected with RATE_LIMITED (2 times)',
      'stendar_query returned no expected result',
    ]);
  });

  it('times a read only when it returns the action it asked for, and counts a read of another action as a failure', async () => {
    const readOf = (actionId: string) => (call: McpToolCall) =>
      answer(call, false, { outcome: 'succeeded', result: { action: { id: actionId } } });
    const session = pacedSession(
      recordingSession([readOf('action-1'), readOf('action-2')]).session,
    );

    expect((await readOnce(session, 'action-1')).kind).toBe('answered');
    expect((await readOnce(session, 'action-1')).kind).toBe('failed');
    expect(session.failureList()).toEqual(['action.read returned another action']);
  });
});
