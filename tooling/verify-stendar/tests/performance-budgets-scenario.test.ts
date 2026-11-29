import { describe, expect, it } from 'vitest';

import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  measure,
  performanceBudgets,
  performanceBudgetsScenario,
  performanceInvariants,
  performanceResults,
  performanceTable,
  performanceWorkload,
  type PerformanceObservation,
} from '../src/scenarios/performance-budgets.js';
import { performanceScenarios, productionScenarios } from '../src/scenarios/registry.js';

const withinBudget: PerformanceObservation = {
  samples: {
    'daemon-launch-to-ready': [900, 1_000, 1_100],
    'idle-resident-memory': [150, 150, 151],
    'resident-memory-after-proposals': [300, 301, 302],
    'mcp-propose-latency': [10, 12, 14, 200],
    'mcp-read-latency': [8, 9, 10],
  },
  failedCalls: [],
  acceptedProposals: performanceWorkload.proposals,
};

const statuses = (observation: PerformanceObservation) =>
  performanceResults(observation).map(({ id, status, detail }) => ({ id, status, detail }));

describe('performance-budgets scenario', () => {
  it('runs only through the performance registry, on the verification entry, under the runner declaration rules', () => {
    expect(performanceScenarios).toEqual([performanceBudgetsScenario]);
    expect(productionScenarios).not.toContain(performanceBudgetsScenario);
    expect(performanceBudgetsScenario.daemon.kind).toBe('verification-entry');
    expect(scenarioDeclarationFailures(performanceScenarios)).toEqual([]);
  });

  it('reports the median, the 95th percentile and the range of the samples, and compares the median with the budget', () => {
    expect(measure('mcp-read-latency', [40, 10, 30, 20])).toEqual({
      id: 'mcp-read-latency',
      unit: 'ms',
      samples: [40, 10, 30, 20],
      median: 25,
      p95: 40,
      min: 10,
      max: 40,
      budget: performanceBudgets['mcp-read-latency'].median,
      withinBudget: true,
    });
  });

  it('passes every invariant, in declaration order, when every call succeeded and every median is inside its budget, even with one slow outlier', () => {
    expect(statuses(withinBudget)).toEqual(
      performanceInvariants.map((id) => ({ id, status: 'passed', detail: undefined })),
    );
  });

  it('fails only the budget whose median is over it, naming the median and the budget', () => {
    const budget = performanceBudgets['mcp-propose-latency'].median;
    const results = statuses({
      ...withinBudget,
      samples: { ...withinBudget.samples, 'mcp-propose-latency': [budget + 1, budget + 2, 1] },
    });

    expect(results.filter(({ status }) => status === 'failed')).toEqual([
      {
        id: 'performance-mcp-propose-latency-within-budget',
        status: 'failed',
        detail: `median ${(budget + 1).toFixed(1)} ms exceeds the budget of ${budget.toFixed(1)} ms`,
      },
    ]);
  });

  it('fails the calls invariant for a refused call or a missing proposal, and fails a measurement that has no sample', () => {
    const results = statuses({
      ...withinBudget,
      samples: { ...withinBudget.samples, 'mcp-read-latency': [] },
      failedCalls: ['stendar_plan_propose was rejected with RATE_LIMITED'],
      acceptedProposals: performanceWorkload.proposals - 1,
    });

    expect(results.filter(({ status }) => status === 'failed')).toEqual([
      {
        id: 'performance-calls-succeeded',
        status: 'failed',
        detail: `stendar_plan_propose was rejected with RATE_LIMITED; ${performanceWorkload.proposals - 1} of ${performanceWorkload.proposals} proposals were accepted`,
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
        `| idle-resident-memory | 151.0 MiB | 152.0 MiB | 150.0 to 152.0 MiB | ${performanceBudgets['idle-resident-memory'].median.toFixed(1)} MiB | 3 |`,
        '',
      ].join('\n'),
    );
  });
});
