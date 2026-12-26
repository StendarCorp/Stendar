import type { Liveness } from '@stendar/client-protocol';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';

export interface NonceBoundReadinessInput {
  readonly startupNonce: string;
  readonly boundMilliseconds: number;
  readonly liveness: () => Promise<Pick<Liveness, 'startupNonce'>>;
  readonly socketAccepts: () => Promise<boolean>;
  readonly exited: () => boolean;
  readonly stderr: () => string;
}

export const waitForNonceBoundReadiness = async (
  input: NonceBoundReadinessInput,
): Promise<void> => {
  const seen = await lookUntil(
    async () => {
      if (input.exited()) {
        throw new Error(`Daemon exited before readiness: ${input.stderr()}`);
      }
      try {
        const live = await input.liveness();
        return live.startupNonce === input.startupNonce ? 'ready' : 'another daemon';
      } catch {
        return (await input.socketAccepts()) ? 'accepting without liveness' : 'silent';
      }
    },
    (state) => state === 'ready',
    { within: input.boundMilliseconds, pause: 25 },
  );
  if (seen === 'ready') return;
  if (seen === 'accepting without liveness') {
    throw new Error('Runtime socket accepted before nonce-bound readiness');
  }
  throw new Error(`Daemon readiness timed out: ${input.stderr()}`);
};
