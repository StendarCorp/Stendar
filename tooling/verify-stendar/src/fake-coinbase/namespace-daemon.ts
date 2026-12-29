import type { ProductLaunch } from '../types.js';
import { elevatedLaunch, nodeProgramCommand } from './privilege.js';

const unshareCommand = 'unshare';
const unshareArguments = ['--mount', '--propagation', 'private'] as const;

export const namespaceFailure = {
  usage: { status: 64, detail: 'missing launch plan' },
  mount: { status: 71, detail: 'hosts file mount failed' },
  resolution: { status: 72, detail: 'host resolution failed' },
  launch: { status: 73, detail: 'daemon did not start' },
  clock: { status: 74, detail: 'clock disagreement' },
  pid: { status: 75, detail: 'daemon pid publication failed' },
  log: { status: 76, detail: 'could not open the daemon log' },
  logClose: { status: 77, detail: 'could not close the daemon log' },
} as const;

export const namespacePidRecord = (pid: number) => `${String(pid)}\n`;

export function parseNamespacePid(text: string): number | undefined {
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 0 && text === namespacePidRecord(pid) ? pid : undefined;
}

const receiptPrefix = 'stendar-namespace-pid=';
export const namespacePidReceipt = (pid: number) => receiptPrefix + namespacePidRecord(pid);

export function parseNamespacePidReceipt(text: string): number | undefined {
  return text.startsWith(receiptPrefix)
    ? parseNamespacePid(text.slice(receiptPrefix.length))
    : undefined;
}

export function namespaceExitDetail(status: number | null): string {
  const launcher = 'the fake Coinbase namespace launcher';
  if (status === null) return `${launcher} ended without an exit code`;
  const failure = Object.values(namespaceFailure).find((entry) => entry.status === status);
  const detail = failure ? `: ${failure.detail}` : '';
  return `${launcher} exited ${String(status)}${detail}`;
}

export const namespaceDaemonLaunch = (input: {
  readonly elevate: readonly string[];
  readonly nodeExecutable: string;
  readonly programPath: string;
  readonly planPath: string;
}): ProductLaunch => {
  const launch = elevatedLaunch({
    elevate: input.elevate,
    command: unshareCommand,
    args: [
      ...unshareArguments,
      ...nodeProgramCommand({
        nodeExecutable: input.nodeExecutable,
        program: input.programPath,
        args: [input.planPath],
      }),
    ],
  });
  return { command: launch.command, args: [...launch.args] };
};
