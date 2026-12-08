import { describe, expect, it } from 'vitest';
import { parseAgentCredentialName } from '@stendar/control/lifecycle';
import {
  remoteNames,
  remoteTokenObservations,
  type RemoteTokenEntry,
} from '../src/integration/remote-token-report.js';

const failing = (code: string) => ({
  readdir: () => Promise.reject(Object.assign(new Error(code), { code })),
});

describe('the remote names doctor and list report', () => {
  it('names each remote token file in order and skips credentials and other files', async () => {
    const reader = {
      readdir: () =>
        Promise.resolve([
          'web-agent.remote-token',
          'grok-bot.credential',
          'grok-bot.remote-token',
          'notes.txt',
          'Bad Name.remote-token',
        ]),
    };

    await expect(remoteNames('/agent-credentials', reader)).resolves.toEqual([
      'grok-bot',
      'web-agent',
    ]);
  });

  it('reports no remote for a missing directory and fails for an unreadable one', async () => {
    await expect(remoteNames('/agent-credentials', failing('ENOENT'))).resolves.toEqual([]);
    await expect(remoteNames('/agent-credentials', failing('EACCES'))).rejects.toThrow('EACCES');
  });
});

describe('the remote token doctor rows', () => {
  const now = Date.parse('2026-11-27T00:00:00.000Z');
  const name = parseAgentCredentialName('grok-bot');
  if (name === undefined) throw new Error('fixture credential name is invalid');
  const entry = (tokenExpiresAt: string): RemoteTokenEntry => ({
    name,
    account: undefined,
    token: {
      kind: 'read',
      record: {
        version: 1,
        sha256: 'a'.repeat(64),
        createdAt: '2026-11-01T00:00:00.000Z',
        expiresAt: tokenExpiresAt,
      },
    },
    credential: { kind: 'held', credentialId: 'cred-1' },
  });
  const credential = (expiresAt: string, revoked = false) => [
    {
      id: 'cred-1',
      principalId: undefined,
      scopes: ['actions:read'],
      expiresAt,
      revoked,
      osAccountUid: undefined,
    },
  ];
  const causeOf = (tokenExpiresAt: string, credentials: ReturnType<typeof credential>) =>
    remoteTokenObservations({ kind: 'read', entries: [entry(tokenExpiresAt)] }, credentials, now)
      .map((observation) => [observation.cause, observation.state])
      .at(0);

  it('asks for a new credential, not a rotation, once the credential expires within 7 days', () => {
    expect(causeOf('2026-12-01T00:00:00.000Z', credential('2026-12-01T00:00:00.000Z'))).toEqual([
      'remote_token_credential_expiring',
      'expiring',
    ]);
    expect(causeOf('2026-11-26T00:00:00.000Z', credential('2026-12-01T00:00:00.000Z'))).toEqual([
      'remote_token_credential_expiring',
      'expired',
    ]);
  });

  it('names the inactive credential before an expired token, since rotate refuses it', () => {
    expect(causeOf('2026-11-20T00:00:00.000Z', credential('2026-11-20T00:00:00.000Z'))).toEqual([
      'remote_token_credential_inactive',
      'expired',
    ]);
    expect(
      causeOf('2026-11-20T00:00:00.000Z', credential('2027-01-20T00:00:00.000Z', true)),
    ).toEqual(['remote_token_credential_inactive', 'revoked']);
  });

  it('asks for a rotation while the credential outlasts the warning', () => {
    expect(causeOf('2026-12-01T00:00:00.000Z', credential('2027-01-20T00:00:00.000Z'))).toEqual([
      'remote_token_expiring',
      'expiring',
    ]);
    expect(causeOf('2026-11-26T00:00:00.000Z', credential('2027-01-20T00:00:00.000Z'))).toEqual([
      'remote_token_expired',
      'expired',
    ]);
    expect(causeOf('2026-12-20T00:00:00.000Z', credential('2027-01-20T00:00:00.000Z'))).toEqual([
      'remote_token_active',
      'active',
    ]);
  });
});
