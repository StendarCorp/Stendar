import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const attemptsFile = process.env.STENDAR_NETWORK_ATTEMPTS_FILE;
if (attemptsFile === undefined) throw new Error('STENDAR_NETWORK_ATTEMPTS_FILE is not set');

const recordAttempt = (attempt: string): void => {
  appendFileSync(attemptsFile, `${attempt}\n`);
};

const refuse = (attempt: string): never => {
  recordAttempt(attempt);
  throw new Error(`the network guard refused ${attempt}`);
};

const connectTarget = (args: readonly unknown[]): unknown => {
  const first = args[0];
  return Array.isArray(first) ? first[0] : first;
};

const localSocketPath = (target: unknown): string | undefined => {
  if (typeof target === 'string' && !/^[0-9]+$/u.test(target)) return target;
  if (typeof target !== 'object' || target === null) return undefined;
  const socketPath: unknown = Reflect.get(target, 'path');
  return typeof socketPath === 'string' && Reflect.get(target, 'port') === undefined
    ? socketPath
    : undefined;
};

const describeTarget = (target: unknown): string => {
  if (typeof target !== 'object' || target === null) return String(target);
  return `${String(Reflect.get(target, 'host') ?? 'localhost')}:${String(Reflect.get(target, 'port'))}`;
};

const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  const target = connectTarget(args);
  if (localSocketPath(target) === undefined) refuse(`tcp connect ${describeTarget(target)}`);
  const socket: unknown = Reflect.apply(socketConnect, this, args);
  return socket;
} as typeof socketConnect;

dgram.Socket.prototype.send = function guardedSend() {
  return refuse('udp send');
};
dgram.Socket.prototype.connect = function guardedUdpConnect() {
  return refuse('udp connect');
};

const dnsMethods = [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCname',
  'resolveMx',
  'resolveNs',
  'resolveSrv',
  'resolveTxt',
  'reverse',
] as const;
for (const method of dnsMethods) {
  Reflect.set(dns, method, () => refuse(`dns ${method} via callback`));
  Reflect.set(dns.promises, method, async () => refuse(`dns ${method} via promise`));
}

const processMethods = [
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
] as const;
for (const method of processMethods) {
  const original: unknown = Reflect.get(childProcess, method);
  Reflect.set(childProcess, method, (...args: unknown[]) => {
    recordAttempt(`child process ${method} ${String(args[0])}`);
    if (typeof original !== 'function') return undefined;
    const result: unknown = Reflect.apply(original, childProcess, args);
    return result;
  });
}

syncBuiltinESMExports();
