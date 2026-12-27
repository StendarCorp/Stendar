import { describe, expect, it } from 'vitest';
import {
  offerAuditFailures,
  principalOwnerUnrestrictedScenario,
  termsShownBeforeOffer,
} from '../src/scenarios/principal-owner-unrestricted.js';

const prompt = 'Offer this association to the agent? Type yes to continue: ';
const expected = {
  revision: 2,
  access: 'unrestricted',
  ownerId: 'h1',
  ownerAuthorityEpoch: 1,
  agentId: 'p1',
  agentDisplayName: 'Verifier unrestricted reader',
  credentialId: 'ncr_1',
  credentialIssuedAt: '2027-01-01T00:00:00.000Z',
  credentialScopes: ['audit:read'],
  credentialExpiresAt: '2027-01-08T00:00:00.000Z',
  expiresAt: '2027-01-31T00:00:00.000Z',
  operations: ['audit.read'],
};
const { operations, ...details } = expected;
const terms = { ...details, ownerView: operations };
const warning =
  'You confirm this offer on this computer. The audit records it as a same-computer confirmation, which is weaker than one from a separate device.';
const fields = [
  'Unrestricted owner association',
  'Agent: p1',
  'Agent name: "Verifier unrestricted reader"',
  'Credential: ncr_1',
  'Credential issued: 2027-01-01T00:00:00.000Z',
  'Credential scopes: audit:read',
  'Credential expires: 2027-01-08T00:00:00.000Z',
  'Association ends: 2027-01-31T00:00:00.000Z',
  'The agent could use your owner view in 1 operation:',
  '  audit.read',
  'It cannot change who owns this installation or make owner decisions for you.',
  warning,
];
const shown = [...fields, prompt].join('\r\n');

const record = (eventType: string, actorId: string | null, subjects: readonly string[] = []) => ({
  eventType,
  actorId,
  subjectCredentialIds: [...subjects],
});

const complete = [
  record('identity.human.enrolled', 'h1'),
  record('identity.owner.established', 'h1'),
  record('identity.owner.association.offer.created', 'h1', ['ncr_1']),
  record('identity.owner.association.offer.accepted', 'p1', ['ncr_1']),
  record('identity.owner.association.created', 'h1', ['ncr_1']),
  record('identity.owner.association.used', 'cra_1', ['ncr_1']),
];
const identity = { associationId: 'cra_1', credentialId: 'ncr_1', agentId: 'p1' };
const input = { ...identity, ownerId: 'h1' };

const pending = {
  offerId: 'cao_1',
  termsDigest: 'a'.repeat(64),
  confirmation: 'same-computer',
  state: 'pending',
  terms,
};
const association = {
  ...identity,
  access: 'unrestricted',
  state: 'active',
  effectiveScopes: ['audit:read'],
  sharedAccess: ['audit.read'],
  expiresAt: '2027-01-31T00:00:00.000Z',
  effectiveExpiresAt: '2027-01-08T00:00:00.000Z',
};
const receipt = {
  kind: 'accepted',
  offerId: pending.offerId,
  associationId: input.associationId,
  expiresAt: expected.expiresAt,
};
const unused = (): never => {
  throw new Error('Unexpected command in the unrestricted offer scenario');
};
const reply = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
const invoked = (output: unknown) => reply({ result: { kind: 'normalized-result', output } });

const checkViews = async (views: {
  readonly offered?: typeof pending;
  readonly inspected?: typeof pending;
  readonly listed?: typeof pending;
  readonly accepted?: typeof association;
  readonly receipt?: Omit<typeof receipt, 'expiresAt'> & { readonly expiresAt?: string | null };
  readonly acceptanceStatus?: number;
  readonly moreOffersAfterAcceptance?: boolean;
}) => {
  let accepted = false;
  const reader = {
    id: 'ncr_1',
    principalId: 'p1',
    issuedAt: '2027-01-01T00:00:00.000Z',
    scopes: ['audit:read'],
    expiresAt: '2027-01-08T00:00:00.000Z',
  };
  const results = await principalOwnerUnrestrictedScenario.phases.mutation?.({
    root: '/verify',
    scratchRoot: '/verify/scratch',
    evidenceRoot: '/verify/evidence',
    baseUrl: 'local-ipc',
    port: 0,
    daemonPid: 1,
    startupNonce: 'nonce',
    daemonToken: 'token',
    passphrase: 'passphrase',
    signal: new AbortController().signal,
    cli: { command: 'node', args: ['stendar.js'] },
    mcp: { command: 'node', args: ['stdio.js'] },
    restartDaemon: unused,
    runCliInInstallation: unused,
    startCli: unused,
    runProduct: unused,
    runProductWithInput: unused,
    writeEvidence: () => undefined,
    rememberSecret: () => undefined,
    runCliWithOutputDescriptor: async () => ({
      ...reply({ kind: 'credential-issued', credentialId: reader.id }),
      descriptor: 'reader',
    }),
    runTerminal: async () => ({
      ...reply({ kind: 'offered', offer: views.offered ?? pending }),
      transcript: shown,
    }),
    runCli: async ([command]) =>
      JSON.stringify(
        command === 'credential'
          ? { kind: 'credentials', credentials: [reader] }
          : { accepted: true, records: complete },
      ),
    runCliResult: async ([command, operationId, subject, body]) => {
      if (operationId === undefined) return unused();
      if (command === 'describe') {
        return reply({
          result: {
            kind: 'operation-described',
            contract: {
              revision: 'operation-reference.v1',
              kind: 'operation-reference',
              operationId,
              contractVersion: 1,
              inputDigest: 'a'.repeat(64),
              outputDigest: 'b'.repeat(64),
              contractDigest: 'c'.repeat(64),
            },
          },
        });
      }
      if (command === 'owner') {
        return subject === 'offers'
          ? reply({
              kind: 'listed',
              offers: accepted ? [] : [views.listed ?? pending],
              more: accepted && views.moreOffersAfterAcceptance === true,
            })
          : reply({
              kind: 'listed',
              associations: accepted ? [views.accepted ?? association] : [],
            });
      }
      switch (operationId) {
        case 'audit.read':
          return invoked({ accepted: true, records: accepted ? complete : [] });
        case 'identity.owner.association.offer.inspect':
          return invoked({ kind: 'offered', offer: views.inspected ?? pending });
        case 'identity.owner.association.offer.accept':
          if (!body?.includes(pending.termsDigest)) {
            return invoked({ kind: 'rejected', reason: 'terms-digest-mismatch', retryable: false });
          }
          accepted = true;
          return {
            ...invoked(views.receipt ?? receipt),
            status: views.acceptanceStatus ?? 0,
          };
        default:
          return unused();
      }
    },
  });
  return results?.filter((result) => result.status === 'failed').map((result) => result.id);
};

describe('principal owner unrestricted checks', () => {
  it('accepts consistent offer views and the earlier credential expiry', async () => {
    expect(await checkViews({})).toEqual([]);
  });

  it('rejects an empty page that reports more waiting offers after acceptance', async () => {
    expect(await checkViews({ moreOffersAfterAcceptance: true })).toEqual([
      'owner-unrestricted-owner-view',
    ]);
  });

  it.each([
    { receipt: { ...receipt, expiresAt: expected.credentialExpiresAt } },
    { receipt: { ...receipt, expiresAt: null } },
    { receipt: { kind: 'accepted', associationId: input.associationId, offerId: pending.offerId } },
    { acceptanceStatus: 1 },
  ])('rejects an invalid acceptance even when the owner listing is correct %j', async (change) => {
    expect(await checkViews(change)).toContain('owner-unrestricted-owner-view');
  });

  it('checks the owner against the audit even when every offer view agrees', async () => {
    const wrong = { ...pending, terms: { ...terms, ownerId: 'h2' } };
    expect(await checkViews({ offered: wrong, inspected: wrong, listed: wrong })).toEqual([
      'owner-unrestricted-attribution',
    ]);
  });

  it('checks the issued credential even if all offer views agree on the wrong recipient', async () => {
    const wrong = { ...pending, terms: { ...terms, agentId: 'p2' } };
    expect(await checkViews({ offered: wrong, inspected: wrong, listed: wrong })).toEqual([
      'owner-unrestricted-terms-confirmed',
      'owner-unrestricted-awaits-acceptance',
    ]);
  });

  describe.each(['inspected', 'listed'] as const)('the %s offer', (view) => {
    it.each([
      { agentId: 'p2' },
      { ownerView: ['action.read'] },
      { expiresAt: '2027-02-01T00:00:00.000Z' },
      { access: 'limited' },
      { ownerId: 'h2' },
    ])('rejects changed terms %j with the original digest', async (change) => {
      const offer = { ...pending, terms: { ...pending.terms, ...change } };
      expect(await checkViews({ [view]: offer })).toEqual(['owner-unrestricted-awaits-acceptance']);
    });
  });

  it.each([
    { sharedAccess: [] },
    { sharedAccess: ['audit.read', 'action.read'] },
    { effectiveExpiresAt: '2027-01-31T00:00:00.000Z' },
    { expiresAt: '2027-01-08T00:00:00.000Z' },
    { effectiveScopes: [] },
    { state: 'revoked' },
    { agentId: 'p2' },
  ])('rejects an inconsistent accepted association %j', async (change) => {
    expect(await checkViews({ accepted: { ...association, ...change } })).toEqual([
      'owner-unrestricted-owner-view',
    ]);
  });

  it('requires every term and the same-computer disclosure before the first prompt', () => {
    expect(termsShownBeforeOffer(shown, expected, terms)).toEqual([]);
    for (const field of fields) {
      const late = shown.replace(field, '') + field;
      expect(termsShownBeforeOffer(late, expected, terms), field).not.toEqual([]);
    }
    expect(termsShownBeforeOffer(`${prompt}\n${shown}`, expected, terms)).not.toEqual([]);
    expect(termsShownBeforeOffer('nothing', expected, terms)).toEqual([
      'the offer prompt was never shown',
    ]);
  });

  it('requires the full same-computer warning even when the terminal wraps it', () => {
    const wrapped = shown.replace(warning, `${warning.slice(0, 80)}\r\n${warning.slice(80)}`);
    expect(termsShownBeforeOffer(wrapped, expected, terms)).toEqual([]);
    const truncated = shown.replace(warning, 'You confirm this offer on this computer.');
    expect(termsShownBeforeOffer(truncated, expected, terms)).toEqual([
      'the same-computer confirmation was not disclosed',
    ]);
  });

  it('rejects extra, missing or substituted operations in the display and in the offer', () => {
    for (const ownerView of [
      ['audit.read', 'action.list'],
      ['audit.read', 'audit.read'],
      [],
      ['books.list'],
    ]) {
      const transcript = shown.replace('  audit.read', ownerView.map((id) => `  ${id}`).join('\n'));
      expect(termsShownBeforeOffer(transcript, expected, terms), ownerView.join()).not.toEqual([]);
      expect(termsShownBeforeOffer(shown, expected, { ...terms, ownerView })).not.toEqual([]);
    }
    expect(termsShownBeforeOffer(shown.replace('ncr_1', 'ncr_10'), expected, terms)).not.toEqual(
      [],
    );
    expect(termsShownBeforeOffer(shown, expected, { ...terms, agentId: 'other' })).not.toEqual([]);
  });

  it('rejects a different nonmember as the accepting agent', () => {
    const wrongAgent = complete.map((entry) =>
      entry.eventType === 'identity.owner.association.offer.accepted'
        ? record(entry.eventType, 'p2', ['ncr_1'])
        : entry,
    );
    expect(offerAuditFailures(wrongAgent, input)).toEqual([
      'the acceptance was not recorded once under the agent',
    ]);
  });

  it('passes attribution only when the owner offers, the agent accepts and each read for the owner names the association', () => {
    expect(offerAuditFailures(complete, input)).toEqual([]);
    expect(
      offerAuditFailures(
        complete.map((entry) =>
          entry.eventType === 'identity.owner.association.offer.accepted'
            ? record(entry.eventType, 'h1', ['ncr_1'])
            : entry,
        ),
        input,
      ),
    ).toEqual(['the acceptance was not recorded once under the agent']);
    expect(
      offerAuditFailures(
        complete.map((entry) =>
          entry.eventType === 'identity.owner.association.used'
            ? record(entry.eventType, 'h1', ['ncr_1'])
            : entry,
        ),
        input,
      ),
    ).toEqual(['a read for the owner was not attributed to the association']);
    expect(
      offerAuditFailures([...complete, record('identity.owner.established', 'h2')], input),
    ).toContain('the audit did not hold one owner');
    expect(
      offerAuditFailures(
        complete.filter((entry) => entry.eventType !== 'identity.owner.association.offer.created'),
        input,
      ),
    ).toEqual(['the offer was not recorded once under the owner']);
  });
});
