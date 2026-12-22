import { expect, it } from 'vitest';
import { declaredTestTimeouts } from './declared-test-timeouts.ts';

it('reads the timeout of each test, suite, hook and setting, also from constants of the file', () => {
  const source = `
const stepMilliseconds = 2_000;
const suiteMilliseconds = (stepMilliseconds + 1_000) * 3;
vi.setConfig({ testTimeout: 4_000, 'hookTimeout': 5_000 });
beforeAll(async () => { await vi.waitFor(() => ready(), { timeout: 1 }); }, 6_000);
describe('suite', { timeout: suiteMilliseconds }, () => {
  it('positional', async () => { onTestFinished(stop, 7_000); }, stepMilliseconds);
  it.each([1, 2])('row %i', { timeout: 8_000, retry: 2 }, () => {});
  it.skipIf(process.platform === 'win32')('conditional', run, 10_000);
  it('without one', () => { spawnSync('tool', [], { timeout: 3 }); });
});
`;

  expect(declaredTestTimeouts('some.test.ts', source)).toEqual({
    milliseconds: [4_000, 5_000, 6_000, 9_000, 2_000, 7_000, 8_000, 10_000],
    unread: [],
  });
});

it.each([
  ['an imported constant', "it('a', () => {}, imported);", 'imported'],
  ['a call', "it('a', { timeout: minutes(2) }, () => {});", 'minutes(2)'],
  ['a variable that can change', "let wait = 1; it('a', () => {}, wait);", 'wait'],
  ['spread options', "it('a', { ...options }, () => {});", '...options'],
  ['settings from elsewhere', 'vi.setConfig(settings);', 'settings'],
])('reports %s that it cannot read', (_, source, expression) => {
  expect(declaredTestTimeouts('some.test.ts', source)).toEqual({
    milliseconds: [],
    unread: [expression],
  });
});
