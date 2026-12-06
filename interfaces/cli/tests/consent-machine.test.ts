import { describe, expect, it } from 'vitest';
import {
  consentTransition,
  phraseStep,
  type ConsentEvent,
  type ConsentState,
} from '../src/integration/consent-prompt.js';
import { literal } from '../src/integration/terminal-terms.js';

const typedYes: ConsentEvent = {
  kind: 'read',
  typed: { kind: 'answered', answer: 'yes' },
  readable: true,
};

const yesStep = phraseStep({ shown: literal('Type yes: '), phrase: 'yes' });

const stepAhead: ConsentState = {
  kind: 'step-ahead',
  progress: {
    screens: [{ above: literal(''), steps: [yesStep] }],
    at: { screen: 0, step: 0 },
    step: yesStep,
    shown: 'new-screen',
  },
};

describe('the consent prompt state machine', () => {
  it('throws rather than take an answer while no prompt is on the screen', () => {
    const states: readonly ConsentState[] = [
      { kind: 'nothing-shown' },
      stepAhead,
      { kind: 'confirmed' },
    ];
    for (const state of states) {
      expect(() => consentTransition(state, typedYes), state.kind).toThrow(
        `A consent prompt that is ${state.kind} cannot take the event read.`,
      );
    }
  });
});
