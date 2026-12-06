import { describe, expect, it } from 'vitest';
import {
  consentTransition,
  phraseStep,
  type ConsentEvent,
  type ConsentState,
} from '../src/integration/consent-prompt.js';
import { nothingReadBeforeThePrompt } from '../src/integration/secret-input.js';
import { literal } from '../src/integration/terminal-terms.js';

const typedYes: ConsentEvent = {
  kind: 'read',
  typed: { kind: 'answered', answer: 'yes' },
  readable: true,
};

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
});
