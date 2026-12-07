import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { posixWords } from '@stendar/control/contracts/shell-words';
import { z } from 'zod';

import { forbiddenEvidenceMaterial } from '../evidence-redaction.js';
import { driveMcpStdio, type McpToolCallEvidence } from '../mcp-stdio-client.js';
import { inheritedProcessEnvironment } from '../process-environment.js';
import type { ProductCommandResult } from '../product-command.js';
import {
  failed,
  localRuntimeBindings,
  isUnparsed,
  unparsed,
  verdict,
} from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const client = 'claude-code';
const credentialName = 'claude-code';
const cardScope = 'actions:approve-on-card';
const statusReader = 'status-reader';
const statusScope = 'messaging:read';

const artifacts = {
  setup: 'mcp-setup-01-claude-code.json',
  session: 'mcp-setup-02-session.json',
  stderr: 'mcp-setup-03-stderr.log',
  statusReads: 'mcp-setup-04-agent-status-reads.json',
} as const;

export const mcpSetupInvariants = [
  'mcp-setup-owner-only-credential-file',
  'mcp-setup-printed-command-reaches-daemon',
  'mcp-setup-no-credential-secret',
  'mcp-setup-watched-card-scope',
  'mcp-setup-card-approvals-on-after-warning',
  'mcp-setup-agent-reads-status-only',
] as const;

const setupResultSchema = z.object({
  kind: z.literal('mcp-client-set-up'),
  credentialFile: z.string(),
  entries: z.array(z.object({ form: z.string(), format: z.string(), text: z.string() })),
});

const attendanceSchema = z.object({
  attendance: z.literal('watched'),
  scopes: z.array(z.string()).refine((scopes) => scopes.includes(cardScope)),
  offHostRoute: z.literal('not-checked'),
});

const cardApprovalsOnSchema = z.object({
  cardApprovals: z.object({
    state: z.literal('on'),
    approvals: z.object({
      kind: z.literal('on'),
      cap: z.object({ kind: z.literal('none') }),
      endsAt: z.null(),
    }),
  }),
});

const cardApprovalsWarning = `Warning: card approvals turn on for ${credentialName}. Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes, because no card cap applies, with no end time, until you turn card approvals off.`;
const cardApprovalsResult = `Card approvals for ${credentialName}: card approvals on, no agent cap, no end time.`;

const capabilitiesSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    principal: z.object({ principalId: z.string().min(1), principalKind: z.literal('agent') }),
  }),
});

const claudeAddPrefix = ['claude', 'mcp', 'add', '--scope', 'user', 'stendar', '--'];

export interface PrintedLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

const reportedSetup = (stdout: string): z.infer<typeof setupResultSchema> | typeof unparsed => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unparsed;
  }
  const result = setupResultSchema.safeParse(parsed);
  return result.success ? result.data : unparsed;
};

export const printedLinuxLaunch = (stdout: string): PrintedLaunch | undefined => {
  const reported = reportedSetup(stdout);
  if (isUnparsed(reported)) return undefined;
  const commands = reported.entries.filter(
    (entry) => entry.form === 'linux' && entry.format === 'command',
  );
  const split = commands.length === 1 ? posixWords(commands[0]?.text ?? '') : undefined;
  const words: readonly string[] = split?.kind === 'words' ? split.words : [];
  const [command, ...args] = words.slice(claudeAddPrefix.length);
  return words.length > claudeAddPrefix.length &&
    claudeAddPrefix.every((word, index) => words[index] === word) &&
    command !== undefined
    ? { command, args }
    : undefined;
};

type CommandOutcome = Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr'>;

interface AgentStatusReads {
  readonly unscopedStatus: CommandOutcome;
  readonly scopedSetup: CommandOutcome;
  readonly relayStatus: CommandOutcome;
  readonly messagingStatus: CommandOutcome;
  readonly relayDisable: CommandOutcome;
}

export interface McpSetupObservation {
  readonly setup: Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr'>;
  readonly expectedCredentialFile: string;
  readonly expectedLauncher: string;
  readonly credentialFile:
    | { readonly kind: 'absent' }
    | {
        readonly kind: 'present';
        readonly fileMode: number;
        readonly regularFile: boolean;
        readonly directoryMode: number;
        readonly secret: string;
      };
  readonly firstCall: McpToolCallEvidence | undefined;
  readonly statusReads: AgentStatusReads;
  readonly printed: readonly string[];
}

const fileFailures = (observed: McpSetupObservation): string[] => {
  const failures: string[] = [];
  if (observed.setup.status !== 0) {
    failures.push(`stendar mcp setup ${client} exited ${observed.setup.status ?? 'null'}`);
  }
  const reported = reportedSetup(observed.setup.stdout);
  if (isUnparsed(reported) || reported.credentialFile !== observed.expectedCredentialFile) {
    failures.push(`setup did not report ${observed.expectedCredentialFile} as the credential file`);
  }
  const file = observed.credentialFile;
  if (file.kind === 'absent') return [...failures, 'setup wrote no credential file'];
  if (!file.regularFile) failures.push('the credential path is not a regular file');
  if ((file.fileMode & 0o777) !== 0o600) {
    failures.push(`the credential file mode is ${(file.fileMode & 0o777).toString(8)}, not 600`);
  }
  if ((file.directoryMode & 0o777) !== 0o700) {
    failures.push(
      `the agent-credentials directory mode is ${(file.directoryMode & 0o777).toString(8)}, not 700`,
    );
  }
  if (!FORMATTED_CREDENTIAL_SECRET_PATTERN.test(file.secret)) {
    failures.push('the credential file holds no agent credential secret');
  }
  return failures;
};

const launchFailures = (observed: McpSetupObservation): string[] => {
  const launch = printedLinuxLaunch(observed.setup.stdout);
  if (launch === undefined) return ['setup printed no single Linux claude mcp add command'];
  const failures: string[] = [];
  if (launch.command !== observed.expectedLauncher) {
    failures.push(`the printed command starts ${launch.command}, not ${observed.expectedLauncher}`);
  }
  if (JSON.stringify(launch.args) !== JSON.stringify(['--credential', credentialName])) {
    failures.push(`the printed command passes ${JSON.stringify(launch.args)}`);
  }
  const call = observed.firstCall;
  if (call === undefined) return [...failures, 'the printed command made no tool call'];
  if (call.isError || !capabilitiesSchema.safeParse(call.structuredContent).success) {
    failures.push('the first stendar_capabilities call did not reach the daemon as the agent');
  }
  return failures;
};

const secretFailures = (observed: McpSetupObservation): string[] => {
  const secret = observed.credentialFile.kind === 'present' ? observed.credentialFile.secret : '';
  return observed.printed.flatMap((text, index) =>
    (secret.length > 0 && text.includes(secret)) || forbiddenEvidenceMaterial(text) !== undefined
      ? [`output ${index} carries credential material`]
      : [],
  );
};

const attendanceFailures = (observed: McpSetupObservation): string[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(observed.setup.stdout);
  } catch {
    return ['setup printed no JSON report'];
  }
  return attendanceSchema.safeParse(parsed).success
    ? []
    : [
        `setup on a same-user install did not report a watched client holding ${cardScope} with offHostRoute not-checked`,
      ];
};

const cardApprovalsFailures = (observed: McpSetupObservation): string[] => {
  const failures: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(observed.setup.stdout);
  } catch {
    return ['setup printed no JSON report'];
  }
  if (!cardApprovalsOnSchema.safeParse(parsed).success) {
    failures.push('setup did not report card approvals on with no agent cap and no end time');
  }
  const warned = observed.setup.stderr.indexOf(cardApprovalsWarning);
  const result = observed.setup.stderr.indexOf(cardApprovalsResult);
  if (warned === -1 || result === -1 || warned > result) {
    failures.push('setup did not print the card approvals warning before the setting it chose');
  }
  return failures;
};

const kindSchema = z.object({ kind: z.string() });

const printedKind = (stdout: string): string | typeof unparsed => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unparsed;
  }
  const result = kindSchema.safeParse(parsed);
  return result.success ? result.data.kind : unparsed;
};

const statusReadFailures = (reads: AgentStatusReads): string[] => {
  const failures: string[] = [];
  if (
    reads.unscopedStatus.status !== 2 ||
    !reads.unscopedStatus.stdout.includes(`lacks the scope ${statusScope}`)
  ) {
    failures.push(
      `relay status --credential ${credentialName} did not refuse a credential without ${statusScope}`,
    );
  }
  if (reads.scopedSetup.status !== 0) {
    failures.push(
      `stendar mcp setup --scope ${statusScope} exited ${reads.scopedSetup.status ?? 'null'}`,
    );
  }
  if (reads.relayStatus.status !== 0 || printedKind(reads.relayStatus.stdout) !== 'status') {
    failures.push(`relay status --credential ${statusReader} did not print the relay status`);
  }
  if (
    reads.messagingStatus.status !== 0 ||
    printedKind(reads.messagingStatus.stdout) !== 'channels'
  ) {
    failures.push(`messaging status --credential ${statusReader} did not print the channels`);
  }
  if (
    reads.relayDisable.status === 0 ||
    !`${reads.relayDisable.stdout}${reads.relayDisable.stderr}`.includes('unknown option')
  ) {
    failures.push(
      `relay disable --credential ${statusReader} was not refused as an unknown option`,
    );
  }
  return failures;
};

export const mcpSetupResults = (observed: McpSetupObservation): readonly InvariantResult[] => [
  verdict('mcp-setup-owner-only-credential-file', fileFailures(observed)),
  verdict('mcp-setup-printed-command-reaches-daemon', launchFailures(observed)),
  verdict('mcp-setup-no-credential-secret', secretFailures(observed)),
  verdict('mcp-setup-watched-card-scope', attendanceFailures(observed)),
  verdict('mcp-setup-card-approvals-on-after-warning', cardApprovalsFailures(observed)),
  verdict('mcp-setup-agent-reads-status-only', statusReadFailures(observed.statusReads)),
];

const notReached = (detail: string): readonly InvariantResult[] =>
  mcpSetupInvariants.map((id) => failed(id, detail));

const observedCredentialFile = (path: string): McpSetupObservation['credentialFile'] => {
  if (!existsSync(path)) return { kind: 'absent' };
  const stats = lstatSync(path);
  return {
    kind: 'present',
    fileMode: stats.mode,
    regularFile: stats.isFile(),
    directoryMode: lstatSync(dirname(path)).mode,
    secret: stats.isFile() ? readFileSync(path, 'utf8').replace(/\n$/u, '') : '',
  };
};

const mutation = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const release = context.installedRelease;
  if (release === undefined) return notReached('the run named no installed release');
  const home = dirname(dirname(release.bin));
  if (join(home, '.local', 'bin') !== release.bin) {
    return notReached(`${release.bin} is not the .local/bin directory of a home`);
  }
  const bindings = localRuntimeBindings({
    scratchRoot: context.scratchRoot,
    startupNonce: context.startupNonce,
  });
  const setup = await context.runProductWithInput({
    command: context.cli.command,
    args: [...context.cli.args, 'mcp', 'setup', client, '--automation'],
    environment: { ...bindings, HOME: home },
    input: `${context.passphrase}\n`,
  });
  const expectedCredentialFile = join(
    context.scratchRoot,
    'config',
    'agent-credentials',
    `${credentialName}.credential`,
  );
  const credentialFile = observedCredentialFile(expectedCredentialFile);
  if (credentialFile.kind === 'present') context.rememberSecret(credentialFile.secret);
  context.writeEvidence(
    artifacts.setup,
    JSON.stringify({ status: setup.status, stdout: setup.stdout, stderr: setup.stderr }),
  );
  const launch = printedLinuxLaunch(setup.stdout);
  const session =
    launch === undefined
      ? undefined
      : await driveMcpStdio({
          command: launch.command,
          args: launch.args,
          cwd: context.root,
          env: {
            ...inheritedProcessEnvironment(),
            HOME: home,
            STENDAR_LOCAL_RUNTIME_CONFIG_DIR: bindings.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
            STENDAR_LOCAL_RUNTIME_STATE_DIR: bindings.STENDAR_LOCAL_RUNTIME_STATE_DIR,
          },
          protocol: '2025-06-18',
          calls: [{ name: 'stendar_capabilities', arguments: {} }],
          outputPath: join(context.evidenceRoot, artifacts.session),
          stderrPath: join(context.evidenceRoot, artifacts.stderr),
          signal: context.signal,
        });
  const run = (args: readonly string[], input?: string) =>
    context.runProductWithInput({
      command: context.cli.command,
      args: [...context.cli.args, ...args],
      environment: { ...bindings, HOME: home },
      ...(input === undefined ? {} : { input }),
    });
  const unscopedStatus = await run(['relay', 'status', '--credential', credentialName]);
  const scopedSetup = await run(
    ['mcp', 'setup', client, '--name', statusReader, '--scope', statusScope, '--automation'],
    `${context.passphrase}\n`,
  );
  const readerFile = observedCredentialFile(
    join(context.scratchRoot, 'config', 'agent-credentials', `${statusReader}.credential`),
  );
  if (readerFile.kind === 'present') context.rememberSecret(readerFile.secret);
  const statusReads: AgentStatusReads = {
    unscopedStatus,
    scopedSetup,
    relayStatus: await run(['relay', 'status', '--credential', statusReader]),
    messagingStatus: await run(['messaging', 'status', '--credential', statusReader]),
    relayDisable: await run(['relay', 'disable', '--credential', statusReader]),
  };
  const statusOutputs = [
    statusReads.unscopedStatus,
    statusReads.scopedSetup,
    statusReads.relayStatus,
    statusReads.messagingStatus,
    statusReads.relayDisable,
  ].flatMap((result) => [result.stdout, result.stderr]);
  const outcome = (result: CommandOutcome): CommandOutcome => ({
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  context.writeEvidence(
    artifacts.statusReads,
    JSON.stringify({
      unscopedStatus: outcome(statusReads.unscopedStatus),
      scopedSetup: outcome(statusReads.scopedSetup),
      relayStatus: outcome(statusReads.relayStatus),
      messagingStatus: outcome(statusReads.messagingStatus),
      relayDisable: outcome(statusReads.relayDisable),
    }),
  );
  const evidence = [artifacts.session, artifacts.stderr]
    .map((name) => join(context.evidenceRoot, name))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'));
  return mcpSetupResults({
    setup,
    expectedCredentialFile,
    expectedLauncher: join(release.bin, 'stendar-mcp-stdio'),
    credentialFile,
    firstCall: session?.calls[0],
    statusReads,
    printed: [setup.stdout, setup.stderr, ...statusOutputs, ...evidence],
  });
};

export const mcpSetupScenario: ScenarioModule = {
  name: 'mcp-setup',
  invariantIds: mcpSetupInvariants,
  prerequisites: ['daemon-and-doctor'],
  entrypoints: ['bin/stendar', 'bin/stendar-mcp-stdio'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'installed',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: { mutation },
};
