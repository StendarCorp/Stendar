import type { Rulings } from '../../../src/approval-card-page/rulings.js';

declare const rulings: Omit<Rulings['not_decided'], 'stale'>;

export const reasonWithoutRuling: Rulings['not_decided'] = rulings;
