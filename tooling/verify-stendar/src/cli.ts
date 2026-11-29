#!/usr/bin/env node
import { runUntilTermination } from '@stendar/control/resources/termination';
import { parseCliArguments } from './cli-arguments.js';
import { requiredEndStates } from './required-end-states.js';
import { runVerifier, verifierCleanupLimitMilliseconds } from './runner.js';
import { performanceWorkload } from './scenarios/performance-budgets.js';
import { performanceScenarios } from './scenarios/registry.js';

const parsed = parseCliArguments(process.argv.slice(2), process.stderr);
if (parsed.kind === 'usage-error') {
  process.exitCode = 1;
  process.exit();
}

const root = process.cwd();
await runUntilTermination(
  async (signal) => {
    const measuringPerformance = parsed.kind === 'performance';
    const result = await runVerifier({
      root,
      ...(measuringPerformance
        ? {
            scenarios: performanceScenarios,
            startupIntervalMs: performanceWorkload.readyPollMilliseconds,
          }
        : {
            scenarioNames: parsed.scenarioNames,
            requiredEndStates: parsed.gate ? requiredEndStates : undefined,
          }),
      evidenceRoot: process.env.STENDAR_VERIFY_EVIDENCE_ROOT,
      scratchRoot: process.env.STENDAR_VERIFY_SCRATCH,
      releaseScratch: process.env.STENDAR_VERIFY_RELEASE_SCRATCH !== '0',
      suppressMarker: process.env.STENDAR_VERIFY_SUPPRESS_MARKER === '1',
      build: process.env.STENDAR_VERIFY_BUILD === 'installed' ? 'installed' : 'workspace',
      installedBin: process.env.STENDAR_VERIFY_INSTALLED_BIN,
      signal,
    });
    return result.exitCode;
  },
  { longerCleanupMilliseconds: verifierCleanupLimitMilliseconds },
);
