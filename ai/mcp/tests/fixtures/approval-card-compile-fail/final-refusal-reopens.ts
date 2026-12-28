import type { Again, Rulings } from '../../../src/approval-card-page/rulings.js';

declare const again: Again;

export const finalRefusalReopens: Rulings['not_decided']['not_asking'] = () => again;
