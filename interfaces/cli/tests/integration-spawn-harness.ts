import { CeremonyMethodSchema } from '@stendar/client-protocol';
import { openInstallationClient } from '../src/integration/execute.ts';
import { runIntegrationArgv, type IntegrationRuntime } from '../src/integration/index.ts';
import { trackSecretAllocations } from './passphrase-terminal-harness.ts';

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const paused = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const holdingFirstCeremony = (hold: {
  readonly kind: 'request' | 'answer';
  readonly method: string;
  readonly milliseconds: number;
}): NonNullable<IntegrationRuntime['ceremony']> => {
  let held = false;
  return async (endpoint, body) => {
    const holding = !held && body.method === hold.method;
    if (holding) held = true;
    if (holding && hold.kind === 'request') {
      process.stderr.write(`${hold.method} held\n`);
      await paused(hold.milliseconds);
    }
    const answer = await openInstallationClient(endpoint).ceremony({
      method: CeremonyMethodSchema.parse(body.method),
      payload: body.payload,
    });
    if (holding && hold.kind === 'answer') {
      process.stderr.write(`${hold.method} answer held\n`);
      await paused(hold.milliseconds);
    }
    return answer;
  };
};

const reportUnwipedCopiesAtExit = (secret: string): void => {
  const tracking = trackSecretAllocations(secret);
  process.on('exit', () => {
    const { tracked, unwiped } = tracking.counts();
    process.stderr.write(
      `tracked secret copies: ${String(tracked)}, unwiped: ${String(unwiped)}\n`,
    );
  });
};

const tracked = process.env.STENDAR_INTEGRATION_TRACK_SECRET;
if (tracked !== undefined) reportUnwipedCopiesAtExit(tracked);

const parsed: unknown = JSON.parse(process.env.STENDAR_INTEGRATION_ARGV ?? '[]');
if (!isStringArray(parsed))
  throw new Error('STENDAR_INTEGRATION_ARGV must be a JSON array of strings');
const heldRequest = process.env.STENDAR_INTEGRATION_HOLD_CEREMONY;
const heldAnswer = process.env.STENDAR_INTEGRATION_HOLD_ANSWER;
const heldFor = Number(process.env.STENDAR_INTEGRATION_HOLD_MILLISECONDS ?? '120000');
const hold =
  heldAnswer !== undefined
    ? { kind: 'answer' as const, method: heldAnswer, milliseconds: heldFor }
    : heldRequest !== undefined
      ? { kind: 'request' as const, method: heldRequest, milliseconds: heldFor }
      : undefined;
process.exitCode = await runIntegrationArgv(
  parsed,
  hold === undefined ? undefined : { ceremony: holdingFirstCeremony(hold) },
);
