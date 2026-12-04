import { describe, expect, it } from 'vitest';
import { propertyRunParameters } from './support/property-runs.js';
import { matching } from '../../../tests/matchers.js';

describe('property run seeds', () => {
  it('runs with one fixed seed when no seed is set', () => {
    const unset = propertyRunParameters(undefined);
    expect(unset.seed).toEqual(matching.any(Number));
    expect(propertyRunParameters('')).toEqual(unset);
  });

  it('lets fast-check draw a new seed when the setting is random', () => {
    expect(propertyRunParameters('random')).not.toHaveProperty('seed');
  });

  it('runs with the seed the setting names', () => {
    expect(propertyRunParameters('-2147483648').seed).toBe(-2147483648);
    expect(propertyRunParameters('2147483647').seed).toBe(2147483647);
  });

  it('runs the seeded and random counts a property names', () => {
    const runs = { seeded: 7, random: 31 };
    expect(propertyRunParameters(undefined, runs).numRuns).toBe(7);
    expect(propertyRunParameters('42', runs).numRuns).toBe(7);
    expect(propertyRunParameters('random', runs).numRuns).toBe(31);
  });

  it('rejects a seed setting that is not a 32-bit integer', () => {
    for (const setting of ['abc', '1.5', ' 1', '2147483648', '-2147483649', 'RANDOM']) {
      expect(() => propertyRunParameters(setting), setting).toThrow('STENDAR_PROPERTY_SEED');
    }
  });
});
