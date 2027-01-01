import { lookAfter } from '@stendar/control/resources/wait';
import { z } from 'zod';

import { observedStdout } from './financial-support.js';
import type { CommandOutput } from './product-command.js';

export const waitSchema = z.object({
  result: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('record-changed'),
      version: z.object({ value: z.number().int().positive() }),
    }),
    z.object({
      kind: z.literal('record-unchanged'),
      version: z.object({ value: z.number().int().positive() }),
      continuationAfterMs: z.number().int().nonnegative(),
    }),
  ]),
});

const unchangedContinuationMs = (result: CommandOutput): number | undefined => {
  if (result.status !== 0) return undefined;
  const waited = waitSchema.safeParse(observedStdout(result)).data?.result;
  return waited?.kind === 'record-unchanged' ? waited.continuationAfterMs : undefined;
};

export async function waitThroughDecision<Decided>(input: {
  readonly wait: () => Promise<CommandOutput>;
  readonly decide: () => Promise<Decided>;
  readonly signal: AbortSignal;
}): Promise<{ readonly waited: CommandOutput; readonly decided: Decided }> {
  let startedAfterDecision = false;
  let waiting = input.wait();
  const decision = input.decide();
  let decisionSettled = false;
  const settle = () => {
    decisionSettled = true;
  };
  const whenDecisionSettles = decision.then(settle, settle);
  try {
    for (;;) {
      const waited = await waiting;
      const pauseMs = startedAfterDecision ? undefined : unchangedContinuationMs(waited);
      if (pauseMs === undefined) return { waited, decided: await decision };
      waiting = lookAfter(
        pauseMs,
        () => {
          startedAfterDecision = decisionSettled;
          return input.wait();
        },
        input.signal,
      );
    }
  } finally {
    await whenDecisionSettles;
  }
}
