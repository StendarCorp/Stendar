import { describe, expect, it } from 'vitest';
import {
  offerAuditFailures,
  termsShownBeforeOffer,
} from '../src/scenarios/principal-owner-unrestricted.js';

const prompt = 'Offer this association to the agent? Type yes to continue: ';
const shown = [
  'Unrestricted owner association',
  'Credential: ncr_1',
  '  audit.read',
  '  action.list',
  'You confirm this offer on this computer. The audit records it as a same-computer confirmation.',
  prompt,
].join('\n');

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
const input = { associationId: 'cra_1', credentialId: 'ncr_1', agentId: null };

describe('principal owner unrestricted checks', () => {
  it('passes the shown terms only when the credential, every operation and the same-computer confirmation come before the prompt', () => {
    expect(
      termsShownBeforeOffer(shown, {
        credentialId: 'ncr_1',
        operations: ['audit.read', 'action.list'],
      }),
    ).toEqual([]);
    expect(
      termsShownBeforeOffer(shown, { credentialId: 'ncr_1', operations: ['books.list'] }),
    ).toEqual(['the terms did not list books.list']);
    expect(
      termsShownBeforeOffer(`${prompt}\nUnrestricted owner association ncr_1`, {
        credentialId: 'ncr_1',
        operations: [],
      }),
    ).toEqual([
      'the terms had no heading',
      'the terms did not name the credential',
      'the same-computer confirmation was not disclosed',
    ]);
    expect(termsShownBeforeOffer('nothing', { credentialId: 'ncr_1', operations: [] })).toEqual([
      'the offer prompt was never shown',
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
