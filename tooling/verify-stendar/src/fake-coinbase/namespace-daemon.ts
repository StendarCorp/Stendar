import type { ProductLaunch } from '../types.js';
import { elevatedLaunch } from './privilege.js';

const unshareCommand = 'unshare';
const unshareArguments = ['--mount', '--propagation', 'private'] as const;

export const namespaceDaemonLaunch = (input: {
  readonly elevate: readonly string[];
  readonly nodeExecutable: string;
  readonly programPath: string;
  readonly planPath: string;
}): ProductLaunch => {
  const launch = elevatedLaunch({
    elevate: input.elevate,
    command: unshareCommand,
    args: [...unshareArguments, input.nodeExecutable, input.programPath, input.planPath],
  });
  return { command: launch.command, args: [...launch.args] };
};
