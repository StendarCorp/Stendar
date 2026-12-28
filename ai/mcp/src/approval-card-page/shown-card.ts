import * as z from 'zod/mini';

import { APP_CARD_META_KEY, type AppCard } from '../app-card.js';

const AppCardSchema = z.object({
  token: z.string(),
  actionId: z.string(),
  planDigest: z.string(),
  materialDigest: z.string(),
  choices: z.array(z.object({ answer: z.enum(['approve', 'reject']), title: z.string() })),
  heading: z.string(),
  title: z.string(),
  lines: z.array(z.object({ label: z.string(), value: z.string() })),
  consequences: z.string(),
  feeExplanation: z.string(),
  expiry: z.string(),
  notice: z.string(),
  commands: z.object({ show: z.string(), decide: z.string() }),
}) satisfies z.ZodMiniType<AppCard>;

const CardResultSchema = z.object({
  _meta: z.object({ [APP_CARD_META_KEY]: z.unknown() }),
});

const shownFirst = Symbol('the app showed this card for the first time');

export interface FirstShowing {
  readonly advice?: undefined;
  readonly [shownFirst]: true;
}

export type ShownCard =
  | { readonly kind: 'card'; readonly card: AppCard; readonly permission: FirstShowing }
  | { readonly kind: 'no-card' }
  | { readonly kind: 'unreadable' };

export const shownCard = (toolResult: unknown): ShownCard => {
  const carried = CardResultSchema.safeParse(toolResult).data?._meta[APP_CARD_META_KEY];
  if (carried === undefined) return { kind: 'no-card' };
  const card = AppCardSchema.safeParse(carried);
  return card.success
    ? { kind: 'card', card: card.data, permission: { [shownFirst]: true } }
    : { kind: 'unreadable' };
};
