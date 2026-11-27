import { createRelayRegistration } from '@stendar/relay-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import { RelayConfigError } from '../src/index.js';
import { pairing, rawExchange, startTestRelay, upgradeRequest } from './relay-harness.js';

const logMessages = (logLines: readonly string[]): string[] =>
  logLines.map((line) => z.object({ msg: z.string() }).parse(JSON.parse(line)).msg);

describe('relay mailboxes', () => {
  it('passes binary frames verbatim in both directions between a runtime and its device', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connect();
    const devicePeer = await connect();

    expect(await runtimePeer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
    expect(await devicePeer.register(device)).toEqual({ type: 'registered', peer: 'online' });
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });

    runtimePeer.send(Buffer.from([0, 1, 2, 255]));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from([0, 1, 2, 255]));
    devicePeer.send(Buffer.from('noise handshake bytes'));
    expect(await runtimePeer.nextFrame()).toEqual(Buffer.from('noise handshake bytes'));
  });

  it('refuses a registration whose token is not a 32-byte relay token', async () => {
    const { connect } = await startTestRelay();
    const { runtime } = await pairing();
    const peer = await connect();

    expect(await peer.register({ ...runtime, token: 'not-a-relay-token' })).toEqual({
      type: 'error',
      code: 'INVALID_MESSAGE',
    });
    expect(await peer.closed).toEqual({ code: 4_000, reason: 'INVALID_MESSAGE' });
  });

  it('refuses a runtime whose token does not derive the mailbox ID it names', async () => {
    const { connect } = await startTestRelay();
    const { runtime } = await pairing();
    const other = await pairing();
    const peer = await connect();

    expect(await peer.register({ ...runtime, token: other.runtimeToken })).toEqual({
      type: 'error',
      code: 'MAILBOX_MISMATCH',
    });
    expect(await peer.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });
  });

  it('refuses a device whose token is not the one the open mailbox was made for', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const stranger = await pairing();
    const runtimePeer = await connect();
    await runtimePeer.register(runtime);

    const claimsTheMailbox = await connect();
    expect(await claimsTheMailbox.register({ ...device, token: stranger.deviceToken })).toEqual({
      type: 'error',
      code: 'MAILBOX_MISMATCH',
    });
    expect(await claimsTheMailbox.closed).toEqual({ code: 4_002, reason: 'MAILBOX_MISMATCH' });

    const derivesItsOwnMailbox = await connect();
    expect(
      await derivesItsOwnMailbox.register(
        await createRelayRegistration({
          role: 'device',
          token: stranger.deviceToken,
          peerTokenHash: device.peerTokenHash,
        }),
      ),
    ).toEqual({ type: 'error', code: 'MAILBOX_NOT_OPEN' });
    expect(await derivesItsOwnMailbox.closed).toEqual({ code: 4_003, reason: 'MAILBOX_NOT_OPEN' });
  });

  it('refuses a device that registers before its runtime has opened the mailbox', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const early = await connect();

    expect(await early.register(device)).toEqual({ type: 'error', code: 'MAILBOX_NOT_OPEN' });
    expect(await early.closed).toEqual({ code: 4_003, reason: 'MAILBOX_NOT_OPEN' });

    const runtimePeer = await connect();
    expect(await runtimePeer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });

  it('drops a frame for an offline peer, answers PEER_OFFLINE, and never delivers it later', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connect();
    await runtimePeer.register(runtime);

    runtimePeer.send(Buffer.from('sent while alone'));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'PEER_OFFLINE' });

    const devicePeer = await connect();
    await devicePeer.register(device);
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
    runtimePeer.send(Buffer.from('sent once paired'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('sent once paired'));
  });

  it('tells the device its runtime left, keeps the device, and pairs it again when the runtime returns', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const firstRuntime = await connect();
    await firstRuntime.register(runtime);
    const devicePeer = await connect();
    await devicePeer.register(device);
    await firstRuntime.nextNotice();

    firstRuntime.socket.close();
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
    devicePeer.send(Buffer.from('anyone there'));
    expect(await devicePeer.nextNotice()).toEqual({ type: 'error', code: 'PEER_OFFLINE' });

    const returningRuntime = await connect();
    expect(await returningRuntime.register(runtime)).toEqual({
      type: 'registered',
      peer: 'online',
    });
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
    devicePeer.send(Buffer.from('welcome back'));
    expect(await returningRuntime.nextFrame()).toEqual(Buffer.from('welcome back'));
  });

  it('replaces the older connection of the same role and mailbox and closes it with REPLACED', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const olderRuntime = await connect();
    await olderRuntime.register(runtime);
    const devicePeer = await connect();
    await devicePeer.register(device);
    await olderRuntime.nextNotice();

    const newerRuntime = await connect();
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
    const { connect } = await startTestRelay();
    const { runtime } = await pairing();
    const runtimePeer = await connect();
    await runtimePeer.register(runtime);

    runtimePeer.send(JSON.stringify(runtime));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(await runtimePeer.closed).toEqual({ code: 4_000, reason: 'INVALID_MESSAGE' });
  });

  it('tells the runtime that its device left when the relay refuses the device', async () => {
    const { connect } = await startTestRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connect();
    await runtimePeer.register(runtime);
    const devicePeer = await connect();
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
    const peer = await relay.connect();
    expect(await peer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });

  const failedRegistration = async () => {
    const logLines: string[] = [];
    const relay = await startTestRelay({
      logLines,
      env: { STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    const { runtime } = await pairing();
    const peer = await relay.connect();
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

    const again = await vi.waitFor(() => relay.connect());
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
    const { connect } = await sharedSecretRelay();
    const { runtime } = await pairing();

    const wrongSecret = await connect();
    expect(
      await wrongSecret.register({ ...runtime, admission: `${operatorSecret}-but-wrong` }),
    ).toEqual({ type: 'error', code: 'ADMISSION_REFUSED' });
    expect(await wrongSecret.closed).toEqual({ code: 4_004, reason: 'ADMISSION_REFUSED' });
    const noSecret = await connect();
    expect(await noSecret.register(runtime)).toEqual({ type: 'error', code: 'ADMISSION_REFUSED' });
    expect(await noSecret.closed).toEqual({ code: 4_004, reason: 'ADMISSION_REFUSED' });
  });

  it('opens a mailbox for a runtime that presents the shared secret', async () => {
    const { connect } = await sharedSecretRelay();
    const { runtime } = await pairing();
    const admitted = await connect();

    expect(await admitted.register({ ...runtime, admission: operatorSecret })).toEqual({
      type: 'registered',
      peer: 'offline',
    });
  });

  it('lets a device join a shared-secret mailbox without presenting a secret', async () => {
    const { connect } = await sharedSecretRelay();
    const { runtime, device } = await pairing();
    const runtimePeer = await connect();
    await runtimePeer.register({ ...runtime, admission: operatorSecret });
    const devicePeer = await connect();

    expect(await devicePeer.register(device)).toEqual({ type: 'registered', peer: 'online' });
  });

  it('refuses to start in token mode without an admission check', async () => {
    await expect(startTestRelay({ env: { STENDAR_RELAY_ADMISSION: 'token' } })).rejects.toThrow(
      RelayConfigError,
    );
  });

  it('asks the admission check about the runtime admission value and opens the mailbox only when it admits', async () => {
    const asked: string[] = [];
    const { connect } = await startTestRelay({
      env: { STENDAR_RELAY_ADMISSION: 'token' },
      admissionCheck: {
        admit: (admission) => {
          asked.push(admission);
          return Promise.resolve(admission === 'supporter-token');
        },
      },
    });
    const { runtime } = await pairing();

    const withoutToken = await connect();
    expect(await withoutToken.register(runtime)).toEqual({
      type: 'error',
      code: 'ADMISSION_REFUSED',
    });
    const refused = await connect();
    expect(await refused.register({ ...runtime, admission: 'lapsed-token' })).toEqual({
      type: 'error',
      code: 'ADMISSION_REFUSED',
    });
    const admitted = await connect();
    expect(await admitted.register({ ...runtime, admission: 'supporter-token' })).toEqual({
      type: 'registered',
      peer: 'offline',
    });
    expect(asked).toEqual(['lapsed-token', 'supporter-token']);
  });

  it('refuses the runtime when the admission check fails to answer', async () => {
    const { connect } = await startTestRelay({
      env: { STENDAR_RELAY_ADMISSION: 'token' },
      admissionCheck: { admit: () => Promise.reject(new Error('supporter service unreachable')) },
    });
    const { runtime } = await pairing();
    const peer = await connect();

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
    const runtimePeer = await first.connect();
    await runtimePeer.register(runtime);
    const devicePeer = await first.connect();
    await devicePeer.register(device);

    await first.relay.stop();
    expect(await runtimePeer.closed).toEqual({ code: 1_001, reason: 'SHUTTING_DOWN' });
    expect(await devicePeer.closed).toEqual({ code: 1_001, reason: 'SHUTTING_DOWN' });

    const second = await startTestRelay({
      env: { STENDAR_RELAY_PORT: String(first.relay.port) },
    });
    expect(second.url).toBe(first.url);
    const deviceFirst = await second.connect();
    expect(await deviceFirst.register(device)).toEqual({ type: 'error', code: 'MAILBOX_NOT_OPEN' });

    const runtimeAgain = await second.connect();
    expect(await runtimeAgain.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
    const deviceAgain = await second.connect();
    expect(await deviceAgain.register(device)).toEqual({ type: 'registered', peer: 'online' });
    runtimeAgain.send(Buffer.from('after the restart'));
    expect(await deviceAgain.nextFrame()).toEqual(Buffer.from('after the restart'));
  });
});

describe('relay logs', () => {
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

    const failing = await relay.connect(forwarded);
    await failing.register({ ...runtime, admission: 'unanswered-token' });
    const mismatched = await relay.connect(forwarded);
    await mismatched.register({ ...device, mailboxId: runtimeTokenHash });
    const runtimePeer = await relay.connect(forwarded);
    await runtimePeer.register({ ...runtime, admission: 'supporter-token' });
    runtimePeer.send(Buffer.from('frame-content-alone'));
    await runtimePeer.nextNotice();
    const devicePeer = await relay.connect(forwarded);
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
