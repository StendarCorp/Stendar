import type { AppCard } from '../app-card.js';
import type { CardState } from './held-card.js';
import type { Advice } from './rulings.js';

const element = (tag: string, className = '', text = ''): HTMLElement => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

export const statusLine = ({ tone, text }: Advice): HTMLElement =>
  element('p', `status ${tone}`, text);

export interface CardView {
  readonly nodes: readonly HTMLElement[];
  readonly draw: (state: CardState) => void;
}

export const cardView = (card: AppCard): CardView => {
  let answer: Extract<CardState, { readonly kind: 'open' }>['answer'] | undefined;
  const lines = element('dl', 'lines');
  for (const { label, value } of card.lines) {
    lines.append(element('dt', '', label), element('dd', '', value));
  }
  const buttons = card.choices.map((choice) => {
    const button = document.createElement('button');
    button.className = choice.answer;
    button.textContent = choice.title;
    button.type = 'button';
    button.addEventListener('click', ({ detail: clicksInARow }) => {
      if (clicksInARow <= 1) answer?.(choice.answer);
    });
    return button;
  });
  const actions = element('div', 'actions');
  actions.append(...buttons);
  const outcome = element('div', 'outcome');
  return {
    nodes: [
      element('p', 'eyebrow', card.heading),
      element('h1', '', card.title),
      lines,
      element('p', '', card.consequences),
      element('p', 'muted', card.feeExplanation),
      element('p', 'muted', card.expiry),
      element('p', 'notice', card.notice),
      actions,
      outcome,
    ],
    draw: (state) => {
      answer = state.kind === 'open' ? state.answer : undefined;
      for (const button of buttons) button.disabled = answer === undefined;
      const { advice } = state.kind === 'open' ? state.permission : state;
      outcome.replaceChildren(...(advice === undefined ? [] : [statusLine(advice)]));
    },
  };
};
