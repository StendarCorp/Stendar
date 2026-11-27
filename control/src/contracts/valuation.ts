import type { Effect } from 'effect';
import { z } from 'zod';
import type { Decimal } from './decimal.js';
import { CONTROL_CURRENCY } from './execution-posture.js';

export const ValuationBasisSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('control_currency') }).strict(),
  z
    .object({
      kind: z.literal('stablecoin_parity'),
      asset: z.literal('USDC'),
      connectorId: z.literal('coinbase-advanced-trade'),
      rate: z.literal('1'),
    })
    .strict(),
]);

export type ValuationBasis = z.infer<typeof ValuationBasisSchema>;

export const STABLECOIN_PARITY_WARNING_CODE = 'stablecoin_parity_assumed';

export interface ValuationRuleReference {
  readonly kind: 'valuation_rule';
  readonly asset: string;
}

export const valueInControlCurrency = (input: {
  readonly asset: string;
  readonly amount: Decimal;
  readonly basis: ValuationBasis;
}): Decimal | null => {
  const { basis } = input;
  switch (basis.kind) {
    case 'control_currency':
      return input.asset === CONTROL_CURRENCY ? input.amount : null;
    case 'stablecoin_parity':
      return input.asset === basis.asset ? input.amount : null;
    default: {
      const unreachable: never = basis;
      throw new TypeError(`unknown valuation basis ${String(unreachable)}`);
    }
  }
};

export interface ValuationBasisReader {
  readonly basisFor: (input: {
    readonly asset: string;
    readonly connectorId: string | null;
  }) => Effect.Effect<ValuationBasis | null>;
}
