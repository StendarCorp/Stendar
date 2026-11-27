import { describe, expect, it } from 'vitest';
import {
  ValuationBasisSchema,
  parseDecimal,
  valueInControlCurrency,
  type ValuationBasis,
} from '@stendar/control/contracts';

const controlCurrency: ValuationBasis = { kind: 'control_currency' };
const parity: ValuationBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
};
const five = parseDecimal('5');

describe('valuation in control currency', () => {
  it('values five USD under the control currency basis and five USDC under stablecoin parity at five USD each', () => {
    expect(valueInControlCurrency({ asset: 'USD', amount: five, basis: controlCurrency })).toBe(
      '5',
    );
    expect(valueInControlCurrency({ asset: 'USDC', amount: five, basis: parity })).toBe('5');
    expect(
      valueInControlCurrency({ asset: 'USDC', amount: parseDecimal('1234.56'), basis: parity }),
    ).toBe('1234.56');
  });

  it('values no asset other than USD under the control currency basis and no asset other than USDC under parity', () => {
    for (const [asset, basis] of [
      ['USDT', controlCurrency],
      ['USDT', parity],
      ['USDC', controlCurrency],
      ['USD', parity],
      ['usdc', parity],
      ['usd', controlCurrency],
      ['BTC', controlCurrency],
    ] as const) {
      expect(valueInControlCurrency({ asset, amount: five, basis }), `${asset} ${basis.kind}`).toBe(
        null,
      );
    }
  });
});

describe('valuation basis schema', () => {
  it('accepts only the control currency basis and one-to-one USDC parity for the Coinbase connector', () => {
    expect(ValuationBasisSchema.safeParse(controlCurrency).success).toBe(true);
    expect(ValuationBasisSchema.safeParse(parity).success).toBe(true);
    for (const candidate of [
      { ...parity, asset: 'USDT' },
      { ...parity, connectorId: 'jupiter' },
      { ...parity, rate: '1.0' },
      { ...parity, rate: 1 },
      { ...parity, extra: true },
      { kind: 'control_currency', asset: 'USD' },
      { kind: 'market_price' },
      { kind: 'stablecoin_parity', asset: 'USDC', connectorId: 'coinbase-advanced-trade' },
    ]) {
      expect(ValuationBasisSchema.safeParse(candidate).success, JSON.stringify(candidate)).toBe(
        false,
      );
    }
  });
});
