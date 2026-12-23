import * as z from 'zod/mini';

import { holdCard } from './held-card.js';
import { connectHost } from './host.js';
import type { Advice } from './rulings.js';
import { shownCard } from './shown-card.js';
import { cardView, statusLine } from './view.js';

const NO_CARD: Advice = {
  tone: 'muted',
  text: 'Stendar shows no approval card for this result.',
};
const CANNOT_SHOW: Advice = {
  tone: 'warn',
  text: 'This app could not show the approval card.',
};

const StartedSchema = z.object({ error: z.optional(z.undefined()), result: z.looseObject({}) });

let holdsCard = false;

const show = (...nodes: readonly HTMLElement[]) => {
  document.querySelector('#card')?.replaceChildren(...nodes);
  resize();
};

const host = connectHost((toolResult) => {
  if (holdsCard) return;
  const shown = shownCard(toolResult);
  if (shown.kind !== 'card') {
    show(statusLine(shown.kind === 'no-card' ? NO_CARD : CANNOT_SHOW));
    return;
  }
  holdsCard = true;
  const view = cardView(shown.card);
  show(...view.nodes);
  const open = holdCard(shown.card, host.request, (state) => {
    view.draw(state);
    resize();
  });
  open(shown.permission);
});

const resize = () =>
  host.notify('ui/notifications/size-changed', {
    width: document.documentElement.scrollWidth,
    height: document.documentElement.scrollHeight,
  });

host.request(
  'ui/initialize',
  {
    protocolVersion: '2026-01-26',
    appCapabilities: {},
    clientInfo: { name: 'stendar-approval-card', version: '1.0.0' },
  },
  (reply) => {
    if (StartedSchema.safeParse(reply).success) host.notify('ui/notifications/initialized', {});
    else if (!holdsCard) show(statusLine(CANNOT_SHOW));
  },
);
