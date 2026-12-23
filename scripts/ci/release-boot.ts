import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { releaseLauncherProgram } from '../../control/src/resources/packaged.ts';
import { processRunning } from '../../control/src/resources/process-signal.ts';
import { internalRoleArguments } from '../../interfaces/cli/src/release/release-layout.ts';
import { nodeArtifact } from '../security/node-artifact.ts';
import { fieldOf } from './unknown-fields.ts';

const bootPath = '/usr/bin:/bin';
const commandBoundMilliseconds = 180_000;
const tarballName = /^(stendar-0\.1\.0-beta\.[1-9][0-9]{0,8})-linux-x64\.tar\.gz$/u;

type BootEnvironment = Readonly<Record<'HOME' | 'PATH' | 'LANG', string>>;

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface BootedRelease {
  readonly version: string;
  readonly nodeVersion: string;
  readonly daemonRole: string;
  readonly mcpServer: string;
}

const text = (chunk: unknown): string =>
  Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);

const executableNodeOn = (path: string): string | undefined =>
  path
    .split(delimiter)
    .map((directory) => join(directory, 'node'))
    .find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

const run = ({
  command,
  args,
  env,
  secrets = [],
  stdin,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: BootEnvironment;
  readonly secrets?: readonly string[];
  readonly stdin?: string;
}): Promise<CommandResult> =>
  new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      env,
      cwd: env.HOME,
      stdio: ['pipe', 'pipe', 'pipe', ...secrets.map(() => 'pipe' as const)],
    });
    const { stdin: childStdin, stdout: childStdout, stderr: childStderr } = child;
    if (childStdin === null || childStdout === null || childStderr === null)
      throw new TypeError(`${basename(command)} was spawned without piped standard streams`);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`${basename(command)} ${args[0] ?? ''} did not finish in time`));
    }, commandBoundMilliseconds);
    childStdout.on('data', (chunk: unknown) => {
      stdout += text(chunk);
    });
    childStderr.on('data', (chunk: unknown) => {
      stderr += text(chunk);
    });
    secrets.forEach((secret, index) => {
      const input = child.stdio[3 + index];
      if (input === null || input === undefined || !('end' in input))
        throw new TypeError(
          `${basename(command)} has no writable secret descriptor ${String(3 + index)}`,
        );
      input.on('error', () => undefined);
      input.end(`${secret}\n`);
    });
    childStdin.end(stdin ?? '');
    child.once('error', rejectRun);
    child.once('exit', (code: number | null) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });

const lastJsonLine = (output: string): unknown => {
  const lines = output.split('\n').filter((line) => line.trim().length > 0);
  return JSON.parse(lines.at(-1) ?? 'null');
};

const requireSuccess = (step: string, result: CommandResult): void => {
  if (result.code !== 0) {
    throw new Error(`${step} exited ${String(result.code)}\n${result.stdout}${result.stderr}`);
  }
};

const processArguments = (pid: string): string[] =>
  readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    .split('\0')
    .filter((part) => part.length > 0);

const releaseProgramProcesses = (
  releaseRoot: string,
): { readonly pid: number; readonly role: string }[] =>
  readdirSync('/proc')
    .filter((entry) => /^[0-9]+$/u.test(entry))
    .flatMap((entry) => {
      try {
        const [executable, role] = processArguments(entry);
        return executable === join(releaseRoot, 'bin', releaseLauncherProgram) &&
          role === internalRoleArguments.daemon
          ? [{ pid: Number(entry), role }]
          : [];
      } catch {
        return [];
      }
    });

const reportedNodeVersion = (report: unknown): unknown => {
  const parts = fieldOf(fieldOf(report, 'result'), 'parts');
  const labels = (Array.isArray(parts) ? parts : []).flatMap((part: unknown): unknown[] =>
    fieldOf(part, 'kind') === 'node' ? [fieldOf(part, 'subjectLabel')] : [],
  );
  return labels[0];
};

const mcpMessage = (message: object): string =>
  `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

const initializeRequest = mcpMessage({
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stendar-release-boot', version: '0.0.0' },
  },
});

const calledTool = 'stendar_capabilities';

const toolCall =
  mcpMessage({ method: 'notifications/initialized' }) +
  mcpMessage({ id: 2, method: 'tools/call', params: { name: calledTool, arguments: {} } });

const mcpInitializeAndCall = (
  launcher: string,
  env: BootEnvironment,
): Promise<CommandResult & { readonly initialized: unknown; readonly called: unknown }> =>
  new Promise((resolveAnswers, rejectAnswers) => {
    const child = spawn(launcher, [], { env, cwd: env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const answers: unknown[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectAnswers(
        new Error(`stendar-mcp-stdio answered ${String(answers.length)} of 2 requests\n${stderr}`),
      );
    }, commandBoundMilliseconds);
    child.stderr.on('data', (chunk: unknown) => {
      stderr += text(chunk);
    });
    child.stdout.on('data', (chunk: unknown) => {
      stdout += text(chunk);
      const lines = stdout.split('\n').slice(0, -1);
      for (const line of lines.slice(answers.length)) {
        answers.push(JSON.parse(line));
        if (answers.length === 1) child.stdin.write(toolCall);
        else child.stdin.end();
      }
    });
    child.once('error', rejectAnswers);
    child.once('exit', (code: number | null) => {
      clearTimeout(timer);
      resolveAnswers({ code, initialized: answers[0], called: answers[1], stdout, stderr });
    });
    child.stdin.write(initializeRequest);
  });

const waitForExit = async (pid: number): Promise<boolean> => {
  for (let attempt = 0; attempt < 100 && processRunning(pid); attempt += 1) {
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 100);
    });
  }
  return !processRunning(pid);
};

export const bootFailureRemedy =
  'The release tarball did not boot the way a user runs it. Fix the product code or the build step in scripts/ci/release-tarball.ts that caused it, rebuild the tarball, and boot it again; do not skip or weaken this boot check.';

const redactedMessageWithoutCauseOrStack = (
  cause: unknown,
  { login, unlock }: { readonly login: string; readonly unlock: string },
): Error => {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `${message.replaceAll(login, '[login passphrase]').replaceAll(unlock, '[unlock passphrase]')}\n${bootFailureRemedy}`,
  );
};

export async function bootReleaseTarball({
  tarballPath,
  commit,
}: {
  readonly tarballPath: string;
  readonly commit: string;
}): Promise<BootedRelease> {
  const match = tarballName.exec(basename(tarballPath));
  if (match === null) {
    throw new Error(
      `${basename(tarballPath)} is not a stendar-0.1.0-beta.<n>-linux-x64.tar.gz tarball. Pass --tarball with the file that scripts/ci/release-tarball.ts wrote, without renaming it.`,
    );
  }
  const [, topLevel = ''] = match;
  const version = topLevel.slice('stendar-'.length);
  const foundNode = executableNodeOn(bootPath);
  if (foundNode !== undefined) {
    throw new Error(
      `the boot PATH must hold no node, but ${foundNode} is executable. Run the boot check on a machine with no node in /usr/bin or /bin, such as the CI release runner, so it proves the bundled Node runs; do not point the release at a system Node.`,
    );
  }
  const home = mkdtempSync(join(tmpdir(), 'stendar-release-home-'));
  const env: BootEnvironment = { HOME: home, PATH: bootPath, LANG: 'C.UTF-8' };
  const outputs: string[] = [];
  const login = randomBytes(24).toString('base64url');
  const unlock = randomBytes(24).toString('base64url');
  const releaseRoot = join(home, topLevel);
  const stendar = join(releaseRoot, 'bin', releaseLauncherProgram);
  const launch = async (input: {
    readonly command: string;
    readonly args: readonly string[];
    readonly secrets?: readonly string[];
  }): Promise<CommandResult> => {
    const result = await run({ env, ...input });
    outputs.push(result.stdout, result.stderr);
    return result;
  };
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', home]);
    const entries = readdirSync(home);
    if (entries.length !== 1 || entries[0] !== topLevel) {
      throw new Error(
        `the tarball must hold one top-level directory ${topLevel}, not ${entries.join(', ')}`,
      );
    }

    const versionResult = await launch({
      command: stendar,
      args: ['--version'],
    });
    requireSuccess('stendar --version', versionResult);
    const [versionLine, ...noticeLines] = versionResult.stdout.trim().split('\n');
    const expectedVersion = `${version} (commit ${commit})`;
    if (versionLine !== expectedVersion) {
      throw new Error(`stendar --version printed ${versionLine}, not ${expectedVersion}`);
    }
    const licenseLine = `License: ${join(realpathSync(releaseRoot), 'LICENSE')}`;
    if (!noticeLines.includes(licenseLine)) {
      throw new Error(
        `stendar --version must print the legal notices with "${licenseLine}", but printed:\n${noticeLines.join('\n')}`,
      );
    }

    const setup = await launch({
      command: stendar,
      args: [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'decline',
        '--secret-fd',
        '3',
        '--unlock-secret-fd',
        '4',
        '--automation',
      ],
      secrets: [login, unlock],
    });
    requireSuccess('stendar setup', setup);
    if (fieldOf(fieldOf(lastJsonLine(setup.stdout), 'result'), 'kind') !== 'enrolled') {
      throw new Error(`stendar setup did not enroll the human\n${setup.stdout}`);
    }

    const status = await launch({
      command: stendar,
      args: ['status', '--secret-fd', '3', '--automation'],
      secrets: [login],
    });
    requireSuccess('stendar status', status);
    const reached = fieldOf(lastJsonLine(status.stdout), 'result');
    if (
      fieldOf(reached, 'enrollment') !== 'initialized' ||
      fieldOf(reached, 'occupancyHeld') !== true
    ) {
      throw new Error(`stendar status did not reach the enrolled daemon\n${status.stdout}`);
    }

    const diagnosed = await launch({
      command: stendar,
      args: ['doctor', '--automation'],
    });
    const diagnosis = lastJsonLine(diagnosed.stdout);
    if (fieldOf(fieldOf(diagnosis, 'result'), 'kind') !== 'doctor') {
      throw new Error(
        `stendar doctor printed no report and exited ${String(diagnosed.code)}\n${diagnosed.stdout}${diagnosed.stderr}`,
      );
    }
    const pinnedNode = `v${nodeArtifact('linux_x64').version}`;
    const reportedNode = reportedNodeVersion(diagnosis);
    if (reportedNode !== pinnedNode) {
      throw new Error(
        `stendar doctor reports Node ${String(reportedNode)}, not the pinned ${pinnedNode} that the program carries\n${diagnosed.stdout}`,
      );
    }

    const daemons = releaseProgramProcesses(releaseRoot);
    const [daemon] = daemons;
    if (daemons.length !== 1 || daemon === undefined) {
      throw new Error(
        `expected one ${releaseLauncherProgram} ${internalRoleArguments.daemon} on ${join(releaseRoot, 'bin', releaseLauncherProgram)}, found ${String(daemons.length)}`,
      );
    }

    const mcp = await mcpInitializeAndCall(join(releaseRoot, 'bin', 'stendar-mcp-stdio'), env);
    outputs.push(mcp.stdout, mcp.stderr);
    const mcpServer = fieldOf(fieldOf(fieldOf(mcp.initialized, 'result'), 'serverInfo'), 'name');
    if (fieldOf(mcp.initialized, 'id') !== 1 || typeof mcpServer !== 'string') {
      throw new Error(`stendar-mcp-stdio did not answer initialize\n${mcp.stdout}${mcp.stderr}`);
    }
    const answeringTool = fieldOf(
      fieldOf(fieldOf(mcp.called, 'result'), 'structuredContent'),
      'tool',
    );
    if (fieldOf(mcp.called, 'id') !== 2 || answeringTool !== calledTool) {
      throw new Error(`stendar-mcp-stdio did not run ${calledTool}\n${mcp.stdout}${mcp.stderr}`);
    }
    if (mcp.code !== 0) {
      throw new Error(`stendar-mcp-stdio exited ${String(mcp.code)} after stdin closed`);
    }

    const stopped = await launch({
      command: stendar,
      args: ['daemon', 'stop'],
    });
    requireSuccess('stendar daemon stop', stopped);
    const stopResult = lastJsonLine(stopped.stdout);
    const stoppedPid = fieldOf(fieldOf(stopResult, 'result'), 'pid') ?? fieldOf(stopResult, 'pid');
    if (stoppedPid !== daemon.pid || !(await waitForExit(daemon.pid))) {
      throw new Error(
        `stendar daemon stop did not stop daemon ${String(daemon.pid)}\n${stopped.stdout}`,
      );
    }

    const lockDirectory = join(home, 'service-lock');
    mkdirSync(lockDirectory, { mode: 0o700 });
    const held = await launch({
      command: stendar,
      args: [internalRoleArguments['lock-holder'], 'hold', lockDirectory],
    });
    requireSuccess('the release lock holder', held);
    if (!/^held \d+:\d+\n$/u.test(held.stdout) || readdirSync(lockDirectory).length > 0) {
      throw new Error('the release lock holder did not take and release the daemon lock');
    }

    const leaked = outputs.some((text) => text.includes(login) || text.includes(unlock));
    if (leaked) throw new Error('a launcher output contained a boot passphrase');

    return {
      version,
      nodeVersion: pinnedNode,
      daemonRole: daemon.role,
      mcpServer,
    };
  } catch (cause) {
    throw redactedMessageWithoutCauseOrStack(cause, { login, unlock });
  } finally {
    await run({ command: stendar, args: ['daemon', 'stop'], env }).catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: { tarball: { type: 'string' }, commit: { type: 'string' } },
    strict: true,
  });
  if (values.tarball === undefined || values.commit === undefined) {
    throw new TypeError('usage: release-boot.ts --tarball <path> --commit <sha>');
  }
  const booted = await bootReleaseTarball({
    tarballPath: resolve(values.tarball),
    commit: values.commit,
  });
  process.stdout.write(
    `booted ${booted.version} on the Node ${booted.nodeVersion} that bin/stendar carries: setup, status, doctor, an MCP tool call to ${booted.mcpServer}, and daemon stop passed; the daemon ran as ${releaseLauncherProgram} ${booted.daemonRole}\n`,
  );
}
