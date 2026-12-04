import { expect, it, vi, type TestContext } from 'vitest';
import { trackTestPhases } from '../test-phases.js';

it('reports only the first occurrence of each phase before timeout, and stays quiet until failure', async (context) => {
  const timeout = new AbortController();
  const onTestFailed = vi.fn<TestContext['onTestFailed']>();
  const messages: string[] = [];
  let time = 100;
  const { mark } = trackTestPhases(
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

it('reports only designated numeric child durations alongside the outer timing on failure', async (context) => {
  const onTestFailed = vi.fn<TestContext['onTestFailed']>();
  const messages: string[] = [];
  let time = 100;
  const childPhases = ['read manifest', 'check first', 'check remaining'] as const;
  const { mark, readDurations } = trackTestPhases(
    { signal: new AbortController().signal, onTestFailed },
    ['start child', ...childPhases, 'child returned', 'check results'],
    () => time,
    (message) => {
      messages.push(message);
    },
  );

  time = 103;
  mark('start child');
  time = 150;
  mark('child returned');
  time = 152;
  readDurations({
    phases: childPhases,
    output: [
      'ordinary child output',
      'test-phase: check results=99',
      'test-phase: read manifest=4\r',
      'test-phase: read manifest=12',
      'test-phase: check first=0',
      'test-phase: check remaining=9007199254740993',
    ].join('\n'),
  });
  time = 156;
  mark('check results');
  expect(messages).toEqual([]);

  await onTestFailed.mock.calls[0]?.[0](context);

  expect(messages).toEqual([
    'Test phase durations [start child=3ms, read manifest=4ms, check first=0ms, check remaining=not reached, child returned=47ms, check results=6ms]',
  ]);
});

it('reports an allowlisted child phase read after abort as not reached', async (context) => {
  const timeout = new AbortController();
  const onTestFailed = vi.fn<TestContext['onTestFailed']>();
  const messages: string[] = [];
  const phases = ['read manifest', 'check first'] as const;
  const { readDurations } = trackTestPhases(
    { signal: timeout.signal, onTestFailed },
    phases,
    () => 0,
    (message) => {
      messages.push(message);
    },
  );

  readDurations({ phases, output: 'test-phase: read manifest=4' });
  timeout.abort();
  readDurations({ phases, output: 'test-phase: check first=8' });
  await onTestFailed.mock.calls[0]?.[0](context);

  expect(messages).toEqual(['Test phase durations [read manifest=4ms, check first=not reached]']);
});
