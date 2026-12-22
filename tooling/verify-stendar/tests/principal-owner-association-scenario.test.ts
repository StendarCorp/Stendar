import { describe, expect, it } from 'vitest';
import {
  attributionFailures,
  ownViewFailures,
  ownerViewFailures,
} from '../src/scenarios/principal-owner-association.js';

const record = (eventType: string, actorId: string | null, subjects: readonly string[]) => ({
  eventType,
  actorId,
  subjectCredentialIds: [...subjects],
});

describe('principal owner association checks', () => {
  it("passes the owner's view only when it shows the member's enrollment", () => {
    expect(ownerViewFailures([record('identity.human.enrolled', 'h1', [])], 'ncr_1')).toEqual([]);
    expect(ownerViewFailures([record('audit.read', 'p1', ['ncr_1'])], 'ncr_1')).toEqual([
      "credential ncr_1 did not read the owner's view",
    ]);
  });

  it('passes the own view only when every record names the credential', () => {
    expect(ownViewFailures([record('x', null, ['ncr_1'])], 'ncr_1')).toEqual([]);
    expect(ownViewFailures([record('identity.human.enrolled', 'h1', [])], 'ncr_1')).toEqual([
      'credential ncr_1 read a record that is not its own',
    ]);
  });

  it('passes attribution only when every read for the owner names the association and the one credential', () => {
    const input = { associationId: 'cra_1', credentialId: 'ncr_1', memberIds: ['h1'] };
    expect(
      attributionFailures([record('identity.owner.association.used', 'cra_1', ['ncr_1'])], input),
    ).toEqual([]);
    expect(attributionFailures([], input)).toEqual(['no read for the owner was recorded']);
    for (const wrong of [
      record('identity.owner.association.used', 'h1', ['ncr_1']),
      record('identity.owner.association.used', 'p1', ['ncr_1']),
      record('identity.owner.association.used', 'cra_1', ['ncr_1', 'ncr_2']),
    ]) {
      expect(attributionFailures([wrong], input)).toEqual([
        'a read for the owner was not attributed to the association alone',
      ]);
    }
  });
});
