import { Schema } from 'effect';
import { writeFileSync } from 'node:fs';

import { runUntilTermination } from '@stendar/control/resources/termination';

import {
  runVerifier,
  verifierCleanupLimitMilliseconds,
  type ScenarioModule,
} from '../dist/index.js';

const harnessInput = Schema.Struct({ root: Schema.String });

const input = Schema.decodeUnknownSync(harnessInput, { onExcessProperty: 'preserve' })(
  JSON.parse(process.env.STENDAR_VERIFY_HARNESS_INPUT ?? '{}'),
);

const readyFile = process.env.STENDAR_VERIFY_HARNESS_READY;
if (readyFile === undefined) {
  throw new TypeError('STENDAR_VERIFY_HARNESS_READY must name the ready file');
}

const hold: ScenarioModule = {
  name: 'hold',
  invariantIds: ['hold-steady'],
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      writeFileSync(readyFile, `${context.daemonPid}\n`);
      if (process.env.STENDAR_VERIFY_HARNESS_RESTART === '1') await context.restartDaemon();
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          if (context.signal.aborted) {
            clearInterval(timer);
            resolve(undefined);
          }
        }, 20);
      });
      return [{ id: 'hold-steady', status: 'passed' }];
    },
  },
};

await runUntilTermination(
  async (signal) => {
    const result = await runVerifier({ ...input, signal, scenarios: [hold] });
    process.stdout.write(
      `${JSON.stringify({ exitCode: result.exitCode, refusedSignals: result.refusedSignals })}\n`,
    );
    return result.exitCode;
  },
  { longerCleanupMilliseconds: verifierCleanupLimitMilliseconds },
);
