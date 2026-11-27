import type { Liveness } from '@stendar/client-protocol';

export interface NonceBoundReadinessInput {
  readonly startupNonce: string;
  readonly boundMilliseconds: number;
  readonly liveness: () => Promise<Pick<Liveness, 'startupNonce'>>;
  readonly socketAccepts: () => Promise<boolean>;
  readonly exited: () => boolean;
  readonly stderr: () => string;
}

const wait = async (milliseconds: number): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
};

export const waitForNonceBoundReadiness = async (
  input: NonceBoundReadinessInput,
): Promise<void> => {
  const deadline = Date.now() + input.boundMilliseconds;
  let acceptedWithoutLiveness = false;
  while (Date.now() < deadline) {
    if (input.exited()) {
      throw new Error(`Daemon exited before readiness: ${input.stderr()}`);
    }
    try {
      const live = await input.liveness();
      if (live.startupNonce === input.startupNonce) return;
      acceptedWithoutLiveness = false;
    } catch {
      acceptedWithoutLiveness = await input.socketAccepts();
    }
    await wait(25);
  }
  if (acceptedWithoutLiveness) {
    throw new Error('Runtime socket accepted before nonce-bound readiness');
  }
  throw new Error(`Daemon readiness timed out: ${input.stderr()}`);
};
