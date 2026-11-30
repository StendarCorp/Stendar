import { describe, expect, it } from 'vitest';
import {
  decisionBeginRejection,
  type DecisionBeginRejection,
} from '@stendar/control/authority/decisions/assembly';
import type { SessionRejection } from '@stendar/control/identity/sessions/assembly';

type RejectedReason = Extract<SessionRejection, { readonly kind: 'rejected' }>['reason'];

const beginKinds = [
  { reason: 'challenge-limit', kind: 'challenge_limit' },
  { reason: 'payload-digest', kind: 'material_changed' },
  { reason: 'material', kind: 'material_changed' },
  { reason: 'clock-uncertain', kind: 'clock_uncertain' },
  { reason: 'authority-epoch', kind: 'assignment_stale' },
  { reason: 'malformed', kind: 'authentication_required' },
  { reason: 'expired', kind: 'authentication_required' },
  { reason: 'consumed', kind: 'authentication_required' },
  { reason: 'missing', kind: 'authentication_required' },
  { reason: 'epoch', kind: 'authentication_required' },
  { reason: 'client-key', kind: 'authentication_required' },
  { reason: 'invalid-signature', kind: 'authentication_required' },
  { reason: 'invalid-client-key', kind: 'authentication_required' },
  { reason: 'session-limit', kind: 'authentication_required' },
  { reason: 'released', kind: 'authentication_required' },
  { reason: 'wrong-secret', kind: 'authentication_required' },
  { reason: 'dependency-failure', kind: 'authentication_required' },
  { reason: 'credential-stale', kind: 'authentication_required' },
  { reason: 'admission-limited', kind: 'authentication_required' },
  { reason: 'inactive-human', kind: 'authentication_required' },
  { reason: 'payload-bounds', kind: 'authentication_required' },
  { reason: 'request-replay', kind: 'authentication_required' },
  { reason: 'request-limit', kind: 'authentication_required' },
  { reason: 'runtime-instance', kind: 'authentication_required' },
  { reason: 'session', kind: 'authentication_required' },
  { reason: 'ended', kind: 'authentication_required' },
  { reason: 'revoked', kind: 'authentication_required' },
  { reason: 'credential-replaced', kind: 'authentication_required' },
  { reason: 'method', kind: 'authentication_required' },
  { reason: 'operation', kind: 'authentication_required' },
  { reason: 'human', kind: 'authentication_required' },
  { reason: 'lifetime-bounds', kind: 'authentication_required' },
  { reason: 'stale-version', kind: 'authentication_required' },
  { reason: 'binding', kind: 'authentication_required' },
] as const satisfies readonly {
  readonly reason: RejectedReason;
  readonly kind: DecisionBeginRejection;
}[];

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
  it.each(beginKinds)(
    'reads the $reason session rejection of a decision begin as $kind',
    ({ reason, kind }) => {
      expect(decisionBeginRejection({ kind: 'rejected', reason })).toBe(kind);
    },
  );

  it.each(otherRejections)(
    'reads $name of a decision begin as authentication_required',
    ({ rejection }) => {
      expect(decisionBeginRejection(rejection)).toBe('authentication_required');
    },
  );
});
