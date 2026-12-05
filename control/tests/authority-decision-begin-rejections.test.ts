import { describe, expect, it } from 'vitest';
import {
  decisionBeginRejection,
  type DecisionBeginRejection,
} from '@stendar/control/authority/decisions/assembly';
import type { SessionRejection } from '@stendar/control/identity/sessions/assembly';

type RejectedReason = Extract<SessionRejection, { readonly kind: 'rejected' }>['reason'];

type BeginRejectionRow<Reason extends RejectedReason> = {
  readonly rejection: { readonly kind: 'rejected'; readonly reason: Reason };
  readonly kind: DecisionBeginRejection;
};

const beginKinds: { readonly [Reason in RejectedReason]: BeginRejectionRow<Reason> } = {
  'challenge-limit': {
    rejection: { kind: 'rejected', reason: 'challenge-limit' },
    kind: 'challenge_limit',
  },
  'challenge-capacity': {
    rejection: { kind: 'rejected', reason: 'challenge-capacity' },
    kind: 'challenge_capacity',
  },
  'payload-digest': {
    rejection: { kind: 'rejected', reason: 'payload-digest' },
    kind: 'material_changed',
  },
  material: {
    rejection: { kind: 'rejected', reason: 'material' },
    kind: 'authentication_required',
  },
  'clock-uncertain': {
    rejection: { kind: 'rejected', reason: 'clock-uncertain' },
    kind: 'clock_uncertain',
  },
  'authority-epoch': {
    rejection: { kind: 'rejected', reason: 'authority-epoch' },
    kind: 'assignment_stale',
  },
  malformed: {
    rejection: { kind: 'rejected', reason: 'malformed' },
    kind: 'authentication_required',
  },
  expired: { rejection: { kind: 'rejected', reason: 'expired' }, kind: 'authentication_required' },
  consumed: {
    rejection: { kind: 'rejected', reason: 'consumed' },
    kind: 'authentication_required',
  },
  missing: { rejection: { kind: 'rejected', reason: 'missing' }, kind: 'authentication_required' },
  epoch: { rejection: { kind: 'rejected', reason: 'epoch' }, kind: 'authentication_required' },
  'client-key': {
    rejection: { kind: 'rejected', reason: 'client-key' },
    kind: 'authentication_required',
  },
  'invalid-signature': {
    rejection: { kind: 'rejected', reason: 'invalid-signature' },
    kind: 'authentication_required',
  },
  'invalid-client-key': {
    rejection: { kind: 'rejected', reason: 'invalid-client-key' },
    kind: 'authentication_required',
  },
  'session-limit': {
    rejection: { kind: 'rejected', reason: 'session-limit' },
    kind: 'authentication_required',
  },
  released: {
    rejection: { kind: 'rejected', reason: 'released' },
    kind: 'authentication_required',
  },
  'wrong-secret': {
    rejection: { kind: 'rejected', reason: 'wrong-secret' },
    kind: 'authentication_required',
  },
  'dependency-failure': {
    rejection: { kind: 'rejected', reason: 'dependency-failure' },
    kind: 'authentication_required',
  },
  'credential-stale': {
    rejection: { kind: 'rejected', reason: 'credential-stale' },
    kind: 'authentication_required',
  },
  'admission-limited': {
    rejection: { kind: 'rejected', reason: 'admission-limited' },
    kind: 'authentication_required',
  },
  'inactive-human': {
    rejection: { kind: 'rejected', reason: 'inactive-human' },
    kind: 'authentication_required',
  },
  'payload-bounds': {
    rejection: { kind: 'rejected', reason: 'payload-bounds' },
    kind: 'authentication_required',
  },
  'request-replay': {
    rejection: { kind: 'rejected', reason: 'request-replay' },
    kind: 'authentication_required',
  },
  'request-limit': {
    rejection: { kind: 'rejected', reason: 'request-limit' },
    kind: 'authentication_required',
  },
  'runtime-instance': {
    rejection: { kind: 'rejected', reason: 'runtime-instance' },
    kind: 'authentication_required',
  },
  session: { rejection: { kind: 'rejected', reason: 'session' }, kind: 'authentication_required' },
  ended: { rejection: { kind: 'rejected', reason: 'ended' }, kind: 'authentication_required' },
  revoked: { rejection: { kind: 'rejected', reason: 'revoked' }, kind: 'authentication_required' },
  'credential-replaced': {
    rejection: { kind: 'rejected', reason: 'credential-replaced' },
    kind: 'authentication_required',
  },
  method: { rejection: { kind: 'rejected', reason: 'method' }, kind: 'authentication_required' },
  operation: {
    rejection: { kind: 'rejected', reason: 'operation' },
    kind: 'authentication_required',
  },
  human: { rejection: { kind: 'rejected', reason: 'human' }, kind: 'authentication_required' },
  'lifetime-bounds': {
    rejection: { kind: 'rejected', reason: 'lifetime-bounds' },
    kind: 'authentication_required',
  },
  'stale-version': {
    rejection: { kind: 'rejected', reason: 'stale-version' },
    kind: 'authentication_required',
  },
  binding: { rejection: { kind: 'rejected', reason: 'binding' }, kind: 'authentication_required' },
};

const otherRejections = [
  { name: 'a cooldown', rejection: { kind: 'cooldown', notBefore: 1 } },
  {
    name: 'an invalid secret',
    rejection: { kind: 'invalid-secret', secretReason: 'empty' },
  },
  {
    name: 'an invalid record',
    rejection: { kind: 'invalid-record', recordReason: 'unknown-profile' },
  },
] as const satisfies readonly { readonly name: string; readonly rejection: SessionRejection }[];

describe('decision begin rejection kinds', () => {
  it.each(Object.values(beginKinds))(
    'reads the $rejection.reason session rejection of a decision begin as $kind',
    ({ rejection, kind }) => {
      expect(decisionBeginRejection(rejection)).toBe(kind);
    },
  );

  it.each(otherRejections)(
    'reads $name of a decision begin as authentication_required',
    ({ rejection }) => {
      expect(decisionBeginRejection(rejection)).toBe('authentication_required');
    },
  );
});
