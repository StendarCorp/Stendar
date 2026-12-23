import type { CardAnswer } from '@stendar/control/authority/proposals';

import { APP_CARD_ANSWER_TOOL, type AppCard } from '../app-card.js';
import type { HostRequest } from './host.js';
import { adviceWhileSending, rulingOn, type Advice, type Again } from './rulings.js';

export type CardState =
  | {
      readonly kind: 'open';
      readonly advice: Advice | undefined;
      readonly answer: (decision: CardAnswer) => void;
    }
  | { readonly kind: 'closed'; readonly advice: Advice };

export const holdCard = (
  card: AppCard,
  request: HostRequest,
  draw: (state: CardState) => void,
): void => {
  let current: CardState;
  const enter = (state: CardState) => {
    current = state;
    draw(state);
  };
  const open = (permission: Again | 'first showing') => {
    const state: CardState = {
      kind: 'open',
      advice: permission === 'first showing' ? undefined : permission.advice,
      answer: (decision) => {
        if (current !== state) return;
        enter({ kind: 'closed', advice: adviceWhileSending(card) });
        const { token, actionId, planDigest, materialDigest } = card;
        request(
          'tools/call',
          {
            name: APP_CARD_ANSWER_TOOL,
            arguments: { card: token, actionId, planDigest, materialDigest, decision },
          },
          (reply) => {
            const ruling = rulingOn(reply, { card, decision });
            if (ruling.kind === 'again') open(ruling);
            else enter({ kind: 'closed', advice: ruling.advice });
          },
        );
      },
    };
    enter(state);
  };
  open('first showing');
};
