import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join } from 'node:path';

import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { z } from 'zod';

import { forbiddenEvidenceMaterial } from '../evidence-redaction.js';
import { driveMcpStdio, type McpToolCallEvidence } from '../mcp-stdio-client.js';
import { inheritedProcessEnvironment } from '../process-environment.js';
import type { ProductCommandResult } from '../product-command.js';
import {
  failed,
  fileText,
  localRuntimeBindings,
  isUnparsed,
  parsedJson,
  unparsed,
  type Unparsed,
  verdict,
} from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const client = 'cursor';
const credentialName = 'cursor';
const cardScope = 'actions:approve-on-card';
const statusReader = 'status-reader';
const statusScope = 'messaging:read';

const artifacts = {
  setup: 'mcp-setup-01-cursor.json',
  session: 'mcp-setup-02-session.json',
  stderr: 'mcp-setup-03-stderr.log',
  statusReads: 'mcp-setup-04-agent-status-reads.json',
  cursor: 'mcp-setup-05-cursor-config.json',
} as const;

export const mcpSetupInvariants = [
  'mcp-setup-owner-only-credential-file',
  'mcp-setup-cursor-entry-written',
  'mcp-setup-written-entry-reaches-daemon',
  'mcp-setup-second-run-unchanged',
  'mcp-setup-no-credential-secret',
  'mcp-setup-watched-card-scope',
  'mcp-setup-card-approvals-on-after-warning',
  'mcp-setup-agent-reads-status-only',
] as const;

export const cursorSeed = {
  mcpServers: { 'other-server': { command: '/usr/bin/true', args: ['--keep'] } },
} as const;

const setupResultSchema = z.object({
  kind: z.literal('mcp-client-set-up'),
  credentialFile: z.string(),
  clientConfig: z.unknown(),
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

const unchangedSchema = z.object({ kind: z.literal('written'), change: z.literal('unchanged') });

const launchSchema = z.object({
  mcpServers: z.object({
    stendar: z.object({ command: z.string(), args: z.array(z.string()) }),
  }),
});

export interface WrittenLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

const reportedSetup = (stdout: string): z.infer<typeof setupResultSchema> | typeof unparsed => {
  const result = setupResultSchema.safeParse(parsedJson(stdout));
  return result.success ? result.data : unparsed;
};

export const writtenLaunch = (cursorFile: string | undefined): WrittenLaunch | Unparsed => {
  const parsed = launchSchema.safeParse(parsedJson(cursorFile));
  return parsed.success ? parsed.data.mcpServers.stendar : unparsed;
};

type CommandOutcome = Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr'>;

interface AgentStatusReads {
  readonly unscopedStatus: CommandOutcome;
  readonly scopedSetup: CommandOutcome;
  readonly relayStatus: CommandOutcome;
  readonly messagingStatus: CommandOutcome;
  readonly relayDisable: CommandOutcome;
}

interface CursorFiles {
  readonly file: string;
  readonly seeded: string;
  readonly afterSetup: string | undefined;
  readonly backup: string | undefined;
  readonly afterSecondSetup: string | undefined;
  readonly afterPrintOnly: string | undefined;
}

export interface McpSetupObservation {
  readonly setup: CommandOutcome;
  readonly secondSetup: CommandOutcome;
  readonly expectedCredentialFile: string;
  readonly expectedLauncher: string;
  readonly cursor: CursorFiles;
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

const clientConfigOf = (stdout: string): unknown => {
  const reported = reportedSetup(stdout);
  return isUnparsed(reported) ? unparsed : reported.clientConfig;
};

const cursorEntryFailures = (observed: McpSetupObservation): string[] => {
  const { cursor } = observed;
  const failures: string[] = [];
  const reported = clientConfigOf(observed.setup.stdout);
  const expectedReport = {
    kind: 'written',
    change: 'added',
    via: { kind: 'file', file: cursor.file, backup: `${cursor.file}.stendar-backup` },
  };
  if (!isDeepStrictEqual(reported, expectedReport)) {
    failures.push(`setup reported clientConfig ${JSON.stringify(reported)}`);
  }
  const written = parsedJson(cursor.afterSetup);
  const expectedFile = {
    mcpServers: {
      ...cursorSeed.mcpServers,
      stendar: { command: observed.expectedLauncher, args: ['--credential', credentialName] },
    },
  };
  if (!isDeepStrictEqual(written, expectedFile)) {
    failures.push(
      `${cursor.file} holds ${cursor.afterSetup ?? 'nothing'}, not the other server and the stendar entry for ${observed.expectedLauncher}`,
    );
  }
  if (cursor.backup !== cursor.seeded) {
    failures.push(`${cursor.file}.stendar-backup does not hold the file as it was before setup`);
  }
  return failures;
};

const launchFailures = (observed: McpSetupObservation): string[] => {
  const launch = writtenLaunch(observed.cursor.afterSetup);
  if (isUnparsed(launch)) return [`${observed.cursor.file} holds no stendar entry`];
  const failures: string[] = [];
  if (launch.command !== observed.expectedLauncher) {
    failures.push(`the written entry starts ${launch.command}, not ${observed.expectedLauncher}`);
  }
  if (!isDeepStrictEqual(launch.args, ['--credential', credentialName])) {
    failures.push(`the written entry passes ${JSON.stringify(launch.args)}`);
  }
  const call = observed.firstCall;
  if (call === undefined) return [...failures, 'the written entry made no tool call'];
  if (call.isError || !capabilitiesSchema.safeParse(call.structuredContent).success) {
    failures.push('the first stendar_capabilities call did not reach the daemon as the agent');
  }
  return failures;
};

const secondRunFailures = (observed: McpSetupObservation): string[] => {
  const { cursor } = observed;
  const failures: string[] = [];
  if (observed.secondSetup.status !== 0) {
    failures.push(
      `the second stendar mcp setup ${client} exited ${observed.secondSetup.status ?? 'null'}`,
    );
  }
  const reported = clientConfigOf(observed.secondSetup.stdout);
  if (!unchangedSchema.safeParse(reported).success) {
    failures.push(`the second setup reported clientConfig ${JSON.stringify(reported)}`);
  }
  if (cursor.afterSecondSetup !== cursor.afterSetup) {
    failures.push(`the second setup changed ${cursor.file}`);
  }
  const printOnly = clientConfigOf(observed.statusReads.scopedSetup.stdout);
  if (!isDeepStrictEqual(printOnly, { kind: 'printed', reason: 'print-only' })) {
    failures.push(`the --print-only setup reported clientConfig ${JSON.stringify(printOnly)}`);
  }
  if (cursor.afterPrintOnly !== cursor.afterSetup) {
    failures.push(`the --print-only setup changed ${cursor.file}`);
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

const attendanceFailures = (observed: McpSetupObservation): string[] =>
  attendanceSchema.safeParse(parsedJson(observed.setup.stdout)).success
    ? []
    : [
        `setup on a same-user install did not report a watched client holding ${cardScope} with offHostRoute not-checked`,
      ];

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
  const result = kindSchema.safeParse(parsedJson(stdout));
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
  verdict('mcp-setup-cursor-entry-written', cursorEntryFailures(observed)),
  verdict('mcp-setup-written-entry-reaches-daemon', launchFailures(observed)),
  verdict('mcp-setup-second-run-unchanged', secondRunFailures(observed)),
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

const sandboxHome = (scratchRoot: string, releaseBin: string) => {
  const home = join(scratchRoot, 'mcp-setup-home');
  rmSync(home, { recursive: true, force: true });
  mkdirSync(join(home, '.local', 'bin'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.cursor'), { mode: 0o700 });
  const launcher = join(home, '.local', 'bin', 'stendar-mcp-stdio');
  symlinkSync(join(releaseBin, 'stendar-mcp-stdio'), launcher);
  const cursorFile = join(home, '.cursor', 'mcp.json');
  const seeded = `${JSON.stringify(cursorSeed, null, 2)}\n`;
  writeFileSync(cursorFile, seeded, { mode: 0o600 });
  return { home, launcher, cursorFile, seeded };
};

const mutation = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const release = context.installedRelease;
  if (release === undefined) return notReached('the run named no installed release');
  const sandbox = sandboxHome(context.scratchRoot, release.bin);
  const bindings = localRuntimeBindings({
    scratchRoot: context.scratchRoot,
    startupNonce: context.startupNonce,
  });
  const run = (args: readonly string[], input?: string) =>
    context.runProductWithInput({
      command: context.cli.command,
      args: [...context.cli.args, ...args],
      environment: { ...bindings, HOME: sandbox.home },
      ...(input === undefined ? {} : { input }),
    });
  const setup = await run(['mcp', 'setup', client, '--automation'], `${context.passphrase}\n`);
  const afterSetup = fileText(sandbox.cursorFile);
  const backup = fileText(`${sandbox.cursorFile}.stendar-backup`);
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
  const launch = writtenLaunch(afterSetup);
  const session = isUnparsed(launch)
    ? undefined
    : await driveMcpStdio({
        command: launch.command,
        args: launch.args,
        cwd: context.root,
        env: {
          ...inheritedProcessEnvironment(),
          HOME: sandbox.home,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: bindings.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: bindings.STENDAR_LOCAL_RUNTIME_STATE_DIR,
        },
        protocol: '2025-06-18',
        calls: [{ name: 'stendar_capabilities', arguments: {} }],
        outputPath: join(context.evidenceRoot, artifacts.session),
        stderrPath: join(context.evidenceRoot, artifacts.stderr),
        signal: context.signal,
      });
  const secondSetup = await run(
    ['mcp', 'setup', client, '--automation'],
    `${context.passphrase}\n`,
  );
  const afterSecondSetup = fileText(sandbox.cursorFile);
  const secondFile = observedCredentialFile(expectedCredentialFile);
  if (secondFile.kind === 'present') context.rememberSecret(secondFile.secret);
  const unscopedStatus = await run(['relay', 'status', '--credential', credentialName]);
  const scopedSetup = await run(
    [
      'mcp',
      'setup',
      client,
      '--name',
      statusReader,
      '--scope',
      statusScope,
      '--print-only',
      '--automation',
    ],
    `${context.passphrase}\n`,
  );
  const afterPrintOnly = fileText(sandbox.cursorFile);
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
  const outcome = (result: CommandOutcome): CommandOutcome => ({
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  const statusOutputs = [
    statusReads.unscopedStatus,
    statusReads.scopedSetup,
    statusReads.relayStatus,
    statusReads.messagingStatus,
    statusReads.relayDisable,
  ].flatMap((result) => [result.stdout, result.stderr]);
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
  const cursor: CursorFiles = {
    file: sandbox.cursorFile,
    seeded: sandbox.seeded,
    afterSetup,
    backup,
    afterSecondSetup,
    afterPrintOnly,
  };
  context.writeEvidence(
    artifacts.cursor,
    JSON.stringify({ ...cursor, secondSetup: outcome(secondSetup) }),
  );
  const evidence = [artifacts.session, artifacts.stderr]
    .map((name) => join(context.evidenceRoot, name))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'));
  return mcpSetupResults({
    setup,
    secondSetup,
    expectedCredentialFile,
    expectedLauncher: sandbox.launcher,
    cursor,
    credentialFile,
    firstCall: session?.calls[0],
    statusReads,
    printed: [
      setup.stdout,
      setup.stderr,
      secondSetup.stdout,
      secondSetup.stderr,
      ...statusOutputs,
      ...evidence,
    ],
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
