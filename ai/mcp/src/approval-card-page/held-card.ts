import type { CardAnswer } from '@stendar/control/authority/proposals';

import { APP_CARD_ANSWER_TOOL, type AppCard } from '../app-card.js';
import type { HostRequest } from './host.js';
import { adviceWhileSending, rulingOn, type Advice, type Again } from './rulings.js';
import type { FirstShowing } from './shown-card.js';

export type Permission = FirstShowing | Again;

export type CardState =
  | {
      readonly kind: 'open';
      readonly permission: Permission;
      readonly answer: (decision: CardAnswer) => void;
    }
  | { readonly kind: 'closed'; readonly advice: Advice };

export const holdCard = (
  card: AppCard,
  request: HostRequest,
  draw: (state: CardState) => void,
): ((permission: Permission) => void) => {
  let current: CardState | undefined;
  const enter = (state: CardState) => {
    current = state;
    draw(state);
  };
  const open = (permission: Permission) => {
    const state: CardState = {
      kind: 'open',
      permission,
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
  return open;
};
