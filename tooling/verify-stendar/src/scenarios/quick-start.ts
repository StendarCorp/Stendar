import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { delay } from '../bounded-io.js';
import type { ProductCommandResult } from '../product-command.js';
import { failed, fileText, parsedJson, passed, verdict } from '../scenario-support.js';
import { releaseStamp, resultField } from './release-install.js';
import type { TerminalResult, TerminalStep } from '../terminal-driver.js';
import type {
  InstalledRelease,
  InvariantResult,
  ScenarioContext,
  ScenarioModule,
} from '../types.js';

const systemPath = '/usr/bin:/bin';
const clockRetryDeadlineMs = 300_000;
const clockRetryPauseMs = 5_000;

const artifacts = {
  install: 'quick-start-01-install.json',
  path: 'quick-start-02-path.json',
  setup: 'quick-start-03-setup.json',
  daemon: 'quick-start-04-daemon.json',
  mcp: 'quick-start-05-mcp-setup.json',
  doctor: 'quick-start-06-doctor.json',
} as const;

const setupPrompts = {
  route: 'Route otherwise unmatched approvals to this human? [global/decline] ',
  recoveryCodes: 'Create recovery codes? [create/decline] ',
  unlock: 'Unlock passphrase: ',
  confirmUnlock: 'Confirm unlock passphrase: ',
  login: 'Login passphrase: ',
  confirmLogin: 'Confirm login passphrase: ',
} as const;

interface QuickStartHome {
  readonly home: string;
  readonly downloads: string;
  readonly bin: string;
  readonly config: string;
  readonly state: string;
  readonly clients: string;
  readonly claudeCalls: string;
}

interface Secrets {
  readonly login: string;
  readonly unlock: string;
}

interface Walk {
  readonly context: ScenarioContext;
  readonly release: InstalledRelease;
  readonly layout: QuickStartHome;
  readonly version: string;
  readonly secrets: Secrets;
  readonly printed: string[];
}

const standInClaude = (calls: string): string =>
  [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> '${calls}'`,
    'test "$2" = add || exit 1',
    `printf '{"mcpServers":{"%s":{"type":"stdio","command":"%s","args":["%s","%s"],"env":{}}}}\\n' "$5" "$7" "$8" "$9" > "$HOME/.claude.json"`,
    '',
  ].join('\n');

const freshQuickStartHome = (context: ScenarioContext): QuickStartHome => {
  const home = join(context.scratchRoot, 'quick-start-home');
  const clients = join(context.scratchRoot, 'quick-start-clients');
  rmSync(home, { recursive: true, force: true });
  rmSync(clients, { recursive: true, force: true });
  mkdirSync(join(home, 'Downloads'), { recursive: true, mode: 0o700 });
  mkdirSync(clients, { mode: 0o700 });
  const claudeCalls = join(clients, 'claude-calls.log');
  writeFileSync(join(clients, 'claude'), standInClaude(claudeCalls), { mode: 0o755 });
  return {
    home,
    downloads: join(home, 'Downloads'),
    bin: join(home, '.local', 'bin'),
    config: join(home, '.config', 'stendar'),
    state: join(home, '.local', 'state', 'stendar'),
    clients,
    claudeCalls,
  };
};

type CommandOutput = Awaited<ReturnType<ScenarioContext['runProduct']>>;

const commandRecord = (result: ProductCommandResult) => ({
  status: result.status,
  stdout: result.stdout,
  stderr: result.stderr,
});

const terminalRecord = (result: TerminalResult) => ({
  status: result.status,
  stdout: result.stdout,
  transcript: result.transcript,
});

const userEnvironment = ({ layout }: Walk): Readonly<Record<string, string>> => ({
  HOME: layout.home,
  PATH: `${layout.bin}:${layout.clients}:${systemPath}`,
});

const runCommand = async (
  walk: Walk,
  command: string,
  args: readonly string[],
): Promise<CommandOutput> => {
  const result = await walk.context.runProduct(command, args, userEnvironment(walk));
  walk.printed.push(result.stdout, result.stderr);
  return result;
};

const runPrompted = async (
  walk: Walk,
  args: readonly string[],
  steps: readonly TerminalStep[],
): Promise<TerminalResult> => {
  const result = await walk.context.runTerminal({
    command: 'stendar',
    args,
    environment: userEnvironment(walk),
    steps,
  });
  walk.printed.push(result.stdout);
  return result;
};

const clockUncertainCode = 'CLOCK_UNCERTAIN';

const clockUncertain = (outcome: TerminalResult | Error): boolean =>
  outcome instanceof Error
    ? outcome.message.includes(clockUncertainCode)
    : resultField(outcome.stdout, 'code') === clockUncertainCode;

const retryWhileClockUncertain = async (
  context: ScenarioContext,
  run: () => Promise<TerminalResult>,
): Promise<TerminalResult> => {
  const deadline = Date.now() + clockRetryDeadlineMs;
  const attempt = (): Promise<TerminalResult | Error> =>
    run().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  let outcome = await attempt();
  while (clockUncertain(outcome) && Date.now() < deadline && !context.signal.aborted) {
    await delay(clockRetryPauseMs, context.signal);
    context.signal.throwIfAborted();
    outcome = await attempt();
  }
  if (outcome instanceof Error) throw outcome;
  return outcome;
};

const quickStartInvariants = [
  'quick-start-install',
  'quick-start-path',
  'quick-start-setup',
  'quick-start-daemon-restart',
  'quick-start-mcp-setup',
  'quick-start-doctor',
  'quick-start-secrets-unprinted',
] as const;

type QuickStartInvariant = (typeof quickStartInvariants)[number];

interface Step {
  readonly id: QuickStartInvariant;
  readonly run: (walk: Walk) => Promise<InvariantResult>;
}

const installStep: Step = {
  id: 'quick-start-install',
  run: async (walk) => {
    const { context, release, layout, version } = walk;
    const unpacked = join(layout.downloads, `stendar-${version}`);
    cpSync(release.root, unpacked, { recursive: true, verbatimSymlinks: true });
    const install = await context.runProductWithInput({
      command: join(unpacked, 'bin', 'stendar'),
      args: ['install'],
      environment: { HOME: layout.home, PATH: systemPath },
    });
    walk.printed.push(install.stdout, install.stderr);
    context.writeEvidence(artifacts.install, JSON.stringify(commandRecord(install)));
    rmSync(unpacked, { recursive: true, force: true });
    return verdict(installStep.id, [
      ...(install.status === 0 ? [] : [`stendar install exited ${String(install.status)}`]),
      ...(resultField(install.stdout, 'kind') === 'installed'
        ? []
        : ['install reported no installation']),
      ...(install.stderr.includes(`Add ${layout.bin} to PATH`)
        ? []
        : ['install did not say to add ~/.local/bin to PATH']),
    ]);
  },
};

const pathStep: Step = {
  id: 'quick-start-path',
  run: async (walk) => {
    const found = await runCommand(walk, '/bin/sh', ['-c', 'command -v stendar']);
    const printed = await runCommand(walk, 'stendar', ['--version']);
    walk.context.writeEvidence(
      artifacts.path,
      JSON.stringify({ commandV: found, version: printed }),
    );
    return verdict(pathStep.id, [
      ...(found.status === 0 && found.stdout.trim() === join(walk.layout.bin, 'stendar')
        ? []
        : [`command -v stendar printed ${found.stdout.trim()}`]),
      ...(printed.status === 0 && printed.stdout.startsWith(`${walk.version} (commit `)
        ? []
        : [`stendar --version printed ${printed.stdout.trim()}`]),
    ]);
  },
};

const loginStep = (walk: Walk): readonly TerminalStep[] => [
  { prompt: setupPrompts.login, input: walk.secrets.login, secret: true },
];

const askedAgainReasons = [
  'Choose one of global or decline.',
  'The unlock passphrase entries did not match.',
] as const;

const setupStep: Step = {
  id: 'quick-start-setup',
  run: async (walk) => {
    const { unlock, login } = walk.secrets;
    const setup = await runPrompted(
      walk,
      ['setup'],
      [
        { prompt: setupPrompts.route, input: 'yes', secret: false },
        { prompt: setupPrompts.route, input: 'global', secret: false },
        { prompt: setupPrompts.recoveryCodes, input: 'decline', secret: false },
        { prompt: setupPrompts.unlock, input: unlock, secret: true },
        { prompt: setupPrompts.confirmUnlock, input: login, secret: true },
        { prompt: setupPrompts.unlock, input: unlock, secret: true },
        { prompt: setupPrompts.confirmUnlock, input: unlock, secret: true },
        { prompt: setupPrompts.login, input: login, secret: true },
        { prompt: setupPrompts.confirmLogin, input: login, secret: true },
      ],
    );
    const status = await runCommand(walk, 'stendar', ['daemon', 'status']);
    walk.context.writeEvidence(
      artifacts.setup,
      JSON.stringify({ setup: terminalRecord(setup), status }),
    );
    return verdict(setupStep.id, [
      ...(setup.status === 0 ? [] : [`stendar setup exited ${String(setup.status)}`]),
      ...(resultField(setup.stdout, 'kind') === 'enrolled' ? [] : ['setup reported no enrollment']),
      ...askedAgainReasons
        .filter((reason) => !setup.transcript.includes(reason))
        .map((reason) => `setup did not say "${reason}" before it asked again`),
      ...(resultField(status.stdout, 'runState') === 'running'
        ? []
        : ['stendar daemon status did not report a running daemon after setup']),
    ]);
  },
};

const daemonStep: Step = {
  id: 'quick-start-daemon-restart',
  run: async (walk) => {
    const stop = await runCommand(walk, 'stendar', ['daemon', 'stop']);
    const start = await runPrompted(
      walk,
      ['daemon', 'start'],
      [{ prompt: setupPrompts.unlock, input: walk.secrets.unlock, secret: true }],
    );
    const status = await runCommand(walk, 'stendar', ['daemon', 'status']);
    walk.context.writeEvidence(
      artifacts.daemon,
      JSON.stringify({ stop, start: terminalRecord(start), status }),
    );
    return verdict(daemonStep.id, [
      ...(stop.status === 0 ? [] : [`stendar daemon stop exited ${String(stop.status)}`]),
      ...(start.status === 0 && resultField(start.stdout, 'kind') === 'started'
        ? []
        : [`stendar daemon start exited ${String(start.status)}`]),
      ...(resultField(status.stdout, 'runState') === 'running'
        ? []
        : ['stendar daemon status did not report a running daemon after the start']),
    ]);
  },
};

const fieldValues = (stdout: string, field: string, key: string): readonly unknown[] => {
  const values = resultField(stdout, field);
  return Array.isArray(values)
    ? values.map((value: unknown): unknown =>
        typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined,
      )
    : [];
};

const mcpStep: Step = {
  id: 'quick-start-mcp-setup',
  run: async (walk) => {
    const { layout } = walk;
    const setup = await retryWhileClockUncertain(walk.context, () =>
      runPrompted(walk, ['mcp', 'setup', 'claude-code'], loginStep(walk)),
    );
    const claudeCalls = fileText(layout.claudeCalls);
    const claudeJson = fileText(join(layout.home, '.claude.json'));
    walk.context.writeEvidence(
      artifacts.mcp,
      JSON.stringify({ setup: terminalRecord(setup), claudeCalls, claudeJson }),
    );
    const file = join(layout.config, 'agent-credentials', 'claude-code.credential');
    const mode = existsSync(file) ? lstatSync(file).mode & 0o777 : undefined;
    const server = {
      command: join(layout.bin, 'stendar-mcp-stdio'),
      args: ['--credential', 'claude-code'],
    };
    const addWords = [
      'mcp',
      'add',
      '--scope',
      'user',
      'stendar',
      '--',
      server.command,
      ...server.args,
    ];
    const clientConfig = resultField(setup.stdout, 'clientConfig');
    return verdict(mcpStep.id, [
      ...(setup.status === 0 && resultField(setup.stdout, 'kind') === 'mcp-client-set-up'
        ? []
        : [`stendar mcp setup claude-code exited ${String(setup.status)}`]),
      ...(mode === 0o600 ? [] : [`the credential file mode is ${String(mode?.toString(8))}`]),
      ...(isDeepStrictEqual(clientConfig, {
        kind: 'written',
        change: 'added',
        via: { kind: 'client-command', program: join(layout.clients, 'claude') },
      })
        ? []
        : [`setup reported clientConfig ${JSON.stringify(clientConfig)}`]),
      ...(claudeCalls === `${addWords.join('\n')}\n`
        ? []
        : [`setup ran claude with ${JSON.stringify(claudeCalls)}, not one claude mcp add`]),
      ...(isDeepStrictEqual(parsedJson(claudeJson), {
        mcpServers: { stendar: { type: 'stdio', ...server, env: {} } },
      })
        ? []
        : [`~/.claude.json holds ${String(claudeJson)}, not the stendar entry`]),
    ]);
  },
};

const doctorStep: Step = {
  id: 'quick-start-doctor',
  run: async (walk) => {
    const doctor = await retryWhileClockUncertain(walk.context, () =>
      runPrompted(walk, ['doctor'], loginStep(walk)),
    );
    walk.context.writeEvidence(artifacts.doctor, JSON.stringify(terminalRecord(doctor)));
    const causes = fieldValues(doctor.stdout, 'parts', 'cause');
    return verdict(doctorStep.id, [
      ...(doctor.status === 0 ? [] : [`stendar doctor exited ${String(doctor.status)}`]),
      ...['running', 'enrolled', 'clock_trusted']
        .filter((cause) => !causes.includes(cause))
        .map((cause) => `doctor reported no ${cause} part`),
    ]);
  },
};

const steps: readonly Step[] = [installStep, pathStep, setupStep, daemonStep, mcpStep, doctorStep];

const secretsUnprinted: QuickStartInvariant = 'quick-start-secrets-unprinted';

const walkThrough = async (
  context: ScenarioContext,
  release: InstalledRelease,
  layout: QuickStartHome,
): Promise<readonly InvariantResult[]> => {
  const walk: Walk = {
    context,
    release,
    layout,
    version: releaseStamp(release, layout.home).version,
    secrets: {
      login: `quick start login ${randomBytes(18).toString('base64url')}`,
      unlock: `quick start unlock ${randomBytes(18).toString('base64url')}`,
    },
    printed: [],
  };
  context.rememberSecret(walk.secrets.login);
  context.rememberSecret(walk.secrets.unlock);
  const results: InvariantResult[] = [];
  try {
    for (const step of steps) {
      const result = await step
        .run(walk)
        .catch((error: unknown) =>
          failed(step.id, error instanceof Error ? error.message : String(error)),
        );
      results.push(result);
      if (result.status === 'failed') break;
    }
  } finally {
    await runCommand(walk, 'stendar', ['daemon', 'stop']);
  }
  const logs = ['daemon-stderr.log', 'runtime.log']
    .map((name) => join(layout.state, name))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'));
  const { login, unlock } = walk.secrets;
  results.push(
    [...walk.printed, ...logs].some((text) => text.includes(login) || text.includes(unlock))
      ? failed(secretsUnprinted, 'an output or log carried a passphrase')
      : passed(secretsUnprinted),
  );
  return results;
};

const notReached = (detail: string): InvariantResult[] =>
  quickStartInvariants.map((id) => failed(id, detail));

const mutation = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const release = context.installedRelease;
  if (release === undefined) return notReached('the run named no installed release');
  const layout = freshQuickStartHome(context);
  try {
    const results = await walkThrough(context, release, layout);
    const reached = new Set(results.map((result) => result.id));
    return [
      ...results,
      ...quickStartInvariants
        .filter((id) => !reached.has(id))
        .map((id) => failed(id, 'an earlier step stopped the walkthrough')),
    ];
  } finally {
    rmSync(layout.home, { recursive: true, force: true });
    rmSync(layout.clients, { recursive: true, force: true });
  }
};

export const quickStartScenario: ScenarioModule = {
  name: 'quick-start',
  invariantIds: quickStartInvariants,
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'installed',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: { mutation },
};
