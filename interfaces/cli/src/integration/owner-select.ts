import { randomBytes } from 'node:crypto';
import { OWNER_SELECT_METHOD, ownerSelectionPayload } from '@stendar/control/identity';
import { authenticatorRecoveryCommitment } from '@stendar/control/identity/recovery/assembly';
import { Effect } from 'effect';
import { malformed, record, text } from './curated-support.js';
import type { CuratedConnection, CuratedOutput } from './curated-support.js';
import { output } from './curated-support.js';
import type { RememberedOwner } from './enrolled-human.js';
import { integrationExitCodes } from './execute.js';

const OWNER_SELECT_REFUSALS: Readonly<Record<string, string>> = {
  'owner-already-recorded':
    'This installation already has an owner, so there is nothing to select.',
  'not-eligible':
    'Only an active member of the default workspace with a login passphrase can become the owner, so you cannot select yourself. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  'presence-not-fresh':
    'More than two minutes passed since the login. Run `stendar owner select` again.',
  'wrong-code': 'That recovery code is not one of your unused codes. No code was used.',
  'no-recovery-codes':
    'You have no recovery codes, so you cannot select yourself as owner. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  'admission-limited':
    'Too many recovery code attempts in the last hour. Wait, then run `stendar owner select` again.',
  'malformed-code': 'The recovery code is not in the form `stendar recovery-codes` shows.',
  'clock-uncertain': 'The daemon cannot trust its clock yet. Wait a minute, then try again.',
  'not-approvals-administrator':
    'Only the member who manages approval routes can become the owner. If you know who that is, they run `stendar owner select` themselves. `stendar routes list` names them when a route is set. With no route set, or if you are unsure, ask for support with `stendar support-bundle <file>`.',
  'approvals-administrator-missing':
    'No active member holds the right to manage approval routes, so nobody can be selected. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  'approvals-administrator-not-eligible':
    'The member who manages approval routes cannot become the owner, so nobody can be selected. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  'approvals-administrator-split':
    'The approval routes and the right to manage them name different members, so nobody can be selected. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  caller:
    'The selection did not come from the logged-in session it names. Run `stendar owner select` again.',
};

export const selectOwner = (
  runtime: CuratedOutput,
  connection: Pick<CuratedConnection, 'session' | 'sessionProof'> & {
    readonly code: string;
    readonly rememberOwner: (ownerId: string) => RememberedOwner;
    readonly ceremony: (body: {
      readonly method: typeof OWNER_SELECT_METHOD;
      readonly payload: unknown;
    }) => Promise<unknown>;
  },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const payload = ownerSelectionPayload({
      memberId: connection.session.humanId,
      recoveryCodeDigest: authenticatorRecoveryCommitment(connection.code),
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
              code: connection.code,
            },
          }),
        catch: (cause) => cause,
      }),
    );
    if (answer?.kind === 'selected') {
      const ownerId = text(answer.ownerId);
      const clientLogin =
        ownerId === connection.session.humanId ? connection.rememberOwner(ownerId) : 'unchanged';
      output(runtime, {
        kind: 'owner-selected',
        ownerId,
        ownerAssociationId: text(answer.ownerAssociationId),
        clientLogin,
      });
      if (clientLogin === 'record-unreadable' || clientLogin === 'write-failed') {
        runtime.stderr.write(
          `The owner is recorded, but this client could not save ${ownerId ?? 'the owner'} as its login, so commands that log in may use another member. Run \`stendar daemon stop\`, then \`stendar setup\` again, to store the owner as this client's login.\n`,
        );
      }
      return 0;
    }
    const reason = answer?.kind === 'rejected' ? text(answer.reason) : undefined;
    if (reason === undefined) return malformed(runtime);
    output(runtime, { kind: 'owner-select-refused', reason });
    runtime.stderr.write(
      `${OWNER_SELECT_REFUSALS[reason] ?? `The daemon refused the selection (${reason}).`}\n`,
    );
    return integrationExitCodes.rejection;
  });
