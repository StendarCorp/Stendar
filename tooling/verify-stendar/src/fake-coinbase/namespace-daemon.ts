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
} as const;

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
