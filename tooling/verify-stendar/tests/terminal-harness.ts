import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Schema } from 'effect';

import { driveMcpStdio, runVerifier, type ScenarioModule } from '../dist/index.js';
import { inheritedProcessEnvironment } from '../dist/process-environment.js';

const harnessInput = Schema.Struct({
  root: Schema.String,
  evidenceRoot: Schema.optionalKey(Schema.String),
  scratchRoot: Schema.optionalKey(Schema.String),
  releaseScratch: Schema.optionalKey(Schema.Boolean),
  context: Schema.optionalKey(Schema.Literals(['local', 'ci'])),
  os: Schema.optionalKey(Schema.String),
  daemonEntry: Schema.optionalKey(Schema.String),
  verificationDaemonEntry: Schema.optionalKey(Schema.String),
  cliEntry: Schema.optionalKey(Schema.String),
  daemonEnvironment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  startupTimeoutMs: Schema.optionalKey(Schema.Number),
  startupIntervalMs: Schema.optionalKey(Schema.Number),
  shutdownTimeoutMs: Schema.optionalKey(Schema.Number),
  suppressMarker: Schema.optionalKey(Schema.Boolean),
});

const input = Schema.decodeUnknownSync(harnessInput, { onExcessProperty: 'preserve' })(
  JSON.parse(process.env.STENDAR_VERIFY_HARNESS_INPUT ?? '{}'),
);
const resultPath = process.env.STENDAR_VERIFY_HARNESS_RESULT ?? '';
const fakeMcp = join(import.meta.dirname, 'fake-mcp-stdio.ts');
const terminalProbe = `
const { closeSync, openSync } = require('node:fs');
try {
  closeSync(openSync('/dev/tty', 'r+'));
  process.stdout.write('opened');
} catch (error) {
  process.stdout.write(error.code ?? 'unknown');
}
`;

function controllingTerminal(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[4]);
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function runnerTerminal(): unknown {
  try {
    closeSync(openSync('/dev/tty', 'r+'));
    return 'opened';
  } catch (error) {
    return errorCode(error) ?? 'unknown';
  }
}

const detached: ScenarioModule = {
  name: 'detached',
  invariantIds: ['detached-probed'],
  prerequisites: [],
  entrypoints: ['fake-daemon'],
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
      const command = await context.runProduct(process.execPath, ['-e', terminalProbe]);
      const mcpEnvironment = {
        ...inheritedProcessEnvironment(),
        STENDAR_VERIFY_MCP_BINDING: 'bound',
      };
      const mcp = await driveMcpStdio({
        command: process.execPath,
        args: [fakeMcp],
        cwd: context.root,
        env: mcpEnvironment,
        protocol: '2025-06-18',
        outputPath: join(context.evidenceRoot, 'mcp-session.json'),
        stderrPath: join(context.evidenceRoot, 'mcp-stderr.log'),
        signal: context.signal,
      });
      const capabilities: unknown = JSON.parse(mcp.capabilities.text);
      writeFileSync(
        resultPath,
        JSON.stringify({
          runner: runnerTerminal(),
          command: command.stdout,
          daemonTerminal: controllingTerminal(context.daemonPid),
          mcp: capabilities,
          mcpEnvironmentGiven: Object.keys(mcpEnvironment).sort(),
        }),
      );
      return [{ id: 'detached-probed', status: 'passed' }];
    },
  },
};

const result = await runVerifier({ ...input, scenarios: [detached] });
process.exitCode = result.exitCode;
