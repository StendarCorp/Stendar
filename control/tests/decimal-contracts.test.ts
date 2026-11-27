import { describe, expect, it } from 'vitest';
import {
  EXECUTION_POSTURES,
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  addDecimal,
  compareDecimal,
  divideDecimal,
  maxDecimal,
  multiplyDecimal,
  parseDecimal,
  scaledToDecimal,
  subtractDecimal,
} from '@stendar/control/contracts';
import { matching } from '../../tests/matchers.js';

const decimal = (value: string) => parseDecimal(value);

const validEffectFacts = {
  effectType: 'exchange',
  workspaceId: 'workspace_01',
  accountId: 'account_01',
  instrumentIds: ['instrument_A', 'instrument_a'],
  side: 'buy' as const,
  executionPosture: 'verification_fixture' as const,
  bindingId: 'binding_01',
  bindingRevision: 1,
  capabilityDigest: 'a'.repeat(64),
  recoveryStrength: 'conclusive_lookup' as const,
  worstCaseNotional: '10.75',
  count: 1,
};

describe('decimal contracts', () => {
  it('accept canonical decimals and rejects alternate or out-of-range spellings', () => {
    for (const value of [
      '0',
      '1.5',
      '0.000000000000000001',
      '0.999999999999999999',
      '999999999999999999',
      '999999999999999999.999999999999999999',
    ]) {
      expect(DecimalSchema.safeParse(value).success, value).toBe(true);
    }

    for (const value of [
      '',
      '.',
      '.1',
      '00',
      '01',
      '1.',
      '1.0',
      '1.50',
      '-1',
      '+1',
      '1e3',
      ' 1',
      '1 ',
      '1000000000000000000',
      '0.0000000000000000001',
    ]) {
      expect(DecimalSchema.safeParse(value).success, value).toBe(false);
    }

    for (const value of [null, undefined, 0, 1, {}, []]) {
      expect(DecimalSchema.safeParse(value).success).toBe(false);
      expect(() => parseDecimal(value)).toThrow();
    }
  });

  it('adds decimal amounts exactly without binary floating-point loss', () => {
    expect(addDecimal(decimal('0'), decimal('0'))).toBe('0');
    expect(addDecimal(decimal('999999999999999999'), decimal('0'))).toBe('999999999999999999');
    expect(addDecimal(decimal('0.1'), decimal('0.2'))).toBe('0.3');
    expect(
      addDecimal(multiplyDecimal(decimal('10'), decimal('1.05'), 'floor'), decimal('0.25')),
    ).toBe('10.75');
    expect(addDecimal(decimal('0.999999999999999999'), decimal('0.000000000000000001'))).toBe('1');
  });

  it('rounds discarded positive division remainder only in ceiling mode', () => {
    expect(divideDecimal(decimal('0'), decimal('6'), 'ceiling')).toBe('0');
    expect(divideDecimal(decimal('1.5'), decimal('1'), 'floor')).toBe('1.5');
    expect(divideDecimal(decimal('6'), decimal('3'), 'ceiling')).toBe('2');
    expect(divideDecimal(decimal('6'), decimal('3'), 'floor')).toBe('2');
    expect(divideDecimal(decimal('5.92'), decimal('6'), 'ceiling')).toBe('0.986666666666666667');
    expect(divideDecimal(decimal('5.92'), decimal('6'), 'floor')).toBe('0.986666666666666666');
  });

  it('rejects negative subtraction with a typed domain error', () => {
    expect(() => subtractDecimal(decimal('1'), decimal('2'))).toThrow(
      matching.objectContaining({ code: 'NEGATIVE_RESULT' }),
    );
  });

  it('rejects division by zero with a typed domain error', () => {
    expect(() => divideDecimal(decimal('1'), decimal('0'), 'floor')).toThrow(
      matching.objectContaining({ code: 'DIVISION_BY_ZERO' }),
    );
  });

  it('rejects a runtime-invalid rounding mode with a typed domain error', () => {
    const runtimeRounding: unknown = 'nearest';
    expect(() =>
      multiplyDecimal(
        decimal('1'),
        decimal('1'),
        runtimeRounding as Parameters<typeof multiplyDecimal>[2],
      ),
    ).toThrow(matching.objectContaining({ code: 'INVALID_ROUNDING' }));
    expect(() =>
      divideDecimal(
        decimal('1'),
        decimal('1'),
        runtimeRounding as Parameters<typeof divideDecimal>[2],
      ),
    ).toThrow(matching.objectContaining({ code: 'INVALID_ROUNDING' }));
  });

  it('rejects arithmetic outputs outside the canonical decimal range', () => {
    const maximum = decimal('999999999999999999.999999999999999999');
    expect(() => addDecimal(maximum, decimal('0.000000000000000001'))).toThrow(
      matching.objectContaining({ code: 'OUT_OF_RANGE' }),
    );
    expect(() => multiplyDecimal(maximum, decimal('2'), 'floor')).toThrow(
      matching.objectContaining({ code: 'OUT_OF_RANGE' }),
    );
    expect(() => divideDecimal(maximum, decimal('0.000000000000000001'), 'floor')).toThrow(
      matching.objectContaining({ code: 'OUT_OF_RANGE' }),
    );
  });

  it('rejects a negative scaled decimal value', () => {
    expect(() => scaledToDecimal(-1n)).toThrow(
      matching.objectContaining({ code: 'NEGATIVE_SCALED_VALUE' }),
    );
  });

  it('compares canonical amounts and selects the larger by exact scaled value', () => {
    expect(compareDecimal(decimal('1'), decimal('1.000000000000000001'))).toBe(-1);
    expect(compareDecimal(decimal('1.000000000000000001'), decimal('1'))).toBe(1);
    expect(compareDecimal(decimal('1'), decimal('1'))).toBe(0);
    expect(maxDecimal(decimal('1.000000000000000001'), decimal('1'))).toBe('1.000000000000000001');
  });
});

describe('execution posture and effect facts contracts', () => {
  it('accepts exactly the four execution postures', () => {
    expect(EXECUTION_POSTURES).toEqual([
      'live_rail',
      'paper_mode',
      'local_simulation',
      'verification_fixture',
    ]);
    for (const posture of EXECUTION_POSTURES) {
      expect(ExecutionPostureSchema.parse(posture)).toBe(posture);
    }
    expect(ExecutionPostureSchema.safeParse('historical_simulation').success).toBe(false);
  });

  it('accepts strict effect facts with nonempty code-unit-sorted unique instruments', () => {
    expect(EffectFactsSchema.parse(validEffectFacts)).toEqual({
      ...validEffectFacts,
      worstCaseNotional: decimal('10.75'),
    });
  });

  it('accepts both sides and recovery strengths', () => {
    expect(EffectFactsSchema.safeParse({ ...validEffectFacts, side: 'sell' }).success).toBe(true);
    expect(
      EffectFactsSchema.safeParse({ ...validEffectFacts, recoveryStrength: 'none' }).success,
    ).toBe(true);
  });

  it('rejects empty, unsorted, or duplicate instrument identifiers', () => {
    for (const instrumentIds of [
      [],
      ['instrument_a', 'instrument_A'],
      ['instrument_a', 'instrument_a'],
      ['instrument_a', ''],
    ]) {
      expect(EffectFactsSchema.safeParse({ ...validEffectFacts, instrumentIds }).success).toBe(
        false,
      );
    }
  });

  it('rejects malformed effect type tokens', () => {
    for (const effectType of ['', 'Exchange', 'exchange trade', 'exchange.trade']) {
      expect(EffectFactsSchema.safeParse({ ...validEffectFacts, effectType }).success).toBe(false);
    }
  });

  it('rejects empty effect fact identifiers', () => {
    for (const value of [
      { ...validEffectFacts, workspaceId: '' },
      { ...validEffectFacts, accountId: '' },
      { ...validEffectFacts, bindingId: '' },
    ]) {
      expect(EffectFactsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects malformed capability digests', () => {
    for (const capabilityDigest of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
      expect(EffectFactsSchema.safeParse({ ...validEffectFacts, capabilityDigest }).success).toBe(
        false,
      );
    }
  });

  it('rejects unsafe, nonpositive, or noninteger binding revisions', () => {
    for (const bindingRevision of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(EffectFactsSchema.safeParse({ ...validEffectFacts, bindingRevision }).success).toBe(
        false,
      );
    }
  });

  it('rejects unsafe, nonpositive, or noninteger effect counts', () => {
    for (const count of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(EffectFactsSchema.safeParse({ ...validEffectFacts, count }).success).toBe(false);
    }
  });

  it('rejects an unknown execution posture', () => {
    expect(
      EffectFactsSchema.safeParse({ ...validEffectFacts, executionPosture: 'paper' }).success,
    ).toBe(false);
  });

  it('rejects an unknown side or recovery strength', () => {
    expect(EffectFactsSchema.safeParse({ ...validEffectFacts, side: 'hold' }).success).toBe(false);
    expect(
      EffectFactsSchema.safeParse({ ...validEffectFacts, recoveryStrength: 'best_effort' }).success,
    ).toBe(false);
  });

  it('rejects a noncanonical worst-case notional', () => {
    expect(
      EffectFactsSchema.safeParse({ ...validEffectFacts, worstCaseNotional: '10.750' }).success,
    ).toBe(false);
  });

  it('rejects an unknown effect facts key', () => {
    expect(EffectFactsSchema.safeParse({ ...validEffectFacts, extra: true }).success).toBe(false);
  });
});
