import type { Again, Rulings } from '../../../src/approval-card-page/rulings.js';

declare const again: Again;

export const uncertainOutcomeReopens: Rulings['outcome_unknown'] = () => again;
