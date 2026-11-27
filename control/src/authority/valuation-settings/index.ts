import { z } from 'zod';

export const VALUATION_SETTINGS_FACT_ID = 'authority.valuation-settings' as const;

export const BUILT_IN_VALUATION_SETTING = {
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  enabled: true,
} as const;

export const ValuationSettingSchema = z
  .object({
    asset: z.literal(BUILT_IN_VALUATION_SETTING.asset),
    connectorId: z.literal(BUILT_IN_VALUATION_SETTING.connectorId),
    enabled: z.boolean(),
    version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export type ValuationSetting = z.infer<typeof ValuationSettingSchema>;
