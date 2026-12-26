import { describe, expect, it } from 'vitest';
import {
  offerAuditFailures,
  termsShownBeforeOffer,
} from '../src/scenarios/principal-owner-unrestricted.js';

const prompt = 'Offer this association to the agent? Type yes to continue: ';
const expected = {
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
const input = { associationId: 'cra_1', credentialId: 'ncr_1', agentId: 'p1' };

describe('principal owner unrestricted checks', () => {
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
