import { Writable } from 'node:stream';
import { record, text, type CuratedConnection } from '../src/integration/curated-support.js';
import type { WriteFailure } from './outcome-unknown.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';
import { requestedByAgent } from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

export const pastOutputBound = { kind: 'invocation-rejected', code: 'OUTPUT_TOO_LARGE' };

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
    readonly accept?: () => unknown;
    readonly revoke?: (credentialId: string) => unknown;
    readonly issued?: readonly string[];
    readonly beforeCreate?: () => Promise<void>;
    readonly failAt?: { readonly operationId: string; readonly failure: WriteFailure };
    readonly lastRequestId?: string;
    readonly agents?: readonly DaemonAgentCredential[];
    readonly credentials?: (input: unknown) => unknown;
    readonly channels?: readonly unknown[];
    readonly relay?: unknown;
    readonly sameTerms?: unknown;
    readonly agentCards?: (input: unknown) => unknown;
    readonly previousCards?: {
      readonly agents?: readonly unknown[];
      readonly expired?: readonly unknown[];
    };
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
  const revoked = new Set<string>();
  const issuedCards = new Map<string, string>();
  let proposed: DaemonAgentCredential | undefined;
  const known: DaemonAgentCredential[] = [...(options.agents ?? [])];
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
  const unrevoked = (entries: readonly unknown[] | undefined): readonly unknown[] =>
    (entries ?? []).filter((entry) => !revoked.has(text(record(entry)?.credentialId) ?? ''));
  const listedCards = (input: unknown): unknown => {
    const named = record(input)?.credentialIds;
    const wanted = (entries: readonly unknown[]): readonly unknown[] =>
      Array.isArray(named)
        ? entries.filter((entry) => named.includes(record(entry)?.credentialId))
        : entries;
    return {
      kind: 'listed',
      agents: wanted([
        ...unrevoked(options.previousCards?.agents),
        ...[...issuedCards]
          .filter(([id]) => !revoked.has(id))
          .map(([id, displayName]) => {
            const setting = cards.get(id) ?? { approvals: { kind: 'off' }, version: 0 };
            return {
              credentialId: id,
              displayName,
              approvals: setting.approvals,
              version: setting.version,
              state: record(setting.approvals)?.kind,
            };
          }),
      ]),
      expired: wanted(unrevoked(options.previousCards?.expired)),
    };
  };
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
      const proposal = record(record(input)?.proposal);
      const scopes = proposal?.scopes;
      const osAccount = record(proposal?.osAccount);
      const expiresAt = text(proposal?.expiresAt);
      proposed = {
        id: '',
        name: text(proposal?.displayName) ?? 'agent',
        scopes: Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === 'string') : [],
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(typeof osAccount?.uid === 'number' && typeof osAccount.name === 'string'
          ? { osAccount: { uid: osAccount.uid, name: osAccount.name } }
          : {}),
      };
      return {
        kind: 'accepted',
        sameTerms: null,
        request: {
          id: `ccr_${'7'.repeat(32)}`,
          recordVersion: 1,
          revisionDigest: digest,
          decisionEpoch: 1,
          requester: requestedByAgent,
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
      if (proposed !== undefined) {
        known.push({ ...proposed, id: current });
        if (proposed.scopes?.includes('actions:approve-on-card') === true) {
          issuedCards.set(current, proposed.name);
        }
      }
      return options.accept?.() ?? { kind: 'decided', outcome: 'accepted', credentialId: current };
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
      return options.credentials?.(input) ?? listedCredentials(known, revoked, record(input)?.only);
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
      return options.agentCards?.(input) ?? listedCards(input);
    }
    if (operationId === 'identity.credential.revoke') {
      const id = text(record(input)?.credentialId) ?? '';
      const answer = options.revoke?.(id) ?? {
        kind: 'revoked',
        credentialId: id,
        revocationVersion: 1,
      };
      if (record(answer)?.kind === 'revoked') revoked.add(id);
      return answer;
    }
    return { kind: 'unknown' };
  };
  return {
    invoked,
    connection: {
      client: unusedClient,
      capabilities: async () => ({ kind: 'capabilities' }),
      invoke,
      beginFreshChallenge: async () => ({ kind: 'unused' }),
      decisionSignature: () => 'decision-signature',
      lastRequestId: () => options.lastRequestId,
      reply: withoutReplies,
      sessionProof: () => ({}),
      session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
    },
  };
};

export interface DaemonAgentCredential {
  readonly id: string;
  readonly name: string;
  readonly expiresAt?: string;
  readonly osAccount?: { readonly uid: number; readonly name: string };
  readonly scopes?: readonly string[];
  readonly revoked?: boolean;
}

const principalIdOf = (index: number): string => `nhp_${String(index + 1).padStart(32, '0')}`;

const withinOnly = (credential: DaemonAgentCredential, only: unknown): boolean => {
  const requested = record(only);
  if (requested === undefined) return true;
  if (requested.kind === 'credential-ids') {
    const wanted = Array.isArray(requested.credentialIds) ? requested.credentialIds : [];
    return wanted.includes(credential.id);
  }
  const osAccount = record(requested.osAccount);
  return (
    credential.name === requested.displayName &&
    credential.osAccount?.uid === osAccount?.uid &&
    credential.osAccount?.name === osAccount?.name
  );
};

const listedCredentials = (
  credentials: readonly DaemonAgentCredential[],
  revoked: ReadonlySet<string>,
  only: unknown,
) => {
  const matching = credentials
    .map((credential, index) => ({
      id: credential.id,
      principalId: principalIdOf(index),
      scopes: credential.scopes ?? ['actions:approve-on-card', 'actions:read'],
      expiresAt: credential.expiresAt ?? '2027-01-15T12:00:00.000Z',
      issuedAt: '2026-10-15T12:00:00.000Z',
      revocationVersion: 1,
      revoked: credential.revoked === true || revoked.has(credential.id),
      ...(credential.osAccount === undefined ? {} : { osAccount: credential.osAccount }),
      matches: withinOnly(credential, only),
    }))
    .filter((listed) => listed.matches)
    .map(({ matches: _matches, ...listed }) => listed);
  if (record(only)?.kind !== 'agent-name') return { kind: 'credentials', credentials: matching };
  return {
    kind: 'credentials-under-name',
    credentials: matching.filter((listed) => !listed.revoked),
    revokedCredentialsExist: matching.some((listed) => listed.revoked),
  };
};

export const daemonAgentCredentials = (agents: readonly DaemonAgentCredential[]) => ({
  agents,
});

export const cardEntry = (credentialId: string, approvals: unknown, state: string) => ({
  credentialId,
  displayName: 'agent',
  approvals,
  version: 3,
  state,
});
