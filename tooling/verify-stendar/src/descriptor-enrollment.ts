import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Socket } from 'node:net';
import { join } from 'node:path';

import {
  requestAdmission,
  writeEnrollmentClient,
  type AdmissionDecision,
  type AdmissionFailure,
} from '@stendar/client-protocol/installation';
import { encodePassphrase } from '@stendar/control/identity';
import {
  enrollmentCompletionPayloadDigest,
  enrollmentCompletionSigningBytes,
} from '@stendar/control/identity/enrollment/assembly';
import { Effect } from 'effect';

import { composedClient } from './composed-client.js';

export interface DescriptorAdmission {
  readonly key: KeyObject;
  readonly decision: Promise<AdmissionDecision | AdmissionFailure>;
}

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.byteLength - 32));
};

export const admitThroughDescriptor = (stream: unknown): DescriptorAdmission => {
  if (!(stream instanceof Socket)) {
    throw new Error('the verification daemon has no enrollment admission descriptor');
  }
  stream.on('error', () => undefined);
  const key = generateKeyPairSync('ed25519');
  return {
    key: key.privateKey,
    decision: Effect.runPromise(requestAdmission(stream, rawPublicKey(key.publicKey))),
  };
};

const routeChoice = 'global';
const recoveryCodeChoice = 'decline';

const completionSignature = (key: KeyObject, attemptId: string, passphrase: string): string => {
  const encoded = encodePassphrase(passphrase);
  if (encoded.kind !== 'encoded') throw new Error('the verifier passphrase did not encode');
  const signed = sign(
    null,
    Buffer.from(
      enrollmentCompletionSigningBytes({
        attemptId,
        payloadDigest: enrollmentCompletionPayloadDigest({
          attemptId,
          normalizedPassphrase: encoded.bytes,
          strengthOverride: false,
          routeChoice,
          recoveryCodeChoice,
        }),
      }),
    ),
    key,
  );
  return signed.toString('base64url');
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const enrollThroughDescriptor = async (input: {
  readonly admission: DescriptorAdmission;
  readonly scratchRoot: string;
  readonly passphrase: string;
  readonly signal: AbortSignal;
}): Promise<string> => {
  const decision = await input.admission.decision;
  if (decision.kind !== 'admitted') {
    throw new Error(`enrollment admission through the descriptor was ${decision.kind}`);
  }
  const completed = await composedClient(input.scratchRoot, input.signal).ceremony({
    method: 'identity.enrollment.complete',
    payload: {
      attemptId: decision.attemptId,
      signature: completionSignature(input.admission.key, decision.attemptId, input.passphrase),
      secret: input.passphrase,
      strengthOverride: false,
      routeChoice,
      recoveryCodeChoice,
    },
  });
  const payload = isRecord(completed.payload) ? completed.payload : undefined;
  const receipt = isRecord(payload?.receipt) ? payload.receipt : undefined;
  const humanId = receipt?.humanId;
  if (payload?.kind !== 'enrolled' || typeof humanId !== 'string') {
    throw new Error('enrollment through the descriptor did not complete');
  }
  writeEnrollmentClient(join(input.scratchRoot, 'config'), {
    version: 'enrollment-client.v1',
    attemptId: decision.attemptId,
    humanId,
    receipt: payload.receipt,
  });
  return JSON.stringify({
    admission: decision.kind,
    enrollment: payload.kind,
    routeChoice,
    recoveryCodeChoice,
  });
};
