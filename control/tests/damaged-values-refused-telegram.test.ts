import { afterEach, describe, expect, it } from 'vitest';
import { removeFinancialDatabases } from './support/coordination-financial-harness.js';
import { REFUSED, tryWhatIsRefused } from './support/damaged-values-refused.js';

afterEach(() => {
  removeFinancialDatabases();
});

describe('a damaged stored value never permits what Stendar refuses', () => {
  it.each(REFUSED.filter(({ step }) => step.startsWith('approve two in Telegram')))(
    '$step, refused because of [$refusals], except $except',
    async (refused) => {
      const { undamaged, tried, permitted, named } = await tryWhatIsRefused(refused);

      expect(undamaged).toEqual([]);
      expect(tried).toBeGreaterThan(100);
      expect(permitted).toEqual(named);
    },
    120_000,
  );
});
