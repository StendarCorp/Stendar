import { describe, expect, it } from 'vitest';
import { decisionsShownBeforeOffer } from '../src/scenarios/principal-owner-decisions.js';

const prompt = 'Offer this association to the agent? Type yes to continue: ';

const transcript = (rows: readonly string[]): string => [...rows, prompt].join('\n');

describe('principal owner decisions checks', () => {
  it('passes only when the card cap shows as a decision that asks only when it gives a linked credential more authority and the resume as one that asks each time, before the prompt', () => {
    const listed = [
      'The credential could make owner decisions for you in 2 operations:',
      '  authority.card-approval-cap.set, and asks you if it gives more authority',
      '  authority.emergency.resume, and asks you each time',
    ];
    expect(decisionsShownBeforeOffer(transcript(listed))).toEqual([]);
    expect(
      decisionsShownBeforeOffer(
        transcript([listed[0] ?? '', listed[1] ?? '', '  authority.emergency.resume']),
      ),
    ).toEqual(['the terms did not say that authority.emergency.resume asks the owner each time']);
    expect(
      decisionsShownBeforeOffer(
        transcript([
          listed[0] ?? '',
          '  authority.card-approval-cap.set, and asks you each time',
          listed[2] ?? '',
        ]),
      ),
    ).toEqual([
      'the terms did not list authority.card-approval-cap.set as a decision that asks only when it gives a linked credential more authority',
    ]);
    expect(decisionsShownBeforeOffer(listed.join('\n'))).toEqual([
      'the offer prompt was never shown',
    ]);
  });
});
