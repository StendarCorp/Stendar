import { randomBytes } from 'node:crypto';

import { createRelayRegistration, relayConnectionUrl } from '@stendar/relay-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import { RelayConfigError } from '../src/index.js';
import { liveBuffersHolding } from './live-memory.js';
import {
  pairing,
  rawExchange,
  startTestRelay,
  upgradeRequest,
  type TestPeer,
} from './relay-harness.js';

const logMessages = (logLines: readonly string[]): string[] =>
  logLines.map((line) => z.object({ msg: z.string() }).parse(JSON.parse(line)).msg);

describe('relay mailboxes', () => {
  it('passes binary frames verbatim in both directions between a runtime and its device', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connectFor(runtime);
    const devicePeer = await connectFor(device);

    expect(await runtimePeer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
    expect(await devicePeer.register(device)).toEqual({ type: 'registered', peer: 'online' });
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });

    runtimePeer.send(Buffer.from([0, 1, 2, 255]));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from([0, 1, 2, 255]));
    devicePeer.send(Buffer.from('noise handshake bytes'));
    expect(await runtimePeer.nextFrame()).toEqual(Buffer.from('noise handshake bytes'));
  });

  it('keeps no buffer that holds a frame it has delivered, and sends a later connection only new frames', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register(runtime);
    const devicePeer = await connectFor(device);
    await devicePeer.register(device);
    const markers = {
      toDevice: randomBytes(16).toString('hex'),
      toRuntime: randomBytes(16).toString('hex'),
    };
    const frame = (marker: string) => {
      const bytes = Buffer.alloc(40_000);
      bytes.write(marker, 'hex');
      return bytes;
    };

    const deliver = async (sender: TestPeer, receiver: TestPeer, marker: string) => {
      sender.send(frame(marker));
      const delivered = await receiver.nextFrame();
      expect(await liveBuffersHolding(marker)).toBeGreaterThan(0);
      expect(delivered.equals(frame(marker))).toBe(true);
    };
    await deliver(runtimePeer, devicePeer, markers.toDevice);
    await deliver(devicePeer, runtimePeer, markers.toRuntime);
    for (const marker of Object.values(markers)) {
      await vi.waitFor(async () => {
        expect(await liveBuffersHolding(marker)).toBe(0);
      });
    }

    const returningDevice = await connectFor(device);
    await returningDevice.register(device);
    runtimePeer.send(Buffer.from('sent to the returning device'));
    expect(await returningDevice.nextFrame()).toEqual(Buffer.from('sent to the returning device'));
    const returningRuntime = await connectFor(runtime);
    await returningRuntime.register(runtime);
    returningDevice.send(Buffer.from('sent to the returning runtime'));
    expect(await returningRuntime.nextFrame()).toEqual(
      Buffer.from('sent to the returning runtime'),
    );
  });

  it('refuses a registration whose token is not a 32-byte relay token', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime } = await pairing();
    const peer = await connectFor(runtime);

    expect(await peer.register({ ...runtime, token: 'not-a-relay-token' })).toEqual({
      type: 'error',
      code: 'INVALID_MESSAGE',
    });
    expect(await peer.closed).toEqual({ code: 4_000, reason: 'INVALID_MESSAGE' });
  });

  it('refuses a runtime whose token does not derive the mailbox ID it names', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime } = await pairing();
    const other = await pairing();
    const peer = await connectFor(runtime);

    expect(await peer.register({ ...runtime, token: other.runtimeToken })).toEqual({
      type: 'error',
      code: 'MAILBOX_MISMATCH',
    });
    expect(await peer.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });
  });

  it('refuses a device whose token is not the one the open mailbox was made for', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const stranger = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register(runtime);

    const claimsTheMailbox = await connectFor(device);
    expect(await claimsTheMailbox.register({ ...device, token: stranger.deviceToken })).toEqual({
      type: 'error',
      code: 'MAILBOX_MISMATCH',
    });
    expect(await claimsTheMailbox.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });

    const ownMailbox = await createRelayRegistration({
      role: 'device',
      token: stranger.deviceToken,
      peerTokenHash: device.peerTokenHash,
    });
    const derivesItsOwnMailbox = await connectFor(ownMailbox);
    expect(await derivesItsOwnMailbox.register(ownMailbox)).toEqual({
      type: 'error',
      code: 'MAILBOX_NOT_OPEN',
    });
    expect(await derivesItsOwnMailbox.closed).toEqual({ code: 4_003, reason: 'MAILBOX_NOT_OPEN' });
  });

  it('refuses a device that registers before its runtime has opened the mailbox', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const early = await connectFor(device);

    expect(await early.register(device)).toEqual({ type: 'error', code: 'MAILBOX_NOT_OPEN' });
    expect(await early.closed).toEqual({ code: 4_003, reason: 'MAILBOX_NOT_OPEN' });

    const runtimePeer = await connectFor(runtime);
    expect(await runtimePeer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });

  it('drops a frame for an offline peer, answers PEER_OFFLINE, and never delivers it later', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register(runtime);

    runtimePeer.send(Buffer.from('sent while alone'));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'PEER_OFFLINE' });

    const devicePeer = await connectFor(device);
    await devicePeer.register(device);
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
    runtimePeer.send(Buffer.from('sent once paired'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('sent once paired'));
  });

  it('tells the device its runtime left, keeps the device, and pairs it again when the runtime returns', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const firstRuntime = await connectFor(runtime);
    await firstRuntime.register(runtime);
    const devicePeer = await connectFor(device);
    await devicePeer.register(device);
    await firstRuntime.nextNotice();

    firstRuntime.socket.close();
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
    devicePeer.send(Buffer.from('anyone there'));
    expect(await devicePeer.nextNotice()).toEqual({ type: 'error', code: 'PEER_OFFLINE' });

    const returningRuntime = await connectFor(runtime);
    expect(await returningRuntime.register(runtime)).toEqual({
      type: 'registered',
      peer: 'online',
    });
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
    devicePeer.send(Buffer.from('welcome back'));
    expect(await returningRuntime.nextFrame()).toEqual(Buffer.from('welcome back'));
  });

  it('replaces the older connection of the same role and mailbox and closes it with REPLACED', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const olderRuntime = await connectFor(runtime);
    await olderRuntime.register(runtime);
    const devicePeer = await connectFor(device);
    await devicePeer.register(device);
    await olderRuntime.nextNotice();

    const newerRuntime = await connectFor(runtime);
    expect(await newerRuntime.register(runtime)).toEqual({ type: 'registered', peer: 'online' });
    expect(await olderRuntime.nextNotice()).toEqual({ type: 'error', code: 'REPLACED' });
    expect(await olderRuntime.closed).toEqual({ code: 4_008, reason: 'REPLACED' });
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });

    devicePeer.send(Buffer.from('to the newer runtime'));
    expect(await newerRuntime.nextFrame()).toEqual(Buffer.from('to the newer runtime'));
    newerRuntime.send(Buffer.from('from the newer runtime'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('from the newer runtime'));
  });

  it('refuses a binary frame before registration as an invalid message', async () => {
    const { connect } = await startTestRelay();
    const peer = await connect();

    peer.send(Buffer.from('too early'));
    expect(await peer.nextNotice()).toEqual({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(await peer.closed).toEqual({ code: 4_000, reason: 'INVALID_MESSAGE' });
  });

  it('refuses a text frame after registration as an invalid message', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime } = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register(runtime);

    runtimePeer.send(JSON.stringify(runtime));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(await runtimePeer.closed).toEqual({ code: 4_000, reason: 'INVALID_MESSAGE' });
  });

  it('tells the runtime that its device left when the relay refuses the device', async () => {
    const { connectFor } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register(runtime);
    const devicePeer = await connectFor(device);
    await devicePeer.register(device);
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });

    devicePeer.send(JSON.stringify(device));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
  });
});

describe('relay request failures', () => {
  it('answers an upgrade whose target is not a valid URL with 400', async () => {
    const relay = await startTestRelay();

    const answer = await rawExchange(relay.relay.port, upgradeRequest('//:80'));
    expect(answer).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/u);
  });

  it('goes on accepting connections after an upgrade whose target is not a valid URL', async () => {
    const relay = await startTestRelay();
    await rawExchange(relay.relay.port, upgradeRequest('//:80'));

    const { runtime } = await pairing();
    const peer = await relay.connectFor(runtime);
    expect(await peer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });

  const failedRegistration = async () => {
    const logLines: string[] = [];
    const relay = await startTestRelay({
      logLines,
      env: { STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    const { runtime } = await pairing();
    const peer = await relay.connectFor(runtime);
    const digest = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockRejectedValueOnce(new Error('the digest is unavailable'));
    onTestFinished(() => {
      digest.mockRestore();
    });
    peer.send(JSON.stringify(runtime));
    return { relay, logLines, runtime, closed: await peer.closed };
  };

  it('closes a connection whose registration fails unexpectedly with 1011', async () => {
    const { closed } = await failedRegistration();

    expect(closed).toEqual({ code: 1_011, reason: '' });
  });

  it('logs a registration that fails unexpectedly', async () => {
    const { logLines } = await failedRegistration();

    expect(logMessages(logLines)).toContain('relay registration failed');
  });

  it('frees the address slot of a connection whose registration fails unexpectedly', async () => {
    const { relay, runtime } = await failedRegistration();

    const again = await vi.waitFor(() => relay.connectFor(runtime));
    expect(await again.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });
});

const operatorSecret = 'q'.repeat(40);

describe('relay admission', () => {
  const sharedSecretRelay = () =>
    startTestRelay({
      env: {
        STENDAR_RELAY_ADMISSION: 'shared-secret',
        STENDAR_RELAY_SHARED_SECRET: operatorSecret,
      },
    });

  it('refuses a runtime that presents a wrong shared secret or none', async () => {
    const { connectFor } = await sharedSecretRelay();
    const { runtime } = await pairing();

    const wrongSecret = await connectFor(runtime);
    expect(
      await wrongSecret.register({ ...runtime, admission: `${operatorSecret}-but-wrong` }),
    ).toEqual({ type: 'error', code: 'ADMISSION_REFUSED' });
    expect(await wrongSecret.closed).toEqual({ code: 4_004, reason: 'ADMISSION_REFUSED' });
    const noSecret = await connectFor(runtime);
    expect(await noSecret.register(runtime)).toEqual({ type: 'error', code: 'ADMISSION_REFUSED' });
    expect(await noSecret.closed).toEqual({ code: 4_004, reason: 'ADMISSION_REFUSED' });
  });

  it('opens a mailbox for a runtime that presents the shared secret', async () => {
    const { connectFor } = await sharedSecretRelay();
    const { runtime } = await pairing();
    const admitted = await connectFor(runtime);

    expect(await admitted.register({ ...runtime, admission: operatorSecret })).toEqual({
      type: 'registered',
      peer: 'offline',
    });
  });

  it('lets a device join a shared-secret mailbox without presenting a secret', async () => {
    const { connectFor } = await sharedSecretRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connectFor(runtime);
    await runtimePeer.register({ ...runtime, admission: operatorSecret });
    const devicePeer = await connectFor(device);

    expect(await devicePeer.register(device)).toEqual({ type: 'registered', peer: 'online' });
  });

  it('refuses to start in token mode without an admission check', async () => {
    await expect(startTestRelay({ env: { STENDAR_RELAY_ADMISSION: 'token' } })).rejects.toThrow(
      RelayConfigError,
    );
  });

  it('asks the admission check about the runtime admission value and opens the mailbox only when it admits', async () => {
    const asked: string[] = [];
    const { connectFor } = await startTestRelay({
      env: { STENDAR_RELAY_ADMISSION: 'token' },
      admissionCheck: {
        admit: (admission) => {
          asked.push(admission);
          return Promise.resolve(admission === 'supporter-token');
        },
      },
    });
    const { runtime } = await pairing();

    const withoutToken = await connectFor(runtime);
    expect(await withoutToken.register(runtime)).toEqual({
      type: 'error',
      code: 'ADMISSION_REFUSED',
    });
    const refused = await connectFor(runtime);
    expect(await refused.register({ ...runtime, admission: 'lapsed-token' })).toEqual({
      type: 'error',
      code: 'ADMISSION_REFUSED',
    });
    const admitted = await connectFor(runtime);
    expect(await admitted.register({ ...runtime, admission: 'supporter-token' })).toEqual({
      type: 'registered',
      peer: 'offline',
    });
    expect(asked).toEqual(['lapsed-token', 'supporter-token']);
  });

  it('refuses the runtime when the admission check fails to answer', async () => {
    const { connectFor } = await startTestRelay({
      env: { STENDAR_RELAY_ADMISSION: 'token' },
      admissionCheck: { admit: () => Promise.reject(new Error('supporter service unreachable')) },
    });
    const { runtime } = await pairing();
    const peer = await connectFor(runtime);

    expect(await peer.register({ ...runtime, admission: 'supporter-token' })).toEqual({
      type: 'error',
      code: 'ADMISSION_REFUSED',
    });
    expect(await peer.closed).toEqual({ code: 4_004, reason: 'ADMISSION_REFUSED' });
  });
});

describe('relay restarts', () => {
  it('keeps no mailbox across a restart, so the runtime opens it again before its device can join', async () => {
    const first = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await first.connectFor(runtime);
    await runtimePeer.register(runtime);
    const devicePeer = await first.connectFor(device);
    await devicePeer.register(device);

    await first.relay.stop();
    expect(await runtimePeer.closed).toEqual({ code: 1_001, reason: 'SHUTTING_DOWN' });
    expect(await devicePeer.closed).toEqual({ code: 1_001, reason: 'SHUTTING_DOWN' });

    const second = await startTestRelay({
      env: { STENDAR_RELAY_PORT: String(first.relay.port) },
    });
    expect(second.url).toBe(first.url);
    const deviceFirst = await second.connectFor(device);
    expect(await deviceFirst.register(device)).toEqual({ type: 'error', code: 'MAILBOX_NOT_OPEN' });

    const runtimeAgain = await second.connectFor(runtime);
    expect(await runtimeAgain.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
    const deviceAgain = await second.connectFor(device);
    expect(await deviceAgain.register(device)).toEqual({ type: 'registered', peer: 'online' });
    runtimeAgain.send(Buffer.from('after the restart'));
    expect(await deviceAgain.nextFrame()).toEqual(Buffer.from('after the restart'));
  });
});

const withoutKeyOf = async (digit: string) => {
  for (;;) {
    const pair = await pairing();
    if (!relayConnectionUrl('wss://relay.example.test/relay', pair.runtime).endsWith(digit)) {
      return pair;
    }
  }
};

describe('the routing key in the relay address', () => {
  it.each([
    { name: 'no key', queryFor: () => '' },
    { name: 'the key of another mailbox', queryFor: () => '?r=7' },
    { name: 'a key that is not one lowercase hex digit', queryFor: () => '?r=x' },
    { name: "its mailbox's key twice", queryFor: (own: string) => `${own}&${own.slice(1)}` },
  ])(
    'refuses a runtime and a device whose address carries $name, and leaves the open mailbox as it was',
    async ({ queryFor }) => {
      const relay = await startTestRelay();
      const { runtime, device } = await withoutKeyOf('7');
      const query = queryFor(new URL(relayConnectionUrl(relay.url, runtime)).search);
      const early = await relay.connect({}, query);
      expect(await early.register(runtime)).toEqual({ type: 'error', code: 'MAILBOX_MISMATCH' });
      expect(await early.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });
      const firstDevice = await relay.connectFor(device);
      expect(await firstDevice.register(device)).toEqual({
        type: 'error',
        code: 'MAILBOX_NOT_OPEN',
      });

      const runtimePeer = await relay.connectFor(runtime);
      await runtimePeer.register(runtime);
      const refusedRuntime = await relay.connect({}, query);
      expect(await refusedRuntime.register(runtime)).toEqual({
        type: 'error',
        code: 'MAILBOX_MISMATCH',
      });
      const refusedDevice = await relay.connect({}, query);
      expect(await refusedDevice.register(device)).toEqual({
        type: 'error',
        code: 'MAILBOX_MISMATCH',
      });
      expect(await refusedDevice.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });

      const devicePeer = await relay.connectFor(device);
      expect(await devicePeer.register(device)).toEqual({ type: 'registered', peer: 'online' });
      expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
    },
  );
});

const refusedKeyLines = (logLines: readonly string[]): unknown[] =>
  logLines
    .map((line) =>
      z
        .object({ msg: z.string(), context: z.record(z.string(), z.unknown()) })
        .parse(JSON.parse(line)),
    )
    .filter(({ msg }) => msg === 'relay refused routing keys')
    .map(({ context }) => context['refused']);

describe('relay logs', () => {
  it('writes one line a minute at most for refused routing keys, however many connections it refuses', async () => {
    const relay = await startTestRelay();
    const { runtime, device } = await withoutKeyOf('7');
    const refuse = async (registration: typeof runtime, query: string): Promise<void> => {
      const peer = await relay.connect({}, query);
      await peer.register(registration);
      await peer.closed;
    };

    const firstMinute = { missing: 13, '7': 2, invalid: 1 };
    const secondMinute = { missing: 2 };

    for (let count = 0; count < 12; count += 1) await refuse(runtime, '');
    await refuse(device, '?r=7');
    relay.clock.advance(30_000);
    await refuse(runtime, '?r=7');
    await refuse(device, `?r=${'z'.repeat(2_000)}`);
    relay.clock.advance(29_999);
    await refuse(runtime, '');
    expect(refusedKeyLines(relay.logLines)).toEqual([]);
    relay.clock.advance(1);
    expect(refusedKeyLines(relay.logLines)).toEqual([firstMinute]);

    await refuse(runtime, '');
    relay.clock.advance(59_999);
    await refuse(runtime, '');
    expect(refusedKeyLines(relay.logLines)).toEqual([firstMinute]);
    relay.clock.advance(1);
    expect(refusedKeyLines(relay.logLines)).toEqual([firstMinute, secondMinute]);

    relay.clock.advance(600_000);
    expect(refusedKeyLines(relay.logLines)).toEqual([firstMinute, secondMinute]);

    await refuse(runtime, '');
    await relay.relay.stop();
    expect(refusedKeyLines(relay.logLines)).toEqual([firstMinute, secondMinute, { missing: 1 }]);
    expect(logMessages(relay.logLines)).toEqual([
      'relay started',
      'relay refused routing keys',
      'relay refused routing keys',
      'relay refused routing keys',
      'relay stopped',
    ]);
    for (const secret of ['127.0.0.1', runtime.mailboxId, runtime.token, device.token, 'zz']) {
      expect(relay.logLines.filter((line) => line.includes(secret))).toEqual([]);
    }
  });

  it('writes only start, stop, and error lines, and none names an address, token, token hash, mailbox ID, admission value, or frame', async () => {
    const logLines: string[] = [];
    const relay = await startTestRelay({
      logLines,
      env: {
        STENDAR_RELAY_ADMISSION: 'token',
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_FRAMES_PER_SECOND: '2',
      },
      admissionCheck: {
        admit: (admission) =>
          admission === 'supporter-token'
            ? Promise.resolve(true)
            : Promise.reject(new Error(`no supporter answers for ${admission}`)),
      },
    });
    const forwarded = { 'X-Forwarded-For': '203.0.113.9' };
    const { runtime, device, runtimeTokenHash, deviceTokenHash } = await pairing();

    const failing = await relay.connectFor(runtime, forwarded);
    await failing.register({ ...runtime, admission: 'unanswered-token' });
    const mismatched = await relay.connect(forwarded);
    await mismatched.register({ ...device, mailboxId: runtimeTokenHash });
    const runtimePeer = await relay.connectFor(runtime, forwarded);
    await runtimePeer.register({ ...runtime, admission: 'supporter-token' });
    runtimePeer.send(Buffer.from('frame-content-alone'));
    await runtimePeer.nextNotice();
    const devicePeer = await relay.connectFor(device, forwarded);
    await devicePeer.register(device);
    runtimePeer.send(Buffer.from('frame-content-paired'));
    await devicePeer.nextFrame();
    runtimePeer.send(Buffer.from('over the rate'));
    await runtimePeer.closed;
    relay.clock.advance(600_000);
    await devicePeer.closed;
    await Promise.all([relay.relay.stop(), relay.relay.stop()]);
    await relay.relay.stop();

    const messages = logLines.map(
      (line) => z.object({ msg: z.string() }).parse(JSON.parse(line)).msg,
    );
    expect(messages).toEqual(['relay started', 'relay admission check failed', 'relay stopped']);
    for (const secret of [
      '127.0.0.1',
      '203.0.113.9',
      runtime.token,
      device.token,
      runtimeTokenHash,
      deviceTokenHash,
      runtime.mailboxId,
      'unanswered-token',
      'supporter-token',
      'frame-content',
    ]) {
      expect(logLines.filter((line) => line.includes(secret))).toEqual([]);
    }
  });
});
