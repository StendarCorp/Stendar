import { assert, describe, expect, it } from 'vitest';
import { EffectFactsSchema, parseDecimal, type EffectFacts } from '@stendar/control/contracts';
import {
  StandingAuthorizationDocumentSchema,
  compareNarrowest,
  isSufficient,
  matchStandingAuthorization,
  remainingCapacity,
  selectNarrowest,
  standingAuthorizationId,
  type NarrowestCandidate,
  type StandingAuthorizationDocument,
  type StandingAuthorizationRemaining,
  type StandingAuthorizationSubject,
  type StandingAuthorizationWindowTotals,
} from '@stendar/control/authority/standing-authorizations';

const now = Date.parse('2026-10-08T12:00:00.000Z');
const proposer: StandingAuthorizationSubject = { principalKind: 'agent', principalId: 'agent_1' };

const grantInput = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  subject: { principalKind: 'agent', principalId: 'agent_1' },
  workspaceId: 'ws_1',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['acc_1', 'acc_2'] },
  instruments: { kind: 'list', values: ['inst_a', 'inst_b', 'inst_c'] },
  sides: { kind: 'list', values: ['buy'] },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: {
    kind: 'list',
    values: [
      { bindingId: 'venue', revision: 1 },
      { bindingId: 'venue', revision: 2 },
    ],
  },
  perActionNotional: { kind: 'bounded', amount: '5' },
  rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: 86_400_000 },
  rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: 86_400_000 },
  expiry: { kind: 'at', expiresAt: '2026-10-08T14:00:00.000Z' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
  ...overrides,
});

const grant = (overrides: Record<string, unknown> = {}): StandingAuthorizationDocument =>
  StandingAuthorizationDocumentSchema.parse(grantInput(overrides));

const facts = (overrides: Record<string, unknown> = {}): EffectFacts =>
  EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'ws_1',
    accountId: 'acc_1',
    instrumentIds: ['inst_a', 'inst_b'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'venue',
    bindingRevision: 2,
    capabilityDigest: 'a'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '5',
    count: 1,
    ...overrides,
  });

const match = (
  document: StandingAuthorizationDocument,
  options: {
    readonly facts?: EffectFacts;
    readonly proposer?: StandingAuthorizationSubject;
    readonly now?: number;
  } = {},
) =>
  matchStandingAuthorization({
    document,
    facts: options.facts ?? facts(),
    proposer: options.proposer ?? proposer,
    now: options.now ?? now,
  });

describe('standing authorization document schema', () => {
  it('rejects a document missing any field so that omission never widens authority', () => {
    const complete = grantInput();
    expect(StandingAuthorizationDocumentSchema.safeParse(complete).success).toBe(true);
    for (const field of Object.keys(complete)) {
      const withoutField = Object.fromEntries(
        Object.entries(complete).filter(([key]) => key !== field),
      );
      expect(StandingAuthorizationDocumentSchema.safeParse(withoutField).success, field).toBe(
        false,
      );
      expect(
        StandingAuthorizationDocumentSchema.safeParse({ ...complete, [field]: null }).success,
        field,
      ).toBe(false);
    }
  });

  it('rejects a variant missing any of its bound values so that no bound defaults', () => {
    const incompleteVariants: readonly Record<string, unknown>[] = [
      { subject: { principalKind: 'agent' } },
      { subject: { principalId: 'agent_1' } },
      { accounts: { kind: 'list' } },
      { accounts: {} },
      { perActionNotional: { kind: 'bounded' } },
      { rollingNotional: { kind: 'bounded', amount: '10' } },
      { rollingNotional: { kind: 'bounded', windowMilliseconds: 86_400_000 } },
      { rollingCount: { kind: 'bounded', count: 2 } },
      { rollingCount: { kind: 'bounded', windowMilliseconds: 86_400_000 } },
      { expiry: { kind: 'at' } },
      { uncertainty: { kind: 'bounded', notional: '1' } },
      { uncertainty: { kind: 'bounded', graceMilliseconds: 0 } },
    ];
    for (const overrides of incompleteVariants) {
      expect(
        StandingAuthorizationDocumentSchema.safeParse(grantInput(overrides)).success,
        JSON.stringify(overrides),
      ).toBe(false);
    }
  });

  it('rejects empty, unsorted, duplicate, and wildcard-carrying filter lists', () => {
    const invalidFilters: readonly Record<string, unknown>[] = [
      { accounts: { kind: 'list', values: [] } },
      { accounts: { kind: 'list', values: ['acc_2', 'acc_1'] } },
      { instruments: { kind: 'list', values: ['inst_a', 'inst_a'] } },
      { sides: { kind: 'list', values: ['sell', 'buy'] } },
      { executionPostures: { kind: 'list', values: ['verification_fixture', 'paper_mode'] } },
      { accounts: { kind: 'any', values: ['acc_1'] } },
      { accounts: { kind: 'all' } },
      { sides: { kind: 'list', values: ['hold'] } },
    ];
    for (const overrides of invalidFilters) {
      expect(
        StandingAuthorizationDocumentSchema.safeParse(grantInput(overrides)).success,
        JSON.stringify(overrides),
      ).toBe(false);
    }
  });

  it('requires execution bindings sorted by binding ID then revision without duplicates', () => {
    const bindings = (values: readonly { bindingId: string; revision: number }[]) =>
      StandingAuthorizationDocumentSchema.safeParse(
        grantInput({ executionBindings: { kind: 'list', values } }),
      ).success;
    expect(
      bindings([
        { bindingId: 'alpha', revision: 3 },
        { bindingId: 'venue', revision: 1 },
        { bindingId: 'venue', revision: 2 },
      ]),
    ).toBe(true);
    expect(
      bindings([
        { bindingId: 'venue', revision: 2 },
        { bindingId: 'venue', revision: 1 },
      ]),
    ).toBe(false);
    expect(
      bindings([
        { bindingId: 'venue', revision: 1 },
        { bindingId: 'alpha', revision: 3 },
      ]),
    ).toBe(false);
    expect(
      bindings([
        { bindingId: 'venue', revision: 1 },
        { bindingId: 'venue', revision: 1 },
      ]),
    ).toBe(false);
  });

  it('rejects unknown fields and variants outside the M3 contract', () => {
    const invalidDocuments: readonly Record<string, unknown>[] = [
      grantInput({ note: 'extra' }),
      grantInput({ composition: { kind: 'composable' } }),
      grantInput({ subject: { principalKind: 'human', principalId: 'human_1' } }),
      grantInput({ perActionNotional: { kind: 'bounded', amount: '-1' } }),
      grantInput({ rollingCount: { kind: 'bounded', count: 0, windowMilliseconds: 86_400_000 } }),
      grantInput({ rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: 0 } }),
      grantInput({ expiry: { kind: 'at', expiresAt: '2026-10-08 14:00' } }),
      grantInput({ uncertainty: { kind: 'bounded', notional: '1', graceMilliseconds: -1 } }),
    ];
    for (const document of invalidDocuments) {
      expect(StandingAuthorizationDocumentSchema.safeParse(document).success).toBe(false);
    }
  });
});

describe('standing authorization identifiers', () => {
  it('accept only the sta prefix followed by 32 lowercase hex digits', () => {
    const valid = `sta_${'0123456789abcdef'.repeat(2)}`;
    expect(standingAuthorizationId(valid)).toBe(valid);
    for (const invalid of [
      `ccr_${'0'.repeat(32)}`,
      `sta_${'0'.repeat(31)}`,
      `sta_${'0'.repeat(33)}`,
      `sta_${'A'.repeat(32)}`,
      `STA_${'0'.repeat(32)}`,
    ]) {
      expect(() => standingAuthorizationId(invalid), invalid).toThrow(TypeError);
    }
  });
});

describe('standing authorization matching', () => {
  it('matches when every listed condition accepts the facts, proposer, and time', () => {
    expect(match(grant())).toEqual({ kind: 'match' });
  });

  it('matches explicit any filters, unbounded per-action notional, and no expiry', () => {
    const broad = grant({
      accounts: { kind: 'any' },
      instruments: { kind: 'any' },
      sides: { kind: 'any' },
      executionPostures: { kind: 'any' },
      executionBindings: { kind: 'any' },
      perActionNotional: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
    });
    expect(
      match(broad, {
        facts: facts({
          accountId: 'acc_9',
          instrumentIds: ['inst_x', 'inst_y'],
          side: 'sell',
          executionPosture: 'live_rail',
          bindingId: 'other',
          bindingRevision: 7,
          worstCaseNotional: '1000000',
        }),
        now: Date.parse('2999-01-01T00:00:00.000Z'),
      }),
    ).toEqual({ kind: 'match' });
  });

  it.each([
    {
      condition: 'a different principal ID',
      field: 'subject',
      document: grant(),
      proposer: { principalKind: 'agent', principalId: 'agent_2' },
    },
    {
      condition: 'a different principal kind with the same ID',
      field: 'subject',
      document: grant(),
      proposer: { principalKind: 'automation', principalId: 'agent_1' },
    },
    {
      condition: 'another workspace',
      field: 'workspaceId',
      document: grant({ workspaceId: 'ws_2' }),
    },
    {
      condition: 'another effect type',
      field: 'effectType',
      document: grant({ effectType: 'transfer' }),
    },
    {
      condition: 'an account outside the list',
      field: 'accounts',
      document: grant({ accounts: { kind: 'list', values: ['acc_2'] } }),
    },
    {
      condition: 'one of two instruments outside the list',
      field: 'instruments',
      document: grant({ instruments: { kind: 'list', values: ['inst_a'] } }),
    },
    {
      condition: 'a side outside the list',
      field: 'sides',
      document: grant({ sides: { kind: 'list', values: ['sell'] } }),
    },
    {
      condition: 'a posture outside the list',
      field: 'executionPostures',
      document: grant({ executionPostures: { kind: 'list', values: ['paper_mode'] } }),
    },
    {
      condition: 'a binding ID outside the list',
      field: 'executionBindings',
      document: grant({
        executionBindings: { kind: 'list', values: [{ bindingId: 'other', revision: 2 }] },
      }),
    },
    {
      condition: 'a binding revision outside the list for the same binding ID',
      field: 'executionBindings',
      document: grant({
        executionBindings: {
          kind: 'list',
          values: [
            { bindingId: 'venue', revision: 1 },
            { bindingId: 'venue', revision: 3 },
          ],
        },
      }),
    },
    {
      condition: 'worst-case notional above the per-action amount',
      field: 'perActionNotional',
      document: grant({ perActionNotional: { kind: 'bounded', amount: '4.99' } }),
    },
    {
      condition: 'an expiry before now',
      field: 'expiry',
      document: grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T11:59:59.999Z' } }),
    },
  ] as const)(
    'returns no_match naming $field for a grant that fails only on $condition',
    ({ field, document, ...options }) => {
      const result = match(document, 'proposer' in options ? { proposer: options.proposer } : {});
      expect(result).toEqual({ kind: 'no_match', field });
    },
  );

  it('matches worst-case notional exactly equal to the per-action amount', () => {
    expect(
      match(grant({ perActionNotional: { kind: 'bounded', amount: '7.25' } }), {
        facts: facts({ worstCaseNotional: '7.25' }),
      }),
    ).toEqual({ kind: 'match' });
  });

  it('rejects a per-action notional that is not the explicit bounded or unbounded variant so a missing kind cannot match a worst case of 1000000', () => {
    const wide = facts({ worstCaseNotional: '1000000' });
    const invalidPerAction: readonly Record<string, unknown>[] = [
      { amount: '5' },
      { kind: 'capped', amount: '5' },
    ];
    for (const perActionNotional of invalidPerAction) {
      expect(
        StandingAuthorizationDocumentSchema.safeParse(grantInput({ perActionNotional })).success,
        JSON.stringify(perActionNotional),
      ).toBe(false);
      const document: StandingAuthorizationDocument = {
        ...grant(),
        perActionNotional: perActionNotional as StandingAuthorizationDocument['perActionNotional'],
      };
      expect(() => match(document, { facts: wide }), JSON.stringify(perActionNotional)).toThrow(
        TypeError,
      );
    }
    expect(match(grant({ perActionNotional: { kind: 'unbounded' } }), { facts: wide })).toEqual({
      kind: 'match',
    });
    expect(
      match(grant({ perActionNotional: { kind: 'bounded', amount: '5' } }), { facts: wide }),
    ).toEqual({ kind: 'no_match', field: 'perActionNotional' });
  });

  it('refuses a non-finite clock instead of matching a grant that expired at 2026-10-08T11:00:00.000Z', () => {
    const document = grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T11:00:00.000Z' } });
    expect(match(document, { now: Date.parse('2026-10-08T12:00:00.000Z') })).toEqual({
      kind: 'no_match',
      field: 'expiry',
    });
    expect(() => match(document, { now: Number.NEGATIVE_INFINITY })).toThrow(TypeError);
  });

  it('does not match a grant expiring exactly at now', () => {
    expect(match(grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T12:00:00.000Z' } }))).toEqual(
      { kind: 'no_match', field: 'expiry' },
    );
    expect(match(grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T12:00:00.001Z' } }))).toEqual(
      { kind: 'match' },
    );
  });

  it('compares expiry as an instant when the timestamp carries an offset', () => {
    expect(
      match(grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T14:00:00.000+02:00' } })),
    ).toEqual({ kind: 'no_match', field: 'expiry' });
    expect(
      match(grant({ expiry: { kind: 'at', expiresAt: '2026-10-08T07:30:00.000-05:00' } })),
    ).toEqual({ kind: 'match' });
  });

  it('rejects an expiry the document schema rejects so Date.parse cannot match it or prefer it to no expiry', () => {
    const invalidExpiries = [
      'January 1, 2099',
      '2099-01-01T00:00:00',
      '2099-01-01T00:00:00.000z',
      '2099-01-01 00:00:00.000Z',
      '2099-01-01',
      '01/01/2099',
      '2099-01-01T24:00:00.000Z',
    ];
    const noExpiry = grant({ expiry: { kind: 'no_expiry' } });
    const unboundedRemaining: StandingAuthorizationRemaining = {
      notional: { kind: 'unbounded' },
      count: { kind: 'unbounded' },
    };
    for (const expiresAt of invalidExpiries) {
      expect(
        StandingAuthorizationDocumentSchema.safeParse(
          grantInput({ expiry: { kind: 'at', expiresAt } }),
        ).success,
        expiresAt,
      ).toBe(false);
      const document: StandingAuthorizationDocument = {
        ...grant(),
        expiry: { kind: 'at', expiresAt },
      };
      expect(() => match(document), expiresAt).toThrow(TypeError);
      expect(
        () =>
          selectNarrowest([
            { sequence: 2, document, remaining: unboundedRemaining },
            { sequence: 1, document: noExpiry, remaining: unboundedRemaining },
          ]),
        expiresAt,
      ).toThrow(TypeError);
    }
  });

  it('refuses an effect that names no instrument instead of matching a grant limited to inst_a', () => {
    const document = grant({ instruments: { kind: 'list', values: ['inst_a'] } });
    const unnamed = { ...facts(), instrumentIds: [] };
    expect(() => match(document, { facts: unnamed })).toThrow(TypeError);
  });

  it('names the first failed condition when several conditions fail', () => {
    const document = grant({
      accounts: { kind: 'list', values: ['acc_2'] },
      perActionNotional: { kind: 'bounded', amount: '1' },
      expiry: { kind: 'at', expiresAt: '2026-10-08T11:00:00.000Z' },
    });
    expect(match(document)).toEqual({ kind: 'no_match', field: 'accounts' });
  });
});

describe('standing authorization capacity', () => {
  const totals = (notional: string, count: number) => ({ notional: parseDecimal(notional), count });

  it('leaves 4 of a rolling notional of 10 after a window total of 6', () => {
    expect(remainingCapacity({ document: grant(), totals: totals('6', 0) }).notional).toEqual({
      kind: 'bounded',
      amount: '4',
    });
  });

  it('is sufficient for a worst case of 4 and not for 4.01 when 4 remains', () => {
    const window = { document: grant(), totals: totals('6', 0) };
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '4' }) })).toBe(true);
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '4.01' }) })).toBe(false);
  });

  it('leaves 0 of a rolling count of 2 after a window total of 2 and is then insufficient', () => {
    const window = { document: grant(), totals: totals('0', 2) };
    expect(remainingCapacity(window).count).toEqual({ kind: 'bounded', count: 0 });
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '0' }) })).toBe(false);
  });

  it('refuses an effect count of 0 instead of treating a remaining count of 0 as sufficient', () => {
    const zeroCount = { ...facts({ worstCaseNotional: '0' }), count: 0 };
    expect(() =>
      isSufficient({ document: grant(), totals: totals('0', 2), facts: zeroCount }),
    ).toThrow(TypeError);
  });

  it('shows remaining capacity floored at zero when recorded usage exceeds the bound, and then covers not even a zero-notional action', () => {
    const window = { document: grant(), totals: totals('10.01', 0) };
    expect(remainingCapacity(window)).toEqual({
      notional: { kind: 'bounded', amount: '0' },
      count: { kind: 'bounded', count: 2 },
    });
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '0' }) })).toBe(false);
    expect(
      isSufficient({
        document: grant(),
        totals: totals('10', 0),
        facts: facts({ worstCaseNotional: '0' }),
      }),
    ).toBe(true);
  });

  it('rejects a window count outside 0 through the maximum safe integer so a rolling count of 2 cannot become sufficient for 7 actions', () => {
    const document = grant();
    const effect = facts({ count: 7, worstCaseNotional: '0' });
    for (const count of [-5, 1.5, Number.POSITIVE_INFINITY]) {
      expect(
        () =>
          isSufficient({
            document,
            totals: { notional: parseDecimal('0'), count },
            facts: effect,
          }),
        String(count),
      ).toThrow(TypeError);
    }
  });

  it('rejects a rolling count that is not the explicit bounded or unbounded variant so a negative window count cannot make it sufficient for 7 actions', () => {
    const effect = facts({ count: 7, worstCaseNotional: '0' });
    const limited = (count: number): StandingAuthorizationDocument => {
      const document = grant();
      assert(
        Reflect.set(document, 'rollingCount', {
          kind: 'limited',
          count,
          windowMilliseconds: 86_400_000,
        }),
      );
      return document;
    };
    const attempt = (count: number) =>
      isSufficient({ document: limited(count), totals: totals('0', -5), facts: effect });
    expect(() => attempt(2)).toThrow(TypeError);
    expect(() => attempt(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    const unbounded = {
      document: grant({ rollingCount: { kind: 'unbounded' } }),
      totals: totals('0', -5),
    };
    expect(remainingCapacity(unbounded).count).toEqual({ kind: 'unbounded' });
    expect(isSufficient({ ...unbounded, facts: effect })).toBe(true);
  });

  it('rejects a bounded rolling count that is not a positive safe integer so Infinity cannot be sufficient for 7 actions', () => {
    const effect = facts({ count: 7, worstCaseNotional: '0' });
    for (const count of [
      Number.POSITIVE_INFINITY,
      Number.NaN,
      0,
      1.5,
      -1,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const document: StandingAuthorizationDocument = {
        ...grant(),
        rollingCount: { kind: 'bounded', count, windowMilliseconds: 86_400_000 },
      };
      expect(
        () => isSufficient({ document, totals: totals('0', 0), facts: effect }),
        String(count),
      ).toThrow(TypeError);
    }
  });

  it('rejects a bounded notional with one extra fractional digit so it cannot match or cover a worst case of 10', () => {
    const inflated = '5.9999999999999999999';
    const canonical = '5.999999999999999999';
    const perAction = (amount: string): StandingAuthorizationDocument => ({
      ...grant(),
      perActionNotional: {
        kind: 'bounded',
        amount,
      } as StandingAuthorizationDocument['perActionNotional'],
    });
    const rolling = (amount: string): StandingAuthorizationDocument => ({
      ...grant(),
      rollingNotional: {
        kind: 'bounded',
        amount,
        windowMilliseconds: 86_400_000,
      } as StandingAuthorizationDocument['rollingNotional'],
    });
    const unboundedRemaining: StandingAuthorizationRemaining = {
      notional: { kind: 'unbounded' },
      count: { kind: 'unbounded' },
    };
    expect(() => match(perAction(inflated), { facts: facts({ worstCaseNotional: '10' }) })).toThrow(
      TypeError,
    );
    expect(match(perAction(canonical), { facts: facts({ worstCaseNotional: '10' }) })).toEqual({
      kind: 'no_match',
      field: 'perActionNotional',
    });
    const coversTen = (amount: string) =>
      isSufficient({
        document: rolling(amount),
        totals: totals('0', 0),
        facts: facts({ worstCaseNotional: '10', count: 1 }),
      });
    expect(() => coversTen(inflated)).toThrow(TypeError);
    expect(coversTen(canonical)).toBe(false);
    expect(() =>
      compareNarrowest(
        { sequence: 1, document: perAction(inflated), remaining: unboundedRemaining },
        { sequence: 2, document: perAction('10'), remaining: unboundedRemaining },
      ),
    ).toThrow(TypeError);
    expect(
      compareNarrowest(
        { sequence: 1, document: perAction(canonical), remaining: unboundedRemaining },
        { sequence: 2, document: perAction('10'), remaining: unboundedRemaining },
      ),
    ).toBeLessThan(0);
  });

  it('rejects a remaining notional with one extra fractional digit so it cannot lose selection to remaining 10', () => {
    const inflated = '5.9999999999999999999';
    const canonical = '5.999999999999999999';
    const document = grant({
      perActionNotional: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
    });
    const remainingFor = (amount: string): StandingAuthorizationRemaining =>
      ({
        notional: { kind: 'bounded', amount },
        count: { kind: 'unbounded' },
      }) as StandingAuthorizationRemaining;
    const candidate = (sequence: number, amount: string) => ({
      sequence,
      document,
      remaining: remainingFor(amount),
    });
    expect(() => selectNarrowest([candidate(1, inflated), candidate(2, '10')])).toThrow(TypeError);
    expect(() => selectNarrowest([candidate(2, '10'), candidate(1, inflated)])).toThrow(TypeError);
    expect(selectNarrowest([candidate(1, canonical), candidate(2, '10')])?.sequence).toBe(1);
    expect(selectNarrowest([candidate(2, '10'), candidate(1, canonical)])?.sequence).toBe(1);
  });

  it('rejects a window notional that is not a canonical decimal so a negative or blank total cannot widen a rolling notional of 10', () => {
    const document = grant();
    const attempt = (notional: string, worstCaseNotional: string) =>
      isSufficient({
        document,
        totals: { notional, count: 0 } as StandingAuthorizationWindowTotals,
        facts: facts({ worstCaseNotional, count: 1 }),
      });
    expect(() => attempt('-5', '15')).toThrow(TypeError);
    expect(() => attempt('', '10')).toThrow(TypeError);
  });

  it('keeps unbounded rolling bounds unbounded and sufficient for any facts', () => {
    const window = {
      document: grant({
        rollingNotional: { kind: 'unbounded' },
        rollingCount: { kind: 'unbounded' },
      }),
      totals: totals('999999', 999),
    };
    expect(remainingCapacity(window)).toEqual({
      notional: { kind: 'unbounded' },
      count: { kind: 'unbounded' },
    });
    expect(
      isSufficient({ ...window, facts: facts({ worstCaseNotional: '1000000', count: 5 }) }),
    ).toBe(true);
  });

  it('requires both remaining notional and remaining count to cover the facts', () => {
    const window = { document: grant(), totals: totals('0', 1) };
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '10', count: 1 }) })).toBe(
      true,
    );
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '10', count: 2 }) })).toBe(
      false,
    );
    expect(isSufficient({ ...window, facts: facts({ worstCaseNotional: '10.5', count: 1 }) })).toBe(
      false,
    );
  });
});

describe('narrowest standing authorization selection', () => {
  type Candidate = NarrowestCandidate & { readonly name: string };

  const boundedRemaining = (amount: string): StandingAuthorizationRemaining => ({
    notional: { kind: 'bounded', amount: parseDecimal(amount) },
    count: { kind: 'bounded', count: 1 },
  });
  const unboundedRemaining: StandingAuthorizationRemaining = {
    notional: { kind: 'unbounded' },
    count: { kind: 'unbounded' },
  };
  const oneAny = { sides: { kind: 'any' } };

  const fewestAny: Candidate = {
    name: 'fewestAny',
    sequence: 5,
    document: grant({
      perActionNotional: { kind: 'unbounded' },
      rollingNotional: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
    }),
    remaining: unboundedRemaining,
  };
  const smallestPerAction: Candidate = {
    name: 'smallestPerAction',
    sequence: 4,
    document: grant({
      ...oneAny,
      perActionNotional: { kind: 'bounded', amount: '5' },
      rollingNotional: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
    }),
    remaining: unboundedRemaining,
  };
  const smallestRemaining: Candidate = {
    name: 'smallestRemaining',
    sequence: 3,
    document: grant({
      ...oneAny,
      perActionNotional: { kind: 'bounded', amount: '8' },
      expiry: { kind: 'no_expiry' },
    }),
    remaining: boundedRemaining('20'),
  };
  const earliestExpiry: Candidate = {
    name: 'earliestExpiry',
    sequence: 2,
    document: grant({
      ...oneAny,
      perActionNotional: { kind: 'bounded', amount: '8' },
      expiry: { kind: 'at', expiresAt: '2026-10-08T13:00:00.000Z' },
    }),
    remaining: boundedRemaining('30'),
  };
  const lastStanding: Candidate = {
    name: 'lastStanding',
    sequence: 1,
    document: grant({
      ...oneAny,
      perActionNotional: { kind: 'bounded', amount: '8' },
      expiry: { kind: 'at', expiresAt: '2026-10-08T14:00:00.000Z' },
    }),
    remaining: boundedRemaining('30'),
  };

  const selectInEveryOrder = (orders: readonly (readonly Candidate[])[]) =>
    orders.map((order) => selectNarrowest(order)?.name);

  it('selects the narrowest of five candidates at each comparator step regardless of input order', () => {
    expect(
      selectInEveryOrder([
        [smallestRemaining, fewestAny, lastStanding, smallestPerAction, earliestExpiry],
        [lastStanding, earliestExpiry, smallestRemaining, smallestPerAction, fewestAny],
        [smallestPerAction, lastStanding, fewestAny, earliestExpiry, smallestRemaining],
      ]),
    ).toEqual(['fewestAny', 'fewestAny', 'fewestAny']);
    expect(
      selectInEveryOrder([
        [earliestExpiry, smallestPerAction, lastStanding, smallestRemaining],
        [lastStanding, smallestRemaining, earliestExpiry, smallestPerAction],
        [smallestRemaining, earliestExpiry, smallestPerAction, lastStanding],
      ]),
    ).toEqual(['smallestPerAction', 'smallestPerAction', 'smallestPerAction']);
    expect(
      selectInEveryOrder([
        [lastStanding, smallestRemaining, earliestExpiry],
        [earliestExpiry, lastStanding, smallestRemaining],
        [smallestRemaining, earliestExpiry, lastStanding],
      ]),
    ).toEqual(['smallestRemaining', 'smallestRemaining', 'smallestRemaining']);
    expect(
      selectInEveryOrder([
        [lastStanding, earliestExpiry],
        [earliestExpiry, lastStanding],
        [lastStanding, earliestExpiry],
      ]),
    ).toEqual(['earliestExpiry', 'earliestExpiry', 'earliestExpiry']);
  });

  it('breaks a tie on every earlier step by the lower sequence regardless of input order', () => {
    const later: Candidate = { ...lastStanding, name: 'later', sequence: 9 };
    const earlier: Candidate = { ...lastStanding, name: 'earlier', sequence: 3 };
    const latest: Candidate = { ...lastStanding, name: 'latest', sequence: 12 };
    expect(
      selectInEveryOrder([
        [later, earlier, latest],
        [latest, later, earlier],
        [earlier, latest, later],
      ]),
    ).toEqual(['earlier', 'earlier', 'earlier']);
  });

  it('orders bounded per-action notional before unbounded per-action notional', () => {
    const unbounded: Candidate = {
      ...smallestPerAction,
      name: 'unbounded',
      sequence: 1,
      document: grant({ ...oneAny, perActionNotional: { kind: 'unbounded' } }),
    };
    const bounded: Candidate = {
      ...smallestPerAction,
      name: 'bounded',
      sequence: 2,
      document: grant({ ...oneAny, perActionNotional: { kind: 'bounded', amount: '1000' } }),
    };
    expect(compareNarrowest(bounded, unbounded)).toBeLessThan(0);
    expect(compareNarrowest(unbounded, bounded)).toBeGreaterThan(0);
  });

  it('orders bounded remaining rolling notional before unbounded remaining notional', () => {
    const unbounded: Candidate = {
      ...smallestRemaining,
      name: 'unbounded',
      sequence: 1,
      remaining: unboundedRemaining,
    };
    const bounded: Candidate = {
      ...smallestRemaining,
      name: 'bounded',
      sequence: 2,
      remaining: boundedRemaining('1000'),
    };
    expect(compareNarrowest(bounded, unbounded)).toBeLessThan(0);
    expect(compareNarrowest(unbounded, bounded)).toBeGreaterThan(0);
  });

  it('orders a dated expiry before no expiry and compares dated expiries as instants', () => {
    const noExpiry: Candidate = {
      ...lastStanding,
      name: 'noExpiry',
      sequence: 1,
      document: grant({
        ...oneAny,
        perActionNotional: { kind: 'bounded', amount: '8' },
        expiry: { kind: 'no_expiry' },
      }),
    };
    const farFuture: Candidate = {
      ...lastStanding,
      name: 'farFuture',
      sequence: 2,
      document: grant({
        ...oneAny,
        perActionNotional: { kind: 'bounded', amount: '8' },
        expiry: { kind: 'at', expiresAt: '2999-01-01T00:00:00.000Z' },
      }),
    };
    const offsetEarlier: Candidate = {
      ...lastStanding,
      name: 'offsetEarlier',
      sequence: 3,
      document: grant({
        ...oneAny,
        perActionNotional: { kind: 'bounded', amount: '8' },
        expiry: { kind: 'at', expiresAt: '2026-10-08T15:30:00.000+02:00' },
      }),
    };
    expect(compareNarrowest(farFuture, noExpiry)).toBeLessThan(0);
    expect(compareNarrowest(noExpiry, farFuture)).toBeGreaterThan(0);
    expect(compareNarrowest(offsetEarlier, lastStanding)).toBeLessThan(0);
  });

  it('returns null when no candidate is supplied', () => {
    expect(selectNarrowest([])).toBeNull();
  });

  it('rejects candidates that share a sequence because input order would decide the winner', () => {
    expect(() => selectNarrowest([lastStanding, { ...earliestExpiry, sequence: 1 }])).toThrow(
      TypeError,
    );
  });

  it('rejects a sequence that is not a finite safe integer in either input order so that order cannot choose the winner', () => {
    const finite = { ...lastStanding, name: 'one', sequence: 1 };
    for (const sequence of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const invalid = { ...lastStanding, name: 'invalid', sequence };
      expect(() => selectNarrowest([invalid, finite]), String(sequence)).toThrow(TypeError);
      expect(() => selectNarrowest([finite, invalid]), String(sequence)).toThrow(TypeError);
    }
  });
});
