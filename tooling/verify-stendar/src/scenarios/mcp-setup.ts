import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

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

const artifacts = {
  setup: 'mcp-setup-01-claude-code.json',
  session: 'mcp-setup-02-session.json',
  stderr: 'mcp-setup-03-stderr.log',
} as const;

export const mcpSetupInvariants = [
  'mcp-setup-owner-only-credential-file',
  'mcp-setup-printed-command-reaches-daemon',
  'mcp-setup-no-credential-secret',
  'mcp-setup-watched-card-scope',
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

const bareShellCharacter = /^[A-Za-z0-9_./:=@%+,-]$/u;
const doubleQuoteEscapable = new Set(['$', '`', '"', '\\']);

const doubleQuoted = (
  text: string,
  start: number,
): { readonly value: string; readonly next: number } | undefined => {
  let value = '';
  let index = start;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === '"') return { value, next: index + 1 };
    if (character === '$' || character === '`') return undefined;
    if (character === '\\' && doubleQuoteEscapable.has(text.charAt(index + 1))) {
      value += text.charAt(index + 1);
      index += 2;
    } else {
      value += character;
      index += 1;
    }
  }
  return undefined;
};

const shellWords = (text: string): readonly string[] | undefined => {
  const words: string[] = [];
  let word: string | undefined;
  let index = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === ' ' || character === '\t') {
      if (word !== undefined) words.push(word);
      word = undefined;
      index += 1;
    } else if (character === "'") {
      const end = text.indexOf("'", index + 1);
      if (end === -1) return undefined;
      word = (word ?? '') + text.slice(index + 1, end);
      index = end + 1;
    } else if (character === '"') {
      const quoted = doubleQuoted(text, index + 1);
      if (quoted === undefined) return undefined;
      word = (word ?? '') + quoted.value;
      index = quoted.next;
    } else if (character === '\\') {
      if (index + 1 >= text.length) return undefined;
      word = (word ?? '') + text.charAt(index + 1);
      index += 2;
    } else if (bareShellCharacter.test(character)) {
      word = (word ?? '') + character;
      index += 1;
    } else {
      return undefined;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
};

export const printedLinuxLaunch = (stdout: string): PrintedLaunch | undefined => {
  const reported = reportedSetup(stdout);
  if (isUnparsed(reported)) return undefined;
  const commands = reported.entries.filter(
    (entry) => entry.form === 'linux' && entry.format === 'command',
  );
  const words = (commands.length === 1 ? shellWords(commands[0]?.text ?? '') : undefined) ?? [];
  const [command, ...args] = words.slice(claudeAddPrefix.length);
  return words.length > claudeAddPrefix.length &&
    claudeAddPrefix.every((word, index) => words[index] === word) &&
    command !== undefined
    ? { command, args }
    : undefined;
};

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
  if (forbiddenEvidenceMaterial(file.secret) !== 'credential-secret') {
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

export const mcpSetupResults = (observed: McpSetupObservation): readonly InvariantResult[] => [
  verdict('mcp-setup-owner-only-credential-file', fileFailures(observed)),
  verdict('mcp-setup-printed-command-reaches-daemon', launchFailures(observed)),
  verdict('mcp-setup-no-credential-secret', secretFailures(observed)),
  verdict('mcp-setup-watched-card-scope', attendanceFailures(observed)),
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
    printed: [setup.stdout, setup.stderr, ...evidence],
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
