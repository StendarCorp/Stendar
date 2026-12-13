import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lintAsWorkspaceFile, lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'abort-policy(abort-listener)';

function lintSource(source: string, name = 'module.ts', under = 'tooling/verify-stendar/src') {
  const result = lintWorkspaceFixture({ parent: under, files: { [name]: source } });
  return { ...result, hits: result.output.split(rule).length - 1 };
}

const listeners = [
  [
    'a wait that subscribes to the abort event after the signal may have aborted',
    "export const stopped = (signal: AbortSignal) => new Promise<void>((resolve) => {\n  signal.addEventListener('abort', () => resolve(), { once: true });\n});",
  ],
  [
    'an optional signal subscribed with addEventListener',
    "export const watch = (signal: AbortSignal | undefined, stop: () => void) => signal?.addEventListener('abort', stop);",
  ],
  [
    'an abort event name held in a const',
    "const event = 'abort';\nexport const watch = (signal: AbortSignal, stop: () => void) => signal.addEventListener(event, stop);",
  ],
  [
    'a computed addEventListener member',
    "export const watch = (signal: AbortSignal, stop: () => void) => signal['addEventListener']('abort', stop);",
  ],
  [
    'an onabort handler',
    'export const watch = (signal: AbortSignal, stop: () => void) => {\n  signal.onabort = stop;\n};',
  ],
  [
    'an events once that waits for abort',
    "import { once } from 'node:events';\nexport const stopped = (signal: AbortSignal) => once(signal, 'abort');",
  ],
  [
    'an events on that waits for abort',
    "import { on } from 'node:events';\nexport const aborts = (signal: AbortSignal) => on(signal, 'abort');",
  ],
  [
    'an events once imported under another name',
    "import { once as wait } from 'node:events';\nexport const stopped = (signal: AbortSignal) => wait(signal, 'abort');",
  ],
  [
    'an events once reached through the module namespace',
    "import * as events from 'node:events';\nexport const stopped = (signal: AbortSignal) => events.once(signal, 'abort');",
  ],
  [
    'an events once reached through the default import',
    "import events from 'node:events';\nexport const stopped = (signal: AbortSignal) => events.once(signal, 'abort');",
  ],
  [
    'an addEventListener event name the rule cannot read',
    'export const watch = (signal: AbortSignal, event: string, stop: () => void) => signal.addEventListener(event, stop);',
  ],
  [
    'an events waiter event name the rule cannot read',
    "import { once } from 'node:events';\nexport const stopped = (signal: AbortSignal, event: string) => once(signal, event);",
  ],
  [
    'an addEventListener with spread arguments',
    'export const watch = (signal: AbortSignal, input: [string, () => void]) => signal.addEventListener(...input);',
  ],
  [
    'an events waiter whose event comes from a spread tuple',
    "import { once } from 'node:events';\nexport const stopped = (signal: AbortSignal) => once(...([signal, 'abort'] as const));",
  ],
  [
    'an events once taken off the module namespace',
    "import * as events from 'node:events';\nconst wait = events.once;\nexport const stopped = (signal: AbortSignal) => wait(signal, 'abort');",
  ],
  [
    'an events once destructured from the default import',
    "import events from 'node:events';\nconst { once: wait } = events;\nexport const stopped = (signal: AbortSignal) => wait(signal, 'abort');",
  ],
  [
    'an addEventListener kept as a value',
    "export const watch = (signal: AbortSignal, stop: () => void) => EventTarget.prototype.addEventListener.call(signal, 'abort', stop);",
  ],
  [
    'an addEventListener taken out of its target',
    "export const watch = (signal: AbortSignal, stop: () => void) => {\n  const { addEventListener } = signal;\n  addEventListener.call(signal, 'abort', stop);\n};",
  ],
  [
    'an events once kept as a value',
    "import { once } from 'node:events';\nexport const waiters = [once];",
  ],
] as const;

describe('integration: abort listeners also run for a signal that already aborted', () => {
  it.each(listeners)('rejects %s and names addAbortListener', (_name, source) => {
    const result = lintSource(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('addAbortListener from node:events');
  });

  it('rejects an abort listener in a test file', () => {
    const result = lintSource(
      "export const watch = (signal: AbortSignal, stop: () => void) => signal.addEventListener('abort', stop);\n",
      'module.test.ts',
      'tooling/verify-stendar/tests',
    );
    expect({ status: result.status, hits: result.hits }, result.output).toEqual({
      status: 1,
      hits: 1,
    });
  });

  it('accepts addAbortListener and listeners for other events', () => {
    const result = lintSource(
      [
        "import events, { addAbortListener, once } from 'node:events';",
        'export const watch = (signal: AbortSignal, stop: () => void) => addAbortListener(signal, stop);',
        "export const closed = (stream: NodeJS.EventEmitter) => once(stream, 'close');",
        "export const ended = (stream: NodeJS.EventEmitter) => events.once(stream, 'end');",
        "export const data = (stream: NodeJS.ReadableStream, seen: () => void) => stream.on('data', seen);",
        "export const typed = (target: EventTarget, seen: () => void) => target.addEventListener('message', seen);",
        'export const removed = (signal: AbortSignal, stop: () => void) => {',
        "  signal.removeEventListener('abort', stop);",
        '};',
        '',
      ].join('\n'),
    );
    expect(result.status, result.output).toBe(0);
  });
});

const nodeCode = [
  ['the phone page build scripts', 'apps/phone-page/scripts'],
  ['the phone page tests', 'apps/phone-page/tests'],
  ['the command line source', 'interfaces/cli/src'],
  ['the client protocol source', 'harness/client-protocol/src'],
  ['the local runtime tests', 'apps/local-runtime/tests'],
  ['the root integration tests', 'tests/integration'],
] as const;

const storedPairing = 'apps/phone-page/src/stored-pairing.ts';

describe('integration: the abort listener rule covers all Node code and leaves out only browser source', () => {
  it.each(nodeCode)('rejects an abort listener in %s', (_name, under) => {
    const result = lintSource(
      "export const watch = (signal: AbortSignal, stop: () => void) => signal.addEventListener('abort', stop);\n",
      'module.ts',
      under,
    );
    expect({ status: result.status, hits: result.hits }, result.output).toEqual({
      status: 1,
      hits: 1,
    });
  });

  it('accepts the abort event of the phone page IndexedDB transaction, which is browser source with no node:events', () => {
    const result = lintAsWorkspaceFile({
      path: storedPairing,
      source: readFileSync(join(import.meta.dirname, '../..', storedPairing), 'utf8'),
    });
    expect(result.status, result.output).toBe(0);
  });
});
