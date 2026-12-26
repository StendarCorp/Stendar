import { afterEach, describe, expect, it } from 'vitest';
import { removeFinancialDatabases } from './support/coordination-financial-harness.js';
import { tablesWithoutRows } from './support/damaged-values.js';
import { REFUSED, tryWhatIsRefused } from './support/damaged-values-refused.js';

const NO_ROW_IN_THIS_FIXTURE = [
  'stendar_actions_restart_hold',
  'stendar_audit_evidence_manifests',
  'stendar_audit_evidence_signing_lineage',
  'stendar_authority_grants',
  'stendar_authority_messaging_refused_taps',
  'stendar_authority_paired_phone_challenges',
  'stendar_authority_proposal_card_decisions',
  'stendar_books_accounts',
  'stendar_books_acquisitions',
  'stendar_books_cash_observations',
  'stendar_books_contradictions',
  'stendar_books_fees',
  'stendar_books_fills',
  'stendar_books_holding_observations',
  'stendar_books_instruments',
  'stendar_books_orders',
  'stendar_identity_authentication_settings',
  'stendar_identity_credential_os_accounts',
  'stendar_lifecycle_activation_records',
  'stendar_lifecycle_installation_identity_generations',
  'stendar_lifecycle_migration_history',
];

afterEach(() => {
  removeFinancialDatabases();
});

describe('a damaged stored value never permits what Stendar refuses', () => {
  it.each(
    REFUSED.filter(
      ({ step }) => step !== 'start scheduled work' && !step.startsWith('approve two in Telegram'),
    ),
  )(
    '$step, refused because of [$refusals], except $except',
    async (refused) => {
      const { undamaged, tried, permitted, named } = await tryWhatIsRefused(refused);

      expect(undamaged).toEqual([]);
      expect(tried).toBeGreaterThan(100);
      expect(permitted).toEqual(named);
    },
    120_000,
  );

  it('is tried with every table that these tests fill, and with no other table left out unnoticed', async () => {
    expect(await tablesWithoutRows()).toEqual(NO_ROW_IN_THIS_FIXTURE);
  });
});
