import { spawn, type ChildProcess } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';

import { FakeCoinbaseFrontConfigurationSchema } from './configuration.js';
import { runExchangeHelper, UnreleasedHelper } from './helper.js';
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

export interface FakeCoinbaseWorld {
  readonly port: number;
  readonly loopbackAddress: string;
  readonly caCertificatePath: string;
  readonly hostsFile: string;
  readonly stateDirectory: string;
  readonly loopbackHosts: readonly string[];
  readonly close: () => Promise<void>;
}

interface ListeningFront {
  readonly port: number;
  readonly pid: number;
}

const numberField = (parsed: object, field: string): number | undefined => {
  const value: unknown = Reflect.get(parsed, field);
  return typeof value === 'number' ? value : undefined;
};

const listeningFront = (text: string): ListeningFront | undefined => {
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) continue;
    if (Reflect.get(parsed, 'kind') !== 'listening') continue;
    const port = numberField(parsed, 'port');
    const pid = numberField(parsed, 'pid');
    if (port !== undefined && pid !== undefined) return { port, pid };
  }
  return undefined;
};

const waitForListening = (front: ChildProcess, signal: AbortSignal): Promise<ListeningFront> =>
  new Promise<ListeningFront>((resolve, reject) => {
    let announced = '';
    const onData = (chunk: Buffer) => {
      announced += chunk.toString('utf8');
      const listening = listeningFront(announced);
      if (listening !== undefined) settle(() => resolve(listening));
    };
    const onExit = (code: number | null) => {
      settle(() =>
        reject(new Error(`the fake Coinbase exchange exited ${String(code)} before it listened`)),
      );
    };
    const onError = (cause: Error) => {
      settle(() => reject(new Error('the fake Coinbase exchange could not be started', { cause })));
    };
    const deadline = setTimeout(() => {
      settle(() =>
        reject(new Error('the fake Coinbase exchange did not announce a listening port')),
      );
    }, listeningTimeoutMilliseconds);
    const onAbort = () => {
      settle(() => reject(new Error('the run stopped before the fake Coinbase exchange listened')));
    };
    const settle = (finish: () => void) => {
      clearTimeout(deadline);
      stopping[Symbol.dispose]();
      front.stdout?.off('data', onData);
      front.off('exit', onExit);
      front.off('error', onError);
      finish();
    };
    const stopping = addAbortListener(signal, onAbort);
    front.once('exit', onExit);
    front.once('error', onError);
    front.stdout?.on('data', onData);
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
  const frontExited = async () => {
    if (input.front.exitCode !== null || input.front.signalCode !== null) return true;
    const timeout = AbortSignal.timeout(input.deadlineMilliseconds);
    const signal = input.cleanupSignal ? AbortSignal.any([input.cleanupSignal, timeout]) : timeout;
    try {
      await once(input.front, 'exit', { signal });
      return true;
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
    throw new Error(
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
    await runExchangeHelper(kill.command, kill.args, signal);
  } catch (cause) {
    if (cause instanceof UnreleasedHelper) throw cause;
    throw new Error(
      `the fake Coinbase exchange still runs as process ${String(input.pid)}, and ${kill.command} could not end it. End that process to free the HTTPS port.`,
      { cause },
    );
  }
  if (!(await frontExited())) {
    throw new Error(
      `the fake Coinbase exchange did not end after a kill of process ${String(input.pid)}. End that process to free the HTTPS port.`,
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
  input.signal.throwIfAborted();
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
    input.signal.throwIfAborted();
    if (timeout.aborted)
      throw new Error(`the fake Coinbase exchange did not finish a handshake for ${input.host}`, {
        cause,
      });
    throw new Error(`the fake Coinbase exchange refused a handshake for ${input.host}`, { cause });
  } finally {
    socket.destroy();
  }
};

const unreleased = new WeakMap<AggregateError, readonly number[]>();

export const unreleasedFrontPids = (cause: unknown) => {
  if (cause instanceof UnreleasedHelper) return [cause.pid];
  return cause instanceof AggregateError ? unreleased.get(cause) : undefined;
};

function unreleasedFront(
  front: ChildProcess,
  announced: ListeningFront | undefined,
  errors: readonly unknown[],
) {
  const failure = new AggregateError(
    errors,
    errors.length > 1
      ? 'the fake Coinbase exchange did not open, and this run could not end it'
      : 'this run could not end the fake Coinbase exchange',
    { cause: errors[0] },
  );
  const pids = [
    front.pid,
    announced?.pid,
    ...errors.flatMap((error) => unreleasedFrontPids(error) ?? []),
  ];
  unreleased.set(failure, [...new Set(pids.filter((pid) => pid !== undefined))]);
  return failure;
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
  if (signal.aborted) throw new Error('the run stopped before the fake Coinbase exchange listened');
  const stateDirectory = join(input.directory, 'state');
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const [firstHost = '', ...otherHosts] = fakeCoinbaseLiveHosts;
  if (firstHost === '') throw new Error('the Coinbase connector declares no live host');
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
  signal.throwIfAborted();
  const logFd = openSync(input.logPath, 'a', 0o600);
  let front: ChildProcess;
  try {
    front = spawn(launch.command, [...launch.args], { stdio: ['pipe', 'pipe', logFd] });
  } finally {
    closeSync(logFd);
  }
  let announced: ListeningFront | undefined;
  front.on('error', (cause) => {
    appendFileSync(
      input.logPath,
      `${JSON.stringify({ kind: 'front-failed', detail: `${cause.name}: ${cause.message}` })}\n`,
    );
  });
  const stop = (): Promise<void> =>
    stopFront({
      front,
      pid: announced?.pid,
      elevate: input.elevate,
      cleanupSignal: input.cleanupSignal,
      deadlineMilliseconds: input.stopDeadlineMilliseconds ?? stopTimeoutMilliseconds,
    });
  try {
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
      throw unreleasedFront(front, announced, [cause, unstopped]);
    }
    throw cause;
  }
};
