import { Schema } from 'effect';
import { addAbortListener } from 'node:events';
import { writeFileSync } from 'node:fs';

import { runUntilTermination } from '@stendar/control/resources/termination';

import { openMcpStdioSession } from '../dist/mcp-stdio-client.js';
import { openFakeCoinbaseWorld } from '../dist/fake-coinbase/world.js';
import {
  productionScenarios,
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

const front = process.env.STENDAR_VERIFY_HARNESS_FRONT;
const helpers = process.env.STENDAR_VERIFY_HARNESS_HELPERS;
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
      if (front !== undefined) return [{ id: 'hold-steady', status: 'passed' }];
      const driver = process.env.STENDAR_VERIFY_HARNESS_DRIVER;
      if (driver) {
        const args = [
          '-e',
          [
            "const fs=require('node:fs')",
            'const release=()=>{clearTimeout(limit);process.stdin.destroy()}',
            'const finish=()=>setTimeout(release,1100)',
            "process.on('SIGTERM',finish).on('SIGHUP',finish)",
            "process.stdin.on('end',finish).resume()",
            'const limit=setTimeout(()=>{process.exitCode=1;release()},25000)',
            "fs.writeFileSync(process.argv[1]+'.parent',String(process.ppid))",
            'fs.writeFileSync(process.argv[1],String(process.pid))',
          ].join(';'),
          readyFile,
        ];
        if (driver === 'terminal') {
          await context.runTerminal({ command: process.execPath, args, steps: [] });
        } else {
          const session = await openMcpStdioSession({
            command: process.execPath,
            args,
            cwd: context.root,
            env: {},
            protocol: '2025-06-18',
            stderrPath: readyFile + '.stderr',
            signal: context.signal,
          });
          await session.close();
        }
        throw new Error('the child finished before cancellation');
      }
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
    const mounts = productionScenarios.filter(
      ({ daemon }) => daemon.kind === 'production-entry-fake-coinbase',
    );
    const result =
      front === undefined
        ? await runVerifier({ ...input, signal, scenarios: [hold] })
        : await runVerifier(
            { ...input, signal, requiredEndStates: [], scenarios: [hold, ...mounts] },
            {
              capability: () => ({ kind: 'available', elevate: [] }),
              open: async (options) => {
                const world = { ...options, programPath: front, port: 0 };
                if (helpers === undefined) return openFakeCoinbaseWorld(world);
                process.env.PATH = `${helpers}:${process.env.PATH ?? ''}`;
                if (!options.cleanupSignal) throw new Error('missing cleanup deadline');
                const deadline = new AbortController();
                using _stopping = addAbortListener(options.signal, () => {
                  setTimeout(() => deadline.abort(), 1_000).unref();
                });
                return await openFakeCoinbaseWorld({
                  ...world,
                  stopDeadlineMilliseconds: 2_000,
                  cleanupSignal: AbortSignal.any([options.cleanupSignal, deadline.signal]),
                });
              },
              launch: () => {
                throw new Error('stalled front cannot launch a daemon');
              },
            },
          );
    process.stdout.write(
      `${JSON.stringify({ exitCode: result.exitCode, refusedSignals: result.refusedSignals })}\n`,
    );
    return result.exitCode;
  },
  { longerCleanupMilliseconds: verifierCleanupLimitMilliseconds },
);
