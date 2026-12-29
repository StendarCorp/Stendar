import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { z } from 'zod';

import { processMayRun } from '@stendar/control/resources/process-signal';

import { openEvidenceLog, writeEvidenceFile } from '../evidence-file.js';
import { FakeCoinbaseFrontConfigurationSchema } from './configuration.js';
import {
  exchangeError,
  exchangeReport,
  reportExchangeFailure,
  runExchangeHelper,
} from './helper.js';
import {
  coinbaseLoopbackHosts,
  fakeCoinbaseLiveHosts,
  fakeCoinbaseLoopbackAddress,
} from './routing.js';
import { elevatedLaunch, killCommand, nodeProgramCommand } from './privilege.js';
import { mintFakeCoinbaseTls } from './tls.js';

const fakeCoinbasePort = 443;
const systemHostsPath = '/etc/hosts';
const listeningTimeoutMilliseconds = 20_000;
const probeTimeoutMilliseconds = 10_000;
const stopTimeoutMilliseconds = 10_000;

const stoppedBeforeListening = () =>
  exchangeError('the run stopped before the fake Coinbase exchange listened');

export interface FakeCoinbaseWorld {
  readonly port: number;
  readonly loopbackAddress: string;
  readonly caCertificatePath: string;
  readonly hostsFile: string;
  readonly stateDirectory: string;
  readonly loopbackHosts: readonly string[];
  readonly close: () => Promise<void>;
}

const listeningFront = z.object({
  kind: z.literal('listening'),
  port: z.number().int().positive().max(65535),
  pid: z.number().int().positive(),
});
type ListeningFront = z.infer<typeof listeningFront>;

function readAnnouncement(text: string) {
  const line = text.trimStart();
  const end = line.indexOf('\n');
  if (end === -1 && !line.trimEnd().endsWith('}')) return { kind: 'incomplete' as const };
  try {
    return listeningFront.parse(JSON.parse(end === -1 ? line : line.slice(0, end)));
  } catch (cause) {
    return end === -1 && cause instanceof SyntaxError
      ? { kind: 'incomplete' as const }
      : {
          kind: 'invalid' as const,
          error: exchangeError(
            'the fake Coinbase exchange sent an invalid listening announcement',
            cause,
          ),
        };
  }
}

const waitForListening = (front: ChildProcess, signal: AbortSignal): Promise<ListeningFront> =>
  new Promise<ListeningFront>((resolve, reject) => {
    let announced = '';
    const onData = (chunk: string) => {
      announced += chunk;
      const result = readAnnouncement(announced);
      if (result.kind === 'listening') settle(() => resolve(result));
      if (result.kind === 'invalid') settle(() => reject(result.error));
    };
    const onExit = (code: number | null) => {
      settle(() =>
        reject(
          exchangeError(`the fake Coinbase exchange exited ${String(code)} before it listened`),
        ),
      );
    };
    const onError = (cause: Error) => {
      settle(() => reject(exchangeError('the fake Coinbase exchange could not be started', cause)));
    };
    const deadline = setTimeout(() => {
      settle(() =>
        reject(exchangeError('the fake Coinbase exchange did not announce a listening port')),
      );
    }, listeningTimeoutMilliseconds);
    const onAbort = () => {
      settle(() => reject(stoppedBeforeListening()));
    };
    const settle = (finish: () => void) => {
      clearTimeout(deadline);
      stopping[Symbol.dispose]();
      front.stdout?.off('data', onData);
      front.stdout?.off('error', onError);
      front.off('exit', onExit);
      front.off('error', onError);
      finish();
    };
    const stopping = addAbortListener(signal, onAbort);
    front.once('exit', onExit);
    front.once('error', onError);
    front.stdout?.once('error', onError);
    front.stdout?.setEncoding('utf8').on('data', onData);
  });

export const stopFront = async (input: {
  readonly front: ChildProcess;
  readonly pid: number | undefined;
  readonly elevate: readonly string[];
  readonly deadlineMilliseconds: number;
  readonly cleanupSignal?: AbortSignal | undefined;
}): Promise<void> => {
  const launcherPid = input.front.pid;
  if (launcherPid === undefined) return;
  const confirmExchangeExit = () => {
    if (input.pid === launcherPid || (input.pid === undefined && !input.elevate.length))
      return true;
    if (input.pid !== undefined && !processMayRun(input.pid)) return true;
    throw exchangeError(
      'the verifier could not confirm exchange process exit after the launcher ended',
    );
  };
  const frontExited = async () => {
    if (input.front.exitCode !== null || input.front.signalCode !== null)
      return confirmExchangeExit();
    const timeout = AbortSignal.timeout(input.deadlineMilliseconds);
    const signal = input.cleanupSignal ? AbortSignal.any([input.cleanupSignal, timeout]) : timeout;
    try {
      await once(input.front, 'exit', { signal });
      return confirmExchangeExit();
    } catch (cause) {
      if (!timeout.aborted) throw cause;
      return false;
    }
  };
  input.front.stdin?.end();
  if (await frontExited()) return;
  input.cleanupSignal?.throwIfAborted();
  if (input.pid === undefined) {
    input.front.kill('SIGTERM');
    if (await frontExited()) return;
    throw exchangeError(
      `the fake Coinbase exchange announced no process id, and process ${String(launcherPid)}, which this run started it through, did not end after a termination signal. Find the process that holds the HTTPS port and end it.`,
    );
  }
  const kill = elevatedLaunch({
    elevate: input.elevate,
    command: killCommand,
    args: ['-s', 'KILL', String(input.pid)],
  });
  const timeout = AbortSignal.timeout(input.deadlineMilliseconds);
  const signal = input.cleanupSignal ? AbortSignal.any([input.cleanupSignal, timeout]) : timeout;
  try {
    await runExchangeHelper('stop command', kill.command, kill.args, signal);
  } catch (cause) {
    const report = exchangeReport(cause);
    if (report?.pids) throw cause;
    throw exchangeError(
      `the fake Coinbase exchange ${report?.detail ?? 'stop command failed'} for process ${String(input.pid)}.`,
      cause,
    );
  }
  if (!(await frontExited())) {
    throw exchangeError(
      `the fake Coinbase exchange did not end after a kill of process ${String(input.pid)}.`,
    );
  }
};

const probeTls = async (input: {
  readonly port: number;
  readonly caCertificatePem: string;
  readonly host: string;
  readonly address: string;
  readonly signal: AbortSignal;
}): Promise<void> => {
  const checkCancellation = () => {
    if (!input.signal.aborted) return;
    const error = exchangeError(
      'the run stopped during the fake Coinbase exchange handshake',
      input.signal.reason,
    );
    error.name = 'AbortError';
    throw error;
  };
  checkCancellation();
  const socket = connect({
    host: input.address,
    port: input.port,
    servername: input.host,
    ca: [input.caCertificatePem],
    rejectUnauthorized: true,
  });
  const timeout = AbortSignal.timeout(probeTimeoutMilliseconds);
  try {
    await once(socket, 'secureConnect', { signal: AbortSignal.any([input.signal, timeout]) });
  } catch (cause) {
    checkCancellation();
    if (timeout.aborted)
      throw exchangeError(
        `the fake Coinbase exchange did not finish a handshake for ${input.host}`,
        cause,
      );
    throw exchangeError(`the fake Coinbase exchange refused a handshake for ${input.host}`, cause);
  } finally {
    socket.destroy();
  }
};

function unreleasedFront(
  front: ChildProcess,
  announced: ListeningFront | undefined,
  errors: readonly [unknown] | readonly [unknown, unknown],
) {
  const stop = errors.at(-1);
  const cleanup =
    exchangeReport(stop)?.detail ??
    (stop instanceof Error && stop.name === 'AbortError'
      ? 'the fake Coinbase exchange cleanup deadline expired'
      : 'the fake Coinbase exchange could not be stopped');
  let detail = cleanup;
  if (errors.length === 2) {
    const [cause] = errors;
    const opening = exchangeReport(cause)?.detail ?? 'the fake Coinbase exchange could not open';
    detail = `${opening}. Cleanup failed because ${cleanup}`;
  }
  const failure = new AggregateError(errors, detail, { cause: errors[0] });
  const pids = new Set([
    front.pid,
    announced?.pid,
    ...errors.flatMap((error) => exchangeReport(error)?.pids ?? []),
  ]);
  const survivors = [...pids].filter((pid): pid is number => {
    if (pid === undefined) return false;
    if (pid === front.pid && (front.exitCode !== null || front.signalCode !== null)) return false;
    try {
      return processMayRun(pid);
    } catch {
      return true;
    }
  });
  return reportExchangeFailure(failure, survivors);
}

export const openFakeCoinbaseWorld = async (input: {
  readonly directory: string;
  readonly exchangeConfiguration: unknown;
  readonly elevate: readonly string[];
  readonly uid: number;
  readonly gid: number;
  readonly port?: number;
  readonly loopbackAddress?: string;
  readonly stopDeadlineMilliseconds?: number;
  readonly cleanupSignal?: AbortSignal;
  readonly logPath: string;
  readonly programPath: string;
  readonly signal: AbortSignal;
}): Promise<FakeCoinbaseWorld> => {
  const signal = input.cleanupSignal
    ? AbortSignal.any([input.signal, input.cleanupSignal])
    : input.signal;
  if (signal.aborted) throw stoppedBeforeListening();
  const stateDirectory = join(input.directory, 'state');
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const [firstHost = '', ...otherHosts] = fakeCoinbaseLiveHosts;
  if (firstHost === '') throw exchangeError('the Coinbase connector declares no live host');
  const tls = await mintFakeCoinbaseTls({
    directory: input.directory,
    hosts: [firstHost, ...otherHosts],
    signal,
    cleanupSignal: input.cleanupSignal,
  });
  const loopbackAddress = input.loopbackAddress ?? fakeCoinbaseLoopbackAddress();
  const hostsFile = join(input.directory, 'hosts');
  writeFileSync(
    hostsFile,
    coinbaseLoopbackHosts(readFileSync(systemHostsPath, 'utf8'), loopbackAddress),
    { mode: 0o644 },
  );
  const exchangeConfigurationPath = join(input.directory, 'exchange.json');
  writeFileSync(exchangeConfigurationPath, JSON.stringify(input.exchangeConfiguration), {
    mode: 0o600,
  });
  const configurationPath = join(input.directory, 'front.json');
  writeFileSync(
    configurationPath,
    JSON.stringify(
      FakeCoinbaseFrontConfigurationSchema.parse({
        bindAddress: loopbackAddress,
        port: input.port ?? fakeCoinbasePort,
        certificatePath: tls.certificatePath,
        privateKeyPath: tls.privateKeyPath,
        stateDirectory,
        exchangeConfigurationPath,
        uid: input.uid,
        gid: input.gid,
        plannedAt: Date.now(),
      }),
    ),
    { mode: 0o600 },
  );
  const [frontCommand, ...frontArguments] = nodeProgramCommand({
    nodeExecutable: process.execPath,
    program: input.programPath,
    args: [configurationPath],
  });
  const launch = elevatedLaunch({
    elevate: input.elevate,
    command: frontCommand,
    args: frontArguments,
  });
  if (signal.aborted) throw stoppedBeforeListening();
  const logErrors: Error[] = [];
  let log: ReturnType<typeof openEvidenceLog>;
  try {
    log = openEvidenceLog(input.logPath, (cause) => {
      logErrors.push(
        exchangeError('the fake Coinbase exchange could not close the exchange log', cause),
      );
    });
  } catch (cause) {
    throw exchangeError('the fake Coinbase exchange could not open the exchange log', cause);
  }
  const writeLog = AsyncLocalStorage.bind(writeEvidenceFile);
  const recordFailure = () => {
    try {
      writeLog(input.logPath, '{"kind":"front-failed"}\n', 'shared-append');
    } catch (cause) {
      logErrors.push(
        exchangeError('the fake Coinbase exchange could not write the exchange log', cause),
      );
    }
  };
  const withLogErrors = (cause: unknown) => {
    if (!logErrors.length || logErrors.some((error) => error === cause)) return cause;
    const opening = exchangeReport(cause)?.detail ?? 'the fake Coinbase exchange could not open';
    const detail = [opening, ...logErrors.map((error) => error.message)].join('. ');
    return reportExchangeFailure(new AggregateError([cause, ...logErrors], detail, { cause }));
  };
  let spawned: ChildProcess | undefined;
  try {
    spawned = spawn(launch.command, [...launch.args], { stdio: ['pipe', 'pipe', log.fd] });
    spawned.on('error', recordFailure);
    await once(spawned, 'spawn');
  } catch (cause) {
    if (!spawned) recordFailure();
    log[Symbol.dispose]();
    throw withLogErrors(exchangeError('the fake Coinbase exchange could not be started', cause));
  }
  const front = spawned;
  let announced: ListeningFront | undefined;
  const stop = (): Promise<void> =>
    stopFront({
      front,
      pid: announced?.pid,
      elevate: input.elevate,
      cleanupSignal: input.cleanupSignal,
      deadlineMilliseconds: input.stopDeadlineMilliseconds ?? stopTimeoutMilliseconds,
    });
  try {
    log[Symbol.dispose]();
    if (logErrors[0]) throw logErrors[0];
    announced = await waitForListening(front, signal);
    const port = announced.port;
    const caCertificatePem = readFileSync(tls.caCertificatePath, 'utf8');
    for (const host of fakeCoinbaseLiveHosts) {
      await probeTls({ port, caCertificatePem, host, address: loopbackAddress, signal });
    }
    return {
      port,
      loopbackAddress,
      caCertificatePath: tls.caCertificatePath,
      hostsFile,
      stateDirectory,
      loopbackHosts: fakeCoinbaseLiveHosts,
      close: async () => {
        try {
          await stop();
        } catch (error) {
          throw unreleasedFront(front, announced, [error]);
        }
      },
    };
  } catch (cause) {
    try {
      await stop();
    } catch (unstopped) {
      throw unreleasedFront(front, announced, [withLogErrors(cause), unstopped]);
    }
    throw withLogErrors(cause);
  }
};
