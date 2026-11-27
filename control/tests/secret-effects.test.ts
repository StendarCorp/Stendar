import { describe, expect, it } from 'vitest';
import {
  SECRET_EFFECT_KINDS,
  SECRET_EFFECT_STATES,
  isAllowedSecretEffectMove,
  isTerminalSecretEffectState,
  providerRequestTarget,
  secretEffectRecoveryStep,
  type SecretEffectRecoveryStep,
  type SecretEffectKind,
  type SecretEffectState,
} from '@stendar/control/resources';

const allowedMoveRows: readonly {
  readonly kind: SecretEffectKind;
  readonly from: SecretEffectState;
  readonly to: readonly SecretEffectState[];
}[] = [
  { kind: 'import', from: 'intended', to: ['applied', 'abandoned', 'removed'] },
  { kind: 'import', from: 'abandoned', to: ['removed'] },
  { kind: 'delete', from: 'intended', to: ['removed'] },
];

const terminalStateRows: readonly {
  readonly kind: SecretEffectKind;
  readonly terminal: readonly SecretEffectState[];
}[] = [
  { kind: 'import', terminal: ['applied', 'removed'] },
  { kind: 'delete', terminal: ['removed'] },
];

const either = [true, false] as const;

const recoveryRows: readonly {
  readonly claim: string;
  readonly effects: readonly {
    readonly kind: SecretEffectKind;
    readonly state: SecretEffectState;
  }[];
  readonly referenced: readonly boolean[];
  readonly listed: readonly boolean[];
  readonly step: SecretEffectRecoveryStep;
}[] = [
  {
    claim: 'an import intent that committed state references is marked applied',
    effects: [{ kind: 'import', state: 'intended' }],
    referenced: [true],
    listed: either,
    step: 'mark_applied',
  },
  {
    claim:
      'an unreferenced import intent whose handle custody lists is deleted, then marked removed',
    effects: [{ kind: 'import', state: 'intended' }],
    referenced: [false],
    listed: [true],
    step: 'delete_then_mark_removed',
  },
  {
    claim: 'an unreferenced import intent whose handle custody does not list is marked removed',
    effects: [{ kind: 'import', state: 'intended' }],
    referenced: [false],
    listed: [false],
    step: 'mark_removed',
  },
  {
    claim:
      'an unreferenced abandoned import whose handle custody lists is deleted, then marked removed',
    effects: [{ kind: 'import', state: 'abandoned' }],
    referenced: [false],
    listed: [true],
    step: 'delete_then_mark_removed',
  },
  {
    claim:
      'an abandoned import whose handle committed state references and custody lists is left alone',
    effects: [{ kind: 'import', state: 'abandoned' }],
    referenced: [true],
    listed: [true],
    step: 'none',
  },
  {
    claim: 'an abandoned import whose handle custody does not list is marked removed',
    effects: [{ kind: 'import', state: 'abandoned' }],
    referenced: either,
    listed: [false],
    step: 'mark_removed',
  },
  {
    claim:
      'an unreferenced deletion intent whose handle custody lists is deleted, then marked removed',
    effects: [{ kind: 'delete', state: 'intended' }],
    referenced: [false],
    listed: [true],
    step: 'delete_then_mark_removed',
  },
  {
    claim:
      'a deletion intent whose handle committed state references and custody lists is left alone',
    effects: [{ kind: 'delete', state: 'intended' }],
    referenced: [true],
    listed: [true],
    step: 'none',
  },
  {
    claim: 'a deletion intent whose handle custody does not list is marked removed',
    effects: [{ kind: 'delete', state: 'intended' }],
    referenced: either,
    listed: [false],
    step: 'mark_removed',
  },
  {
    claim: 'a terminal effect needs no recovery',
    effects: [
      { kind: 'import', state: 'applied' },
      { kind: 'import', state: 'removed' },
      { kind: 'delete', state: 'removed' },
    ],
    referenced: either,
    listed: either,
    step: 'none',
  },
  {
    claim: 'a deletion recorded as applied, which no allowed move reaches, is left alone',
    effects: [{ kind: 'delete', state: 'applied' }],
    referenced: either,
    listed: either,
    step: 'none',
  },
  {
    claim: 'a deletion recorded as abandoned, which no allowed move reaches, is left alone',
    effects: [{ kind: 'delete', state: 'abandoned' }],
    referenced: either,
    listed: either,
    step: 'none',
  },
];

describe('provider request target', () => {
  it('is the bare path when the request has no query', () => {
    expect(providerRequestTarget({ path: '/api/v3/brokerage/accounts', query: [] })).toBe(
      '/api/v3/brokerage/accounts',
    );
  });

  it('appends the query form-encoded in array order', () => {
    expect(
      providerRequestTarget({
        path: '/p',
        query: [
          ['limit', '250'],
          ['cursor', 'a b'],
        ],
      }),
    ).toBe('/p?limit=250&cursor=a+b');
  });

  it('keeps every value of a repeated key in array order', () => {
    expect(
      providerRequestTarget({
        path: '/p',
        query: [
          ['product_id', 'BTC-USD'],
          ['limit', '1'],
          ['product_id', 'ETH-USD'],
        ],
      }),
    ).toBe('/p?product_id=BTC-USD&limit=1&product_id=ETH-USD');
  });
});

describe('secret-effect moves', () => {
  it.each(
    allowedMoveRows.map(
      (row) =>
        [
          `allow ${row.kind} effects to move from ${row.from} to ${row.to.join(', ')}`,
          row,
        ] as const,
    ),
  )('%s', (_claim, row) => {
    for (const to of row.to) {
      expect(isAllowedSecretEffectMove(row.kind, row.from, to), `${row.from} -> ${to}`).toBe(true);
    }
  });

  it.each(SECRET_EFFECT_KINDS)(
    'refuse every %s-effect move between two states that the allowed-move table does not list',
    (kind) => {
      const refusedMoves = SECRET_EFFECT_STATES.flatMap((from) =>
        SECRET_EFFECT_STATES.map((to) => [from, to] as const),
      ).filter(
        ([from, to]) =>
          !allowedMoveRows.some(
            (row) => row.kind === kind && row.from === from && row.to.includes(to),
          ),
      );
      for (const [from, to] of refusedMoves) {
        expect(isAllowedSecretEffectMove(kind, from, to), `${from} -> ${to}`).toBe(false);
      }
    },
  );
});

describe('secret-effect terminal states', () => {
  it.each(
    terminalStateRows.map(
      (row) =>
        [
          `treat exactly ${row.terminal.join(' and ')} as terminal for ${row.kind} effects`,
          row,
        ] as const,
    ),
  )('%s', (_claim, row) => {
    expect(
      SECRET_EFFECT_STATES.filter((state) => isTerminalSecretEffectState(row.kind, state)),
    ).toEqual(row.terminal);
  });
});

describe('secret-effect startup recovery', () => {
  it.each(recoveryRows.map((row) => [row.claim, row] as const))('%s', (_claim, row) => {
    for (const effect of row.effects) {
      for (const referencedByCommittedState of row.referenced) {
        for (const listedInCustody of row.listed) {
          expect(
            secretEffectRecoveryStep({
              ...effect,
              referencedByCommittedState,
              listedInCustody,
            }),
            JSON.stringify({ ...effect, referencedByCommittedState, listedInCustody }),
          ).toBe(row.step);
        }
      }
    }
  });
});
