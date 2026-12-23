import { ConsoleLogger } from '@stendar/core';
import { parsePairingLink } from '@stendar/paired-phone-protocol';
import { StaticKey } from '@stendar/relay-channel';
import { RELAY_PATH } from '@stendar/relay-protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { matching } from '../../../tests/matchers.js';
import { startRelayEdgeFixture } from '../../../tooling/verify-stendar/src/relay-edge-fixture.js';
import { newPhoneStopId } from '../src/passkey.js';
import { openPairedLink, type LinkStatus, type LinkTiming } from '../src/paired-link.js';
import { pairWithCode } from '../src/pairing.js';
import { closeTestStendars, startTestStendar, type TestStendar } from './test-stendar.js';

const timing: LinkTiming = {
  answerMilliseconds: 300,
  handshakeMilliseconds: 300,
  reconnectBaseMilliseconds: 20,
  reconnectCapMilliseconds: 100,
};
const quietPeriodMilliseconds = 600;

it('stops the upstream relay when the fixture edge cannot bind', async () => {
  const occupied = await startRelayEdgeFixture({
    logger: new ConsoleLogger({}, { write: () => {} }),
  });
  onTestFinished(() => occupied.stop());

  const messages: string[] = [];
  const logger = new ConsoleLogger(
    {},
    {
      write: (_level, payload) => {
        messages.push(payload);
      },
    },
  );

  await expect(startRelayEdgeFixture({ port: occupied.port, logger })).rejects.toMatchObject({
    code: 'EADDRINUSE',
  });
  expect(messages).toEqual([
    matching.stringContaining('"msg":"relay started"'),
    matching.stringContaining('"msg":"relay stopped"'),
  ]);
});

const elapsed = (milliseconds: number): Promise<void> =>
  new Promise((settle) => {
    setTimeout(settle, milliseconds);
  });

afterEach(() => {
  closeTestStendars();
});

interface Harness {
  readonly stendar: TestStendar;
  readonly staticKey: StaticKey;
  readonly relayUrl: string;
}

const setUp = async (): Promise<Harness> => {
  const relay = await startRelayEdgeFixture({
    env: {
      STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '600',
    },
    logger: new ConsoleLogger({}, { write: () => {} }),
  });
  onTestFinished(() => relay.stop());
  const relayUrl = `ws://localhost:${String(relay.port)}${RELAY_PATH}`;
  return {
    stendar: await startTestStendar({ relayUrl, pageOrigin: 'http://localhost', proposals: [] }),
    staticKey: await StaticKey.generate(),
    relayUrl,
  };
};

const openLink = async (
  harness: Harness,
  options: {
    readonly onStatus?: (status: LinkStatus) => void;
    readonly relayUrl?: string;
  } = {},
) => {
  const target = await harness.stendar.openMailboxFor(harness.staticKey.publicKey);
  const statuses: LinkStatus[] = [];
  const failures: unknown[] = [];
  const link = openPairedLink({
    target: { ...target, relayUrl: options.relayUrl ?? target.relayUrl },
    staticKey: harness.staticKey,
    timing,
    onStatus: (status) => {
      statuses.push(status);
      options.onStatus?.(status);
    },
    onFailure: (error) => {
      failures.push(error);
    },
  });
  onTestFinished(() => {
    link.stop();
  });
  return { link, statuses, failures };
};

describe('the paired link between the phone page and Stendar', () => {
  it('answers that Stendar did not answer once the answer deadline passes, and connects again', async () => {
    const harness = await setUp();
    const { link, statuses } = await openLink(harness);
    await vi.waitFor(() => {
      expect(statuses).toContain('connected');
    });
    harness.stendar.stopAnswering();

    expect(await link.ask({ type: 'list-waiting-proposals' })).toEqual({ kind: 'unanswered' });
    await vi.waitFor(() => {
      expect(harness.stendar.pinnedSessions()).toBe(2);
    });
  });

  it('gives a new stop its own answer when the answer to an earlier one arrives after a resume', async () => {
    const harness = await setUp();
    const { link } = await openLink(harness);
    await vi.waitFor(() => {
      expect(harness.stendar.pinnedSessions()).toBe(1);
    });
    harness.stendar.holdAnswer('emergency-stop');

    expect(await link.ask({ type: 'emergency-stop', stopId: newPhoneStopId() })).toEqual({
      kind: 'unanswered',
    });
    harness.stendar.resume();
    await vi.waitFor(() => {
      expect(harness.stendar.pinnedSessions()).toBe(2);
    });
    harness.stendar.refuse('emergency-stop', 'unavailable');
    await harness.stendar.sendHeldAnswer();

    expect(await link.ask({ type: 'emergency-stop', stopId: newPhoneStopId() })).toMatchObject({
      kind: 'answered',
      message: { type: 'error', code: 'unavailable' },
    });
    expect(harness.stendar.isStopped()).toBe(false);
  });

  it('gives up on a handshake that Stendar never answers and tries again, instead of waiting for ever', async () => {
    const harness = await setUp();
    harness.stendar.stopAnsweringHandshakes();
    const { statuses } = await openLink(harness);

    await vi.waitFor(() => {
      expect(statuses.filter((status) => status === 'handshaking').length).toBeGreaterThan(1);
    });
    expect(statuses).not.toContain('connected');
  });

  it('reports a failure that it did not expect and stops, instead of reconnecting in a loop', async () => {
    const harness = await setUp();
    const { failures } = await openLink(harness, {
      onStatus: (status) => {
        if (status === 'connected') throw new Error('the page could not show the status');
      },
    });

    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    await elapsed(quietPeriodMilliseconds);

    expect(String(failures[0])).toContain('the page could not show the status');
    expect(harness.stendar.pinnedSessions()).toBe(1);
  });

  it('reconnects after a WebCrypto or socket failure', async () => {
    const harness = await setUp();
    let failedOnce = false;
    const { failures } = await openLink(harness, {
      onStatus: (status) => {
        if (status !== 'connected' || failedOnce) return;
        failedOnce = true;
        throw new DOMException('the operation failed', 'OperationError');
      },
    });

    await vi.waitFor(() => {
      expect(harness.stendar.pinnedSessions()).toBe(2);
    });
    expect(failures).toEqual([]);
  });

  it('reports a relay address that it cannot open instead of staying at connecting', async () => {
    const harness = await setUp();
    const { failures, statuses } = await openLink(harness, { relayUrl: 'not a relay address' });

    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    expect(statuses).toEqual(['connecting']);
  });
});

describe('pairing with a pairing code', () => {
  it('ends with no answer from Stendar when Stendar never answers the pairing handshake', async () => {
    const harness = await setUp();
    const attempt = await harness.stendar.openPairing({ answersHandshake: false });
    const parsed = parsePairingLink(attempt.link);
    if (parsed.kind !== 'pairing-code') throw new Error(`the test link is ${parsed.kind}`);

    const outcome = await pairWithCode({
      code: parsed.code,
      staticKey: harness.staticKey,
      handshakeMilliseconds: timing.handshakeMilliseconds,
      onProgress: () => {},
    }).outcome;

    expect(outcome).toEqual({ kind: 'failed', reason: 'no-answer' });
  });
});
