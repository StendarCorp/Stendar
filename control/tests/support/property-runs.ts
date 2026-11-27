import * as fc from 'fast-check';

const GATE_SEED = 1;
const RUNS_PER_PROPERTY = 200;
export const SEED_SETTING = 'STENDAR_PROPERTY_SEED';

export interface PropertyRuns {
  readonly seeded: number;
  readonly random: number;
}

const everyPropertyRuns: PropertyRuns = { seeded: RUNS_PER_PROPERTY, random: RUNS_PER_PROPERTY };

export const propertyRunParameters = (
  setting: string | undefined,
  runs: PropertyRuns = everyPropertyRuns,
): fc.Parameters<unknown> => {
  if (setting === 'random') return { numRuns: runs.random };
  if (setting === undefined || setting === '') {
    return { numRuns: runs.seeded, seed: GATE_SEED };
  }
  const seed = /^-?[0-9]{1,10}$/u.test(setting) ? Number(setting) : Number.NaN;
  if (Number.isSafeInteger(seed) && seed >= -(2 ** 31) && seed < 2 ** 31) {
    return { numRuns: runs.seeded, seed };
  }
  throw new Error(
    `${SEED_SETTING} must be empty, "random", or a 32-bit integer seed, not ${JSON.stringify(setting)}`,
  );
};

export const assertProperty = <Values>(property: fc.IProperty<Values>): void => {
  fc.assert(property, propertyRunParameters(process.env[SEED_SETTING]));
};
