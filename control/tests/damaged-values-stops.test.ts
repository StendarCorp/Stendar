import { afterEach, describe, expect, it } from 'vitest';
import { removeFinancialDatabases } from './support/coordination-financial-harness.js';
import {
  auditSaysNothingOf,
  auditSaysOf,
  goesOnAfterAStop,
  halfDone,
  reachesOtherItems,
  stopsPrevented,
  tryEveryDamage,
} from './support/damaged-values.js';

const WHAT_THE_AUDIT_SAYS_AFTERWARDS = {
  'stendar_audit_chain_state.head_hash': ['recovered, unknown missing'],
  'stendar_audit_chain_state.next_ordinal': ['recovered, 0 missing'],
  'stendar_audit_chain_state.the row': ['recovered, unknown missing'],
  stendar_audit_records: ['broken by a modified-record', 'broken by a removed-record'],
};

const THE_PERMISSION_OF_THE_USER_TO_STOP = [
  'stendar_authority_emergency_grants.capability',
  'stendar_authority_emergency_grants.holder_human_id',
  'stendar_authority_emergency_grants.id',
  'stendar_authority_emergency_grants.scope_json',
  'stendar_authority_emergency_grants.scope_key',
  'stendar_authority_emergency_grants.scope_kind',
  'stendar_authority_emergency_grants.status',
];

const THE_SETTING_AND_IDENTITY_OF_THE_AGENT = [
  'stendar_authority_self_stop_settings.enabled',
  'stendar_identity_non_human_principals.id',
  'stendar_identity_non_human_principals.kind',
  'stendar_identity_non_human_principals.workspace_id',
];

const STOPS = [
  {
    step: 'stop everything',
    except: THE_PERMISSION_OF_THE_USER_TO_STOP,
  },
  {
    step: 'stop an agent by itself',
    except: THE_SETTING_AND_IDENTITY_OF_THE_AGENT,
  },
  {
    step: 'restart, then stop everything',
    except: THE_PERMISSION_OF_THE_USER_TO_STOP,
  },
] as const;

const tablesOf = (places: readonly string[]) => [
  ...new Set(places.map((place) => place.slice(0, place.indexOf('.')))),
];

afterEach(() => {
  removeFinancialDatabases();
});

describe('an emergency stop succeeds and holds with any other stored value damaged', () => {
  it.each(STOPS)(
    '$step, except with damage in $except',
    async ({ step, except }) => {
      const trials = await tryEveryDamage(step);

      expect(trials.undamaged.answer).toMatch(/stopped$/u);
      expect(trials.damaged.length).toBeGreaterThan(700);
      expect(stopsPrevented(trials)).toEqual(except);
      expect(goesOnAfterAStop(trials)).toEqual([]);
      expect(auditSaysNothingOf(trials)).toEqual([]);
      expect(auditSaysOf(trials)).toMatchObject(WHAT_THE_AUDIT_SAYS_AFTERWARDS);
      expect(reachesOtherItems(trials)).toEqual({
        fromSharedRecords: tablesOf(except),
        fromAnotherItem: [],
      });
      expect(halfDone(trials)).toEqual([]);
    },
    180_000,
  );

  it('cancels the work that an earlier stop holds, except with damage in the stop itself', async () => {
    const trials = await tryEveryDamage('clean up after a stop', { refusals: ['held by a stop'] });

    expect(trials.undamaged.items['healthy.granted']).toBe('cleaned up; cancelled emergency_stop');
    expect(reachesOtherItems(trials)).toEqual({
      fromSharedRecords: ['stendar_authority_emergency_standings'],
      fromAnotherItem: [],
    });
    expect(halfDone(trials)).toEqual([]);
  }, 120_000);
});
