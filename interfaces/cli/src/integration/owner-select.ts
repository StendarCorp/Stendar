import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveRunningInstallationLayout } from '@stendar/client-protocol/installation';
import {
  OWNER_SELECT_METHOD,
  OWNER_SELECTION_PROOF_FILE,
  ownerSelectionPayload,
  ownerSelectionProofDigest,
  type OwnerSelectionSecret,
} from '@stendar/control/identity';
import { authenticatorRecoveryCommitment } from '@stendar/control/identity/recovery/assembly';
import { Effect } from 'effect';
import { malformed, record, text } from './curated-support.js';
import type { CuratedConnection, CuratedOutput } from './curated-support.js';
import { output } from './curated-support.js';
import type { RememberedOwner } from './enrolled-human.js';
import { integrationExitCodes } from './execute.js';
import { installationPathsDetail } from './endpoints.js';

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && 'code' in cause ? cause.code : undefined;

export type OwnerSelectionProofRead =
  | { readonly kind: 'read'; readonly proof: string }
  | { readonly kind: 'unavailable'; readonly detail: string };

export const readOwnerSelectionProof = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}): OwnerSelectionProofRead => {
  const layout = resolveRunningInstallationLayout(input);
  if (layout.kind !== 'located') {
    return { kind: 'unavailable', detail: installationPathsDetail(layout) };
  }
  const pathApi = input.platform === 'win32' ? path.win32 : path.posix;
  return readOwnerSelectionProofFile(
    pathApi.join(layout.stateDirectory, OWNER_SELECTION_PROOF_FILE),
  );
};

export const readOwnerSelectionProofFile = (proofPath: string): OwnerSelectionProofRead => {
  let contents: Buffer;
  try {
    contents = readFileSync(proofPath);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT') {
      return {
        kind: 'unavailable',
        detail:
          'No selection proof is waiting. The daemon writes one while ownership is unresolved, when it starts or when `stendar doctor` runs. Run `stendar doctor`, then run `stendar owner select --state-proof` again.',
      };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        kind: 'unavailable',
        detail:
          'Only the operating-system account that runs Stendar can read the selection proof. Run `stendar owner select --state-proof` as that account.',
      };
    }
    throw cause;
  }
  const proof = contents.toString('utf8').trim();
  contents.fill(0);
  if (proof.length === 0 || proof.length > 128) {
    return {
      kind: 'unavailable',
      detail:
        'The selection proof file is damaged. Run `stendar daemon stop`, start Stendar again, then run `stendar owner select --state-proof`.',
    };
  }
  return { kind: 'read', proof };
};

const OWNER_SELECT_REFUSALS: Readonly<Record<string, string>> = {
  'owner-already-recorded':
    'This installation already has an owner, so there is nothing to select.',
  'not-eligible':
    'Only an active member of the default workspace with a login passphrase can become the owner, so you cannot select yourself. Recover the installation directly instead, as the Installation owner section of the troubleshooting guide describes.',
  'presence-not-fresh':
    'More than two minutes passed since the login. Run `stendar owner select` again.',
  'wrong-code': 'That recovery code is not one of your unused codes. No code was used.',
  'no-recovery-codes':
    'You have no recovery codes. Run `stendar owner select --state-proof` as the operating-system account that runs Stendar instead.',
  'admission-limited':
    'Too many owner selection attempts in the last hour. Wait, then run `stendar owner select` again.',
  'recovery-codes-exist':
    'You still have unused recovery codes, so the selection proof cannot be used. Run `stendar owner select --code-fd CODE_FD` with one of your codes instead.',
  'wrong-proof':
    'The selection proof does not match the one the daemon issued. Restart the daemon to issue a new proof, then run `stendar owner select --state-proof` again.',
  'malformed-code': 'The recovery code is not in the form `stendar recovery-codes` shows.',
  'clock-uncertain': 'The daemon cannot trust its clock yet. Wait a minute, then try again.',
  'not-approvals-administrator':
    'Only the member who manages approval routes can become the owner. If you know who that is, they run `stendar owner select` themselves. `stendar routes list` names them when a route is set. With no route set, or if you are unsure, run `stendar support-bundle ./support-bundle.json`, which writes that new file, and ask for support.',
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
    readonly secret: OwnerSelectionSecret;
    readonly rememberOwner: (ownerId: string) => RememberedOwner;
    readonly ceremony: (body: {
      readonly method: typeof OWNER_SELECT_METHOD;
      readonly payload: unknown;
    }) => Promise<unknown>;
  },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const secret = connection.secret;
    const payload = ownerSelectionPayload(
      secret.kind === 'recovery-code'
        ? {
            memberId: connection.session.humanId,
            recoveryCodeDigest: authenticatorRecoveryCommitment(secret.code),
          }
        : {
            memberId: connection.session.humanId,
            stateProofDigest: ownerSelectionProofDigest(secret.proof),
          },
    );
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
              ...(secret.kind === 'recovery-code'
                ? { code: secret.code }
                : { stateProof: secret.proof }),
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
