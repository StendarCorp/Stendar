import { afterEach, describe, expect, it } from 'vitest';

import { logRedactor, type PathPlaceholder } from '../src/logger.js';
import { openLogRedactorWorkMeter, type WorkMeter } from './support/work-meter.ts';

const nested: readonly PathPlaceholder[] = Array.from({ length: 6 }, (_, index) => ({
  prefix: `/home${'/ada'.repeat(index + 1)}`,
  placeholder: `<${index + 1}>`,
}));
const drive: readonly PathPlaceholder[] = [
  { prefix: 'C:\\Users\\Ada', placeholder: '<home>' },
  { prefix: 'C:\\Users\\Ada\\state', placeholder: '<state>' },
];
const share: readonly PathPlaceholder[] = [
  { prefix: '\\\\files\\ada', placeholder: '<home>' },
  { prefix: '\\\\files\\ada\\state', placeholder: '<state>' },
];
const deepest = `/home${'/ada'.repeat(6)}`;

interface GrowingText {
  readonly name: string;
  readonly directories: readonly PathPlaceholder[];
  readonly text: (count: number) => string;
  readonly redacted: (count: number) => string;
}

const repeated = (
  name: string,
  directories: readonly PathPlaceholder[],
  unit: string,
  redacted: string,
): GrowingText => ({
  name,
  directories,
  text: (count) => unit.repeat(count),
  redacted: (count) => redacted.repeat(count),
});

const backslashes = (count: number): string => '\\'.repeat(count);

const growingTexts: readonly GrowingText[] = [
  repeated('matches of nested directories', nested, `${deepest} `, '<6> '),
  repeated(
    'matches after a local file URL',
    nested,
    'file://localhost/home/ada ',
    'file://localhost<1> ',
  ),
  repeated('matches of a drive directory', drive, 'c:/users/ada/state\n', '<state>\n'),
  repeated('matches of a network share', share, '\\\\files\\ada,', '<home>,'),
  repeated('near misses of the deepest directory', nested, `${deepest}x `, '<5>/adax '),
  repeated('near misses of every directory', nested, '/home/adax ', '/home/adax '),
  repeated('near misses of a drive directory', drive, 'C:\\Users\\Adax ', 'C:\\Users\\Adax '),
  repeated('near misses of a network share', share, '\\\\files\\adax ', '\\\\files\\adax '),
  {
    name: 'one drive directory with a long run of separators inside',
    directories: drive,
    text: (count) => `C:${backslashes(count * 8)}Users\\Ada`,
    redacted: () => '<home>',
  },
  {
    name: 'one network share behind a long run of separators',
    directories: share,
    text: (count) => `${backslashes(count * 8)}files\\ada`,
    redacted: () => '<home>',
  },
  {
    name: 'network shares behind ever longer runs of separators',
    directories: share,
    text: (count) =>
      Array.from({ length: count }, (_, index) => `${backslashes(index + 2)}files\\ada `).join(''),
    redacted: (count) => '<home> '.repeat(count),
  },
];

const COUNTS = [32, 64, 128] as const;
const EXTRA_WORK_LIMIT_PER_DOUBLING = 0.03;

const meters: WorkMeter[] = [];

const matcherStepsPerCharacter = async (
  directories: readonly PathPlaceholder[],
  texts: readonly string[],
): Promise<readonly number[]> => {
  const meter = openLogRedactorWorkMeter(directories);
  meters.push(meter);
  await meter.ready;
  const steps: number[] = [];
  for (const text of texts) {
    const work = await meter.measure(text);
    steps.push(work['regex matcher steps'] / text.length);
  }
  return steps;
};

afterEach(async () => {
  await Promise.all(meters.splice(0).map(async (meter) => meter.close()));
});

describe('logRedactor work on text full of directories', () => {
  it.for(growingTexts)(
    'grows no faster than the text on $name',
    async ({ directories, text, redacted }) => {
      const texts = COUNTS.map(text);
      expect(texts.map(logRedactor(directories).text)).toEqual(COUNTS.map(redacted));

      const steps = await matcherStepsPerCharacter(directories, texts);
      const extraWork = steps.slice(1).map((larger, index) => larger / (steps[index] ?? 0) - 1);

      expect(Math.max(...extraWork)).toBeLessThanOrEqual(EXTRA_WORK_LIMIT_PER_DOUBLING);
    },
  );
});
