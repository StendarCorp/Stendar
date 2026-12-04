import { expect, it, vi, type TestContext } from 'vitest';
import { trackTestPhases } from '../test-phases.js';

it('reports only the first occurrence of each phase before timeout, and stays quiet until failure', async (context) => {
  const timeout = new AbortController();
  const onTestFailed = vi.fn<TestContext['onTestFailed']>();
  const messages: string[] = [];
  let time = 100;
  const mark = trackTestPhases(
    { signal: timeout.signal, onTestFailed },
    ['prepare inputs', 'process inputs', 'check results'],
    () => time,
    (message) => {
      messages.push(message);
    },
  );

  time = 103;
  mark('prepare inputs');
  time = 105;
  mark('prepare inputs');
  time = 111;
  mark('process inputs');
  timeout.abort();
  time = 114;
  mark('check results');
  expect(messages).toEqual([]);

  await onTestFailed.mock.calls[0]?.[0](context);

  expect(messages).toEqual([
    'Test phase durations [prepare inputs=3ms, process inputs=8ms, check results=not reached]',
  ]);
});
