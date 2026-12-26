import type { CardAnswer } from '@stendar/control/authority/proposals';

export const APP_CARD_META_KEY = 'stendar/approval-card';

export const APP_CARD_ANSWER_TOOL = 'stendar_approval_card_answer';

export interface AppCard {
  readonly token: string;
  readonly actionId: string;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly choices: readonly { readonly answer: CardAnswer; readonly title: string }[];
  readonly heading: string;
  readonly title: string;
  readonly lines: readonly { readonly label: string; readonly value: string }[];
  readonly consequences: string;
  readonly feeExplanation: string;
  readonly expiry: string;
  readonly notice: string;
  readonly commands: { readonly show: string; readonly decide: string };
}
