import { Writable } from 'node:stream';
import { record, text, type CuratedConnection } from '../src/integration/curated-support.js';
import type { WriteFailure } from './outcome-unknown.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';

export const credentialId = (digit: string) => `ncr_${digit.repeat(32)}`;
export const secretFor = (id: string) => `stendar_credential_${id}_${'S'.repeat(43)}`;
export const newId = credentialId('1');
export const fakeDaemonNow = Date.parse('2026-11-15T12:00:00.000Z');

export const capture = () => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        done();
      },
    }),
    value: () => value,
  };
};

export interface FakeDaemon {
  readonly invoked: { readonly operationId: string; readonly input: unknown }[];
  readonly connection: CuratedConnection;
}

export const createCalls = (
  daemon: FakeDaemon,
): readonly { readonly operationId: string; readonly input: unknown }[] =>
  daemon.invoked.filter((call) => call.operationId === 'authority.control-change.create');

export const fakeDaemon = (
  options: {
    readonly assignedHumanId?: string | null;
    readonly reveal?: () => unknown;
    readonly revoke?: (credentialId: string) => unknown;
    readonly issued?: readonly string[];
    readonly beforeCreate?: () => Promise<void>;
    readonly failAt?: { readonly operationId: string; readonly failure: WriteFailure };
    readonly lastRequestId?: string;
    readonly credentials?: () => unknown;
    readonly channels?: readonly unknown[];
    readonly relay?: unknown;
    readonly sameTerms?: unknown;
    readonly agentCards?: () => unknown;
    readonly cardCap?: () => unknown;
    readonly cardSet?: (input: unknown) => unknown;
  } = {},
): FakeDaemon => {
  const invoked: { operationId: string; input: unknown }[] = [];
  const issued = [...(options.issued ?? [newId])];
  let current = newId;
  const digest = 'a'.repeat(64);
  const assignedHumanId =
    options.assignedHumanId === undefined ? 'human-1' : options.assignedHumanId;
  const cards = new Map<string, { readonly approvals: unknown; readonly version: number }>();
  const storedCards = (request: unknown): unknown => {
    const approvals = record(request);
    if (approvals?.kind !== 'on') return { kind: 'off' };
    const duration = record(approvals.duration);
    return {
      kind: 'on',
      cap: approvals.cap,
      endsAt:
        duration?.kind === 'milliseconds' && typeof duration.milliseconds === 'number'
          ? new Date(fakeDaemonNow + duration.milliseconds).toISOString()
          : (text(duration?.endsAt) ?? null),
    };
  };
  const setCards = (input: unknown): unknown => {
    const source = record(input);
    const id = text(source?.credentialId) ?? '';
    const current = cards.get(id) ?? { approvals: { kind: 'off' }, version: 0 };
    if (source?.expectedVersion !== current.version) {
      return { kind: 'version_conflict', credentialId: id, setting: current };
    }
    const setting = { approvals: storedCards(source.approvals), version: current.version + 1 };
    cards.set(id, setting);
    return { kind: 'set', credentialId: id, setting };
  };
  const listedCards = (): unknown => ({
    kind: 'listed',
    agents: [...cards].map(([id, setting]) => ({
      credentialId: id,
      displayName: 'agent',
      approvals: setting.approvals,
      version: setting.version,
      state: record(setting.approvals)?.kind,
    })),
  });
  const invoke: CuratedConnection['invoke'] = async (operationId, input, identity) => {
    invoked.push({ operationId, input });
    if (operationId === options.failAt?.operationId) {
      throw options.failAt.failure(operationId, identity);
    }
    if (operationId === CONTROL_CHANGE_SAME_TERMS_OPERATION) {
      return { kind: 'previewed', sameTerms: options.sameTerms ?? null };
    }
    if (operationId === 'authority.control-change.create') {
      await options.beforeCreate?.();
      return {
        kind: 'accepted',
        sameTerms: null,
        request: {
          id: `ccr_${'7'.repeat(32)}`,
          recordVersion: 1,
          revisionDigest: digest,
          decisionEpoch: 1,
          proposal: (input as { readonly proposal: unknown }).proposal,
          assignment:
            assignedHumanId === null
              ? null
              : { version: 1, assignedHumanId, humanAuthorityEpoch: 2 },
        },
      };
    }
    if (operationId === 'authority.decision.begin') {
      return {
        kind: 'begun',
        challengeId: 'challenge-1',
        challenge: 'Y2hhbGxlbmdl',
        materialVersions: { recordVersion: 1, assignmentVersion: 1 },
        prompt: {
          kind: 'decision-prompt',
          requestVersion: 1,
          revisionDigest: digest,
          route: { assignmentVersion: 1 },
        },
      };
    }
    if (operationId === 'authority.decision.accept') {
      current = issued.shift() ?? current;
      return { kind: 'decided', outcome: 'accepted', credentialId: current };
    }
    if (operationId === 'authority.issuance-secret.reveal') {
      return (
        options.reveal?.() ?? {
          kind: 'revealed',
          credentialId: current,
          secret: secretFor(current),
        }
      );
    }
    if (operationId === 'identity.credentials.list') {
      return options.credentials?.() ?? { kind: 'credentials', credentials: [] };
    }
    if (operationId === 'messaging.channels.read' && options.channels !== undefined) {
      return { kind: 'channels', channels: options.channels };
    }
    if (operationId === 'relay.status.read' && options.relay !== undefined) {
      return { kind: 'status', relay: options.relay, phones: [] };
    }
    if (operationId === 'authority.card-approval-cap.read') {
      return options.cardCap?.() ?? { kind: 'cap', setting: { kind: 'unset', version: 0 } };
    }
    if (operationId === 'authority.agent-card-approvals.set') {
      return options.cardSet?.(input) ?? setCards(input);
    }
    if (operationId === 'authority.agent-card-approvals.list') {
      return options.agentCards?.() ?? listedCards();
    }
    if (operationId === 'identity.credential.revoke') {
      const id = text(record(input)?.credentialId) ?? '';
      return options.revoke?.(id) ?? { kind: 'revoked', credentialId: id, revocationVersion: 1 };
    }
    return { kind: 'unknown' };
  };
  return {
    invoked,
    connection: {
      capabilities: async () => ({ kind: 'capabilities' }),
      invoke,
      beginFreshChallenge: async () => ({ kind: 'unused' }),
      decisionSignature: () => 'decision-signature',
      lastRequestId: () => options.lastRequestId,
      sessionProof: () => ({}),
      session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
    },
  };
};
