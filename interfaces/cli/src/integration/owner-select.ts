import { randomBytes } from 'node:crypto';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { OWNER_SELECT_METHOD } from '@stendar/control/identity';
import { Effect } from 'effect';
import { record, text } from './curated-support.js';
import type { CuratedConnection, CuratedOutput } from './curated-support.js';
import { output } from './curated-support.js';
import { integrationExitCodes } from './execute.js';

const OWNER_SELECT_REFUSALS: Readonly<Record<string, string>> = {
  'owner-already-recorded':
    'This installation already has an owner, so there is nothing to select.',
  'not-eligible':
    'Only an active human with a login passphrase in this installation can become its owner.',
  'presence-not-fresh': 'The login took too long. Run `stendar owner select` again.',
};

export const selectOwner = (
  runtime: CuratedOutput,
  connection: Pick<CuratedConnection, 'session' | 'sessionProof'> & {
    readonly ceremony: (body: {
      readonly method: typeof OWNER_SELECT_METHOD;
      readonly payload: unknown;
    }) => Promise<unknown>;
  },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const payload = canonicalJsonBytes({
      operation: OWNER_SELECT_METHOD,
      humanId: connection.session.humanId,
    });
    const { use: _use, ...proof } = connection.sessionProof(
      OWNER_SELECT_METHOD,
      payload,
      `owner-select-${randomBytes(12).toString('hex')}`,
    );
    const answer = record(
      yield* Effect.tryPromise({
        try: () =>
          connection.ceremony({
            method: OWNER_SELECT_METHOD,
            payload: {
              payload: Buffer.from(payload).toString('base64url'),
              proof: { ...proof, methodId: OWNER_SELECT_METHOD },
            },
          }),
        catch: (cause) => cause,
      }),
    );
    if (answer?.kind === 'selected') {
      output(runtime, {
        kind: 'owner-selected',
        humanId: text(answer.humanId),
        ownerAssociationId: text(answer.ownerAssociationId),
      });
      return 0;
    }
    const reason = text(answer?.reason) ?? text(answer?.kind) ?? 'malformed';
    output(runtime, { kind: 'owner-select-refused', reason });
    runtime.stderr.write(
      `${OWNER_SELECT_REFUSALS[reason] ?? `The daemon refused the selection (${reason}).`}\n`,
    );
    return integrationExitCodes.rejection;
  });
