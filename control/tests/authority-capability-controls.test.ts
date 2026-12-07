import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CAPABILITY_CONTROL_DOCUMENT_FIELDS,
  CapabilityControlsDecisionNotesShape,
  CapabilityControlsDocumentSchema,
  DEFAULT_CAPABILITY_CONTROLS,
  LIVE_EXECUTION_DISCLOSURE,
  WEAK_RECOVERY_DISCLOSURE,
  capabilityControlReference,
  capabilityControlsDecisionNotes,
  evaluateCapabilityControls,
  isNarrowerOrEqual,
  type CapabilityControlField,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import { parseDecimal } from '@stendar/control/contracts';

const permissive: CapabilityControlsDocument = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['limit', 'market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'ETH-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '100' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: 86_400_000 },
  },
  weakRecovery: 'accepted',
});

const document = (changes: Record<string, unknown>): CapabilityControlsDocument =>
  CapabilityControlsDocumentSchema.parse({ ...permissive, ...changes });

const withLimits = (changes: Record<string, unknown>): CapabilityControlsDocument =>
  document({ limits: { ...permissive.limits, ...changes } });

const order = {
  orderType: 'market' as const,
  instrumentId: 'BTC-USD',
  worstCaseNotional: parseDecimal('75.5'),
  requiredRecoveryStrength: 'none' as const,
};

describe('capability controls document', () => {
  it('the default document denies live execution: both flags off, no order types, an empty instrument list, every limit unset, and weak recovery refused', () => {
    expect(DEFAULT_CAPABILITY_CONTROLS).toStrictEqual({
      liveExecutionEnabled: false,
      allowLiveTrading: false,
      liveOrderTypes: [],
      instruments: { kind: 'list', instrumentIds: [] },
      limits: {
        perOrderNotional: { kind: 'unset' },
        rollingNotional: { kind: 'unset' },
        rollingOrderCount: { kind: 'unset' },
      },
      weakRecovery: 'refused',
      worstPriceMargin: '0.01',
    });
    expect(CapabilityControlsDocumentSchema.safeParse(DEFAULT_CAPABILITY_CONTROLS).success).toBe(
      true,
    );
  });

  it('a document stored before the worst-price margin existed reads with the default margin of 0.01', () => {
    const { worstPriceMargin: _margin, ...stored } = permissive;

    expect(CapabilityControlsDocumentSchema.parse(stored)).toStrictEqual({
      ...permissive,
      worstPriceMargin: '0.01',
    });
  });

  it.each([
    ['a zero margin', '0'],
    ['a margin of one', '1'],
    ['a margin above one', '1.5'],
    ['a negative margin', '-0.01'],
    ['a non-canonical margin', '0.010'],
    ['a numeric margin', 0.01],
  ])('the document schema rejects %s', (_case, worstPriceMargin) => {
    expect(
      CapabilityControlsDocumentSchema.safeParse({ ...permissive, worstPriceMargin }).success,
    ).toBe(false);
  });

  it.each([
    ['unsorted order types', { liveOrderTypes: ['market', 'limit'] }],
    ['duplicate order types', { liveOrderTypes: ['market', 'market'] }],
    ['an unknown order type', { liveOrderTypes: ['stop'] }],
    [
      'unsorted instruments',
      { instruments: { kind: 'list', instrumentIds: ['ETH-USD', 'BTC-USD'] } },
    ],
    [
      'duplicate instruments',
      { instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'BTC-USD'] } },
    ],
    ['a lowercase instrument', { instruments: { kind: 'list', instrumentIds: ['btc-usd'] } }],
    ['an instrument without a quote', { instruments: { kind: 'list', instrumentIds: ['BTC'] } }],
    [
      'an instrument with leading text',
      { instruments: { kind: 'list', instrumentIds: ['#BTC-USD'] } },
    ],
    [
      'an instrument with trailing text',
      { instruments: { kind: 'list', instrumentIds: ['BTC-USD#'] } },
    ],
    ['an instrument list on the any variant', { instruments: { kind: 'any', instrumentIds: [] } }],
    ['a missing field', { weakRecovery: undefined }],
    ['an unknown field', { expiresAt: '2027-01-01T00:00:00.000Z' }],
    ['an unknown weak-recovery value', { weakRecovery: 'allowed' }],
    ['a flag given as a number', { allowLiveTrading: 1 }],
  ])('the document schema rejects %s', (_case, changes) => {
    expect(CapabilityControlsDocumentSchema.safeParse({ ...permissive, ...changes }).success).toBe(
      false,
    );
  });

  it.each([
    ['a negative notional', { perOrderNotional: { kind: 'value', notional: '-1' } }],
    ['a non-canonical notional', { perOrderNotional: { kind: 'value', notional: '1.50' } }],
    ['a numeric notional', { perOrderNotional: { kind: 'value', notional: 100 } }],
    ['a zero window', { rollingNotional: { kind: 'value', notional: '1', windowMilliseconds: 0 } }],
    [
      'a fractional window',
      { rollingOrderCount: { kind: 'value', count: 1, windowMilliseconds: 1.5 } },
    ],
    ['a zero count', { rollingOrderCount: { kind: 'value', count: 0, windowMilliseconds: 1 } }],
    ['a rolling value without a window', { rollingNotional: { kind: 'value', notional: '1' } }],
    ['an extra key on unset', { perOrderNotional: { kind: 'unset', notional: '1' } }],
    ['an unknown limit kind', { perOrderNotional: { kind: 'bounded', notional: '1' } }],
    ['an unknown limit', { dailyNotional: { kind: 'unbounded' } }],
  ])('the document schema rejects a limit with %s', (_case, changes) => {
    expect(
      CapabilityControlsDocumentSchema.safeParse({
        ...permissive,
        limits: { ...permissive.limits, ...changes },
      }).success,
    ).toBe(false);
  });

  it('a capability control reference names the binding and the field that a denial points to', () => {
    expect(
      capabilityControlReference('con_0123456789abcdef0123456789abcdef', 'instruments'),
    ).toStrictEqual({
      kind: 'capability_control',
      bindingId: 'con_0123456789abcdef0123456789abcdef',
      field: 'instruments',
    });
  });
});

describe('capability controls evaluation', () => {
  it('a document that permits the order returns no failing field', () => {
    expect(evaluateCapabilityControls({ document: permissive, ...order })).toStrictEqual([]);
  });

  it('the defaults fail every field except weakRecovery for a conclusive-lookup plan, in field order', () => {
    expect(
      evaluateCapabilityControls({
        document: DEFAULT_CAPABILITY_CONTROLS,
        ...order,
        requiredRecoveryStrength: 'conclusive_lookup',
      }),
    ).toStrictEqual([
      'liveExecutionEnabled',
      'allowLiveTrading',
      'liveOrderTypes',
      'instruments',
      'limits.perOrderNotional',
      'limits.rollingNotional',
      'limits.rollingOrderCount',
    ]);
  });

  it('the defaults fail every field, in field order, for a weak-recovery plan', () => {
    expect(
      evaluateCapabilityControls({ document: DEFAULT_CAPABILITY_CONTROLS, ...order }),
    ).toStrictEqual([
      'liveExecutionEnabled',
      'allowLiveTrading',
      'liveOrderTypes',
      'instruments',
      'limits.perOrderNotional',
      'limits.rollingNotional',
      'limits.rollingOrderCount',
      'weakRecovery',
    ]);
  });

  it.each<[CapabilityControlField, string, CapabilityControlsDocument]>([
    ['liveExecutionEnabled', 'live execution is off', document({ liveExecutionEnabled: false })],
    ['allowLiveTrading', 'live trading is not allowed', document({ allowLiveTrading: false })],
    ['liveOrderTypes', 'only limit orders are listed', document({ liveOrderTypes: ['limit'] })],
    [
      'instruments',
      'the instrument is not listed',
      document({ instruments: { kind: 'list', instrumentIds: ['ETH-USD'] } }),
    ],
    [
      'limits.perOrderNotional',
      'the per-order limit is unset',
      withLimits({ perOrderNotional: { kind: 'unset' } }),
    ],
    [
      'limits.perOrderNotional',
      'the per-order limit is below the worst-case notional',
      withLimits({ perOrderNotional: { kind: 'value', notional: '75.49' } }),
    ],
    [
      'limits.rollingNotional',
      'the rolling notional limit is unset',
      withLimits({ rollingNotional: { kind: 'unset' } }),
    ],
    [
      'limits.rollingOrderCount',
      'the rolling order count is unset',
      withLimits({ rollingOrderCount: { kind: 'unset' } }),
    ],
    [
      'weakRecovery',
      'weak recovery is refused for a plan without conclusive lookup',
      document({ weakRecovery: 'refused' }),
    ],
  ])('%s fails alone when %s', (field, _case, candidate) => {
    expect(evaluateCapabilityControls({ document: candidate, ...order })).toStrictEqual([field]);
  });

  it('a per-order limit equal to the worst-case notional, an unbounded per-order limit, any instrument, rolling limits with values or unbounded, and refused weak recovery for a conclusive-lookup plan all pass', () => {
    for (const candidate of [
      withLimits({ perOrderNotional: { kind: 'value', notional: '75.5' } }),
      withLimits({ perOrderNotional: { kind: 'unbounded' } }),
      withLimits({
        rollingNotional: { kind: 'value', notional: '0.01', windowMilliseconds: 1 },
        rollingOrderCount: { kind: 'value', count: 1, windowMilliseconds: 1 },
      }),
      withLimits({
        rollingNotional: { kind: 'unbounded' },
        rollingOrderCount: { kind: 'unbounded' },
      }),
      document({ instruments: { kind: 'any' } }),
    ]) {
      expect(evaluateCapabilityControls({ document: candidate, ...order })).toStrictEqual([]);
    }
    expect(
      evaluateCapabilityControls({
        document: document({ weakRecovery: 'refused' }),
        ...order,
        requiredRecoveryStrength: 'conclusive_lookup',
      }),
    ).toStrictEqual([]);
  });

  it('a limit order passes only when limit is listed, and an instrument matches only by exact identifier', () => {
    const marketOnly = document({ liveOrderTypes: ['market'] });
    expect(
      evaluateCapabilityControls({ document: marketOnly, ...order, orderType: 'limit' }),
    ).toStrictEqual(['liveOrderTypes']);
    expect(
      evaluateCapabilityControls({ document: permissive, ...order, orderType: 'limit' }),
    ).toStrictEqual([]);
    for (const instrumentId of ['btc-usd', 'BTC-USDC', 'BTC', ' BTC-USD']) {
      expect(
        evaluateCapabilityControls({ document: permissive, ...order, instrumentId }),
        instrumentId,
      ).toStrictEqual(['instruments']);
    }
  });
});

describe('capability controls narrowness', () => {
  const narrowerPairs: readonly [string, CapabilityControlsDocument, CapabilityControlsDocument][] =
    [
      ['a flag from true to false', document({ liveExecutionEnabled: false }), permissive],
      ['the second flag from true to false', document({ allowLiveTrading: false }), permissive],
      ['order types that shrink', document({ liveOrderTypes: ['market'] }), permissive],
      ['order types that shrink to none', document({ liveOrderTypes: [] }), permissive],
      [
        'an instrument list that shrinks',
        document({ instruments: { kind: 'list', instrumentIds: ['ETH-USD'] } }),
        permissive,
      ],
      ['a list narrower than any', permissive, document({ instruments: { kind: 'any' } })],
      [
        'unset narrower than a value',
        withLimits({ perOrderNotional: { kind: 'unset' } }),
        permissive,
      ],
      [
        'unset narrower than unbounded',
        withLimits({ rollingOrderCount: { kind: 'unset' } }),
        withLimits({ rollingOrderCount: { kind: 'unbounded' } }),
      ],
      [
        'a value narrower than unbounded',
        permissive,
        withLimits({ rollingNotional: { kind: 'unbounded' } }),
      ],
      [
        'a lower per-order amount',
        withLimits({ perOrderNotional: { kind: 'value', notional: '99.99' } }),
        permissive,
      ],
      [
        'a lower rolling amount with the same window',
        withLimits({
          rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
        }),
        permissive,
      ],
      [
        'the same rolling amount with a longer window',
        withLimits({
          rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: 86_400_001 },
        }),
        permissive,
      ],
      [
        'a lower count with a longer window',
        withLimits({
          rollingOrderCount: { kind: 'value', count: 9, windowMilliseconds: 172_800_000 },
        }),
        permissive,
      ],
      ['refused narrower than accepted', document({ weakRecovery: 'refused' }), permissive],
      ['a smaller worst-price margin', document({ worstPriceMargin: '0.005' }), permissive],
      ['an identical document', permissive, permissive],
      ['the defaults under any document', DEFAULT_CAPABILITY_CONTROLS, permissive],
    ];

  it.each(narrowerPairs)('%s is narrower or equal', (_case, next, current) => {
    expect(isNarrowerOrEqual(next, current)).toBe(true);
  });

  it.each(narrowerPairs.filter(([name]) => name !== 'an identical document'))(
    'the reverse of %s is not narrower',
    (_case, next, current) => {
      expect(isNarrowerOrEqual(current, next)).toBe(false);
    },
  );

  it.each<[string, CapabilityControlsDocument, CapabilityControlsDocument]>([
    [
      'a lower rolling amount with a shorter window',
      withLimits({
        rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 3_600_000 },
      }),
      permissive,
    ],
    [
      'a lower count with a shorter window',
      withLimits({ rollingOrderCount: { kind: 'value', count: 5, windowMilliseconds: 60_000 } }),
      permissive,
    ],
    [
      'an instrument list that swaps one instrument for another',
      document({ instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'SOL-USD'] } }),
      permissive,
    ],
    [
      'order types that swap limit for market',
      document({ liveOrderTypes: ['market'] }),
      document({ liveOrderTypes: ['limit'] }),
    ],
    [
      'one field narrowed while another widens',
      document({ liveExecutionEnabled: false, instruments: { kind: 'any' } }),
      permissive,
    ],
  ])('%s is not narrower in either direction', (_case, next, current) => {
    expect(isNarrowerOrEqual(next, current)).toBe(false);
    expect(isNarrowerOrEqual(current, next)).toBe(false);
  });
});

describe('capability controls decision notes', () => {
  const notesSchema = z.object(CapabilityControlsDecisionNotesShape).strict();

  const withdrawnLiveText =
    'Live execution sends real orders to Coinbase with real money. Each order still needs your approval or a standing authorization, and every capability control must pass.';

  it.each([
    ['its code', { code: 'exchange.live.v1', version: 1, text: withdrawnLiveText }],
    ['the current code', { ...LIVE_EXECUTION_DISCLOSURE, text: withdrawnLiveText }],
  ])('the notes shape rejects the withdrawn live disclosure under %s', (_case, disclosure) => {
    expect(
      notesSchema.safeParse({ changes: { kind: 'not_compared' }, disclosures: [disclosure] })
        .success,
    ).toBe(false);
  });

  it('the notes shape accepts exactly the disclosures the decision notes can show', () => {
    const weakRecoveryStates = ['accepted', 'refused'] as const;
    const baselines = [
      null,
      ...weakRecoveryStates.map((weakRecovery) => document({ weakRecovery })),
    ];
    const shown = new Set(
      weakRecoveryStates
        .flatMap((weakRecovery) =>
          baselines.flatMap(
            (baseline) =>
              capabilityControlsDecisionNotes({ document: document({ weakRecovery }), baseline })
                .disclosures,
          ),
        )
        .map(({ code, version, text }) => JSON.stringify({ code, version, text })),
    );
    const accepted = CapabilityControlsDecisionNotesShape.disclosures.element.options.map(
      (option) =>
        JSON.stringify({
          code: option.shape.code.value,
          version: option.shape.version.value,
          text: option.shape.text.value,
        }),
    );

    expect(accepted.toSorted()).toStrictEqual([...shown].toSorted());
  });

  it.each<[CapabilityControlField, Record<string, unknown>]>([
    ['limits.perOrderNotional', { perOrderNotional: { kind: 'value', notional: '50' } }],
    [
      'limits.rollingNotional',
      { rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 } },
    ],
    [
      'limits.rollingOrderCount',
      { rollingOrderCount: { kind: 'value', count: 5, windowMilliseconds: 86_400_000 } },
    ],
  ])('a change to %s alone is the only field the notes name', (field, changes) => {
    const notes = capabilityControlsDecisionNotes({
      document: withLimits(changes),
      baseline: permissive,
    });

    expect(notes.changes).toStrictEqual({ kind: 'compared', fields: [field] });
  });

  it('a change to the worst-price margin alone is the only field the notes name', () => {
    const notes = capabilityControlsDecisionNotes({
      document: document({ worstPriceMargin: '0.02' }),
      baseline: permissive,
    });

    expect(notes.changes).toStrictEqual({ kind: 'compared', fields: ['worstPriceMargin'] });
    expect(notesSchema.safeParse(notes).success).toBe(true);
  });

  it('the notes shape accepts the notes the module produces with and without a baseline and with one or two disclosures', () => {
    const produced = [
      capabilityControlsDecisionNotes({ document: permissive, baseline: null }),
      capabilityControlsDecisionNotes({
        document: permissive,
        baseline: DEFAULT_CAPABILITY_CONTROLS,
      }),
      capabilityControlsDecisionNotes({
        document: document({ weakRecovery: 'refused' }),
        baseline: permissive,
      }),
      capabilityControlsDecisionNotes({
        document: withLimits({ perOrderNotional: { kind: 'value', notional: '50' } }),
        baseline: permissive,
      }),
    ];

    for (const notes of produced) {
      expect(notesSchema.safeParse(notes).success).toBe(true);
    }
  });

  it.each([
    [
      'more fields than the document has',
      {
        changes: {
          kind: 'compared',
          fields: [...CAPABILITY_CONTROL_DOCUMENT_FIELDS, 'weakRecovery'],
        },
        disclosures: [LIVE_EXECUTION_DISCLOSURE],
      },
    ],
    ['a blank change kind', { changes: { kind: '' }, disclosures: [LIVE_EXECUTION_DISCLOSURE] }],
    ['no disclosure', { changes: { kind: 'not_compared' }, disclosures: [] }],
    [
      'three disclosures',
      {
        changes: { kind: 'not_compared' },
        disclosures: [
          LIVE_EXECUTION_DISCLOSURE,
          WEAK_RECOVERY_DISCLOSURE,
          LIVE_EXECUTION_DISCLOSURE,
        ],
      },
    ],
  ])('the notes shape rejects %s', (_case, notes) => {
    expect(notesSchema.safeParse(notes).success).toBe(false);
  });
});
