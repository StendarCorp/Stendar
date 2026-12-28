import type { holdCard } from '../../../src/approval-card-page/held-card.js';
import type { Advice } from '../../../src/approval-card-page/rulings.js';

declare const open: ReturnType<typeof holdCard>;
declare const advice: Advice;

export const cardReopenedOnHostError = open({ advice });
