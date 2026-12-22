import { describe, expect, it } from 'vitest';
import {
  consentTransition,
  phraseStep,
  type ConsentEvent,
  type ConsentState,
} from '../src/integration/consent-prompt.js';
import { nothingReadBeforeThePrompt } from '../src/integration/secret-input.js';
import { literal } from '../src/integration/terminal-terms.js';

const typedYes = {
  kind: 'read',
  typed: { kind: 'answered', answer: 'yes' },
  terms: 'readable',
} as const satisfies ConsentEvent;

const yesStep = phraseStep({ shown: literal('Type yes: '), phrase: 'yes' });

const progress = {
  screens: [{ above: literal(''), steps: [yesStep, yesStep] }],
  at: { screen: 0, step: 1 },
  step: yesStep,
  shown: { visible: 'Type yes: yes\n', view: { screen: { rows: 24, columns: 80 }, width: 80 } },
};

const quiet = { typedAheadShown: false, nothingUnread: nothingReadBeforeThePrompt() };

describe('the consent prompt state machine', () => {
  it('throws rather than take an answer while no prompt is on the screen', () => {
    const states: readonly ConsentState[] = [
      { kind: 'nothing-shown' },
      { kind: 'laying-out', quiet },
      { kind: 'step-ahead', progress },
      { kind: 'fitting', progress, quiet },
      { kind: 'confirmed' },
    ];
    for (const state of states) {
      expect(() => consentTransition(state, typedYes), state.kind).toThrow(
        `A consent prompt that is ${state.kind} cannot take the event read.`,
      );
    }
  });

  it('returns to the first step of the screen, and confirms nothing, when the yes arrives with a signal that may have hidden the terms', () => {
    const reading: ConsentState = {
      kind: 'reading',
      progress,
      prompt: 'Type yes: ',
      counted: 'Type yes: yes',
      quiet,
    };

    expect(consentTransition(reading, { ...typedYes, terms: 'maybe-hidden' })).toMatchObject({
      kind: 'step-ahead',
      progress: { at: { screen: 0, step: 0 }, shown: 'same-screen-again' },
    });
  });
});
