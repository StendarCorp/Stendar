import type { ProductLaunch } from '../types.js';
import { elevatedLaunch, nodeProgramCommand } from './privilege.js';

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
