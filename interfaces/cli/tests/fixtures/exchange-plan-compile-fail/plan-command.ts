import type { exchangePlanContract } from '@stendar/feature-exchange/assembly';
import type { ExchangeCommand } from '../../../src/integration/curated-exchange.js';

type PlanCommand = Extract<ExchangeCommand, { readonly kind: 'exchange-plan' }>;

declare const parsedPlan: ReturnType<typeof exchangePlanContract.input.parse>;
declare const flag: string;

export const validatedPlan: PlanCommand = { kind: 'exchange-plan', input: parsedPlan };

export const rawBaseAsset: PlanCommand = {
  kind: 'exchange-plan',
  input: {
    ...parsedPlan,
    baseAsset: flag,
  },
};
