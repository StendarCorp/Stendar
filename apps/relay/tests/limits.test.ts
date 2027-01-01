import type { RelayNotice } from '@stendar/relay-protocol';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  openHalfOpenSocket,
  openHalfOpenSockets,
  openRawSocket,
  pairing,
  rawExchange,
  refusedUpgradeStatus,
  startTestRelay,
  testEdgeHeader,
  upgradeRequest,
  type TestRelay,
} from './relay-harness.js';

const pairedPeers = async (relay: TestRelay) => {
  const { runtime, device } = await pairing();
  const runtimePeer = await relay.connectFor(runtime);
  await runtimePeer.register(runtime);
  const devicePeer = await relay.connectFor(device);
  await devicePeer.register(device);
  expect(await runtimePeer.nextNotice()).toEqual({ type: 'peer', peer: 'online' });
  return { runtime, device, runtimePeer, devicePeer };
};

describe('relay limits', () => {
  it('passes a frame of exactly the frame size limit and closes a sender whose frame is one byte larger with 1009', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_MAX_FRAME_BYTES: '1024' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    runtimePeer.send(Buffer.alloc(1_024, 7));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.alloc(1_024, 7));
    runtimePeer.send(Buffer.alloc(1_025, 7));
    expect((await runtimePeer.closed).code).toBe(1_009);
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
  });

  it('passes the allowed frames in a second and closes a sender that sends one more with RATE_LIMITED', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_MAX_FRAMES_PER_SECOND: '3' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    for (const frame of ['one', 'two', 'three']) runtimePeer.send(Buffer.from(frame));
    for (const frame of ['one', 'two', 'three']) {
      expect(await devicePeer.nextFrame()).toEqual(Buffer.from(frame));
    }
    runtimePeer.send(Buffer.from('four'));
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'RATE_LIMITED' });
    expect(await runtimePeer.closed).toEqual({ code: 4_007, reason: 'RATE_LIMITED' });
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
  });

  it('allows the frame rate again once a second has passed', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_MAX_FRAMES_PER_SECOND: '2' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    for (const frame of ['one', 'two']) runtimePeer.send(Buffer.from(frame));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('one'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('two'));
    relay.clock.advance(1_000);
    for (const frame of ['three', 'four']) runtimePeer.send(Buffer.from(frame));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('three'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('four'));
  });

  it('refuses an upgrade over the per-address limit with 429', async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    await relay.connect();

    expect(await refusedUpgradeStatus(relay.url)).toBe(429);
  });

  it('admits 16 open connections from one address by default and refuses the next with 429', async () => {
    const relay = await startTestRelay();
    const open = await Promise.all(Array.from({ length: 16 }, () => relay.connect()));

    expect(open.map((peer) => peer.socket.readyState)).toEqual(
      Array.from({ length: 16 }, () => WebSocket.OPEN),
    );
    expect(await refusedUpgradeStatus(relay.url)).toBe(429);
  });

  it('admits an address at its per-address limit again once one of its connections closes', async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    const first = await relay.connect();
    first.socket.close();
    await first.closed;

    const again = await vi.waitFor(() => relay.connect());
    expect(again.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('counts an open page socket against the per-address limit, so the same address cannot upgrade beside it', async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    const page = await openRawSocket(relay.relay.port);
    expect(await refusedUpgradeStatus(relay.url)).toBe(429);

    page.socket.destroy();
    await page.closed;
    await vi.waitFor(() => relay.connect());
  });

  it('counts open page sockets against the total limit and closes an upgrade beside them without an answer', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_MAX_CONNECTIONS: '2' } });
    await openRawSocket(relay.relay.port);
    await openRawSocket(relay.relay.port);
    const third = await openRawSocket(relay.relay.port);

    third.socket.write(upgradeRequest('/relay'));
    expect(await third.closed).toBe('');
  });

  it('ignores a forwarded-for header from a client that is not a listed proxy, so rotating it never adds an address', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '192.0.2.250',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    await relay.connect({ 'X-Forwarded-For': '192.0.2.1' });
    expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.2' })).toBe(429);
  });

  it('counts each upgrade from a listed proxy by the client address the proxy appended last', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    const first = await relay.connect({ 'X-Forwarded-For': '198.51.100.7, 192.0.2.1' });
    expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.1' })).toBe(429);
    await relay.connect({ 'X-Forwarded-For': '198.51.100.7, 192.0.2.2' });

    first.socket.close();
    await first.closed;
    await vi.waitFor(() => relay.connect({ 'X-Forwarded-For': '192.0.2.1' }));
  });

  it('trusts a proxy whose address falls in a listed range, as behind a host whose proxy addresses change', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.0/8',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    await relay.connect({ 'X-Forwarded-For': '192.0.2.1' });
    expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.1' })).toBe(429);
    await relay.connect({ 'X-Forwarded-For': '192.0.2.2' });
  });

  it('skips every listed proxy in the forwarded-for chain to reach the client address', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1, 192.0.2.50',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    await relay.connect({ 'X-Forwarded-For': '192.0.2.1, 192.0.2.50' });
    expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.1' })).toBe(429);
    await relay.connect({ 'X-Forwarded-For': '192.0.2.2, 192.0.2.50' });
  });

  const usedMinute = async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '2' },
    });
    for (const peer of [await relay.connect(), await relay.connect()]) {
      peer.socket.close();
      await peer.closed;
    }
    return relay;
  };

  it('refuses a connection over the per-address rate within the minute with 429', async () => {
    const relay = await usedMinute();

    relay.clock.advance(59_999);
    expect(await refusedUpgradeStatus(relay.url)).toBe(429);
  });

  it('admits an address over the per-address rate again once the minute has passed', async () => {
    const relay = await usedMinute();

    relay.clock.advance(60_000);
    expect((await relay.connect()).socket.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a socket that sends no request within the HTTP timeout', async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '200' },
    });
    const silent = await openRawSocket(relay.relay.port);

    await expect(silent.closed).resolves.not.toMatch(/^HTTP\/1\.1 [23]/u);
  });

  it('closes a connection that has not registered by the registration timeout with REGISTRATION_TIMEOUT', async () => {
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '5000' },
    });
    const { runtime } = await pairing();
    const punctual = await relay.connectFor(runtime);
    const late = await relay.connect();

    relay.clock.advance(4_999);
    expect(await punctual.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
    relay.clock.advance(1);
    expect(await late.nextNotice()).toEqual({ type: 'error', code: 'REGISTRATION_TIMEOUT' });
    expect(await late.closed).toEqual({ code: 4_005, reason: 'REGISTRATION_TIMEOUT' });
  });

  it('closes a runtime whose admission check never answers at the registration timeout', async () => {
    let checkAsked: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      checkAsked = resolve;
    });
    const relay = await startTestRelay({
      env: { STENDAR_RELAY_ADMISSION: 'token', STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '5000' },
      admissionCheck: {
        admit: () => {
          checkAsked();
          return new Promise<boolean>(() => {});
        },
      },
    });
    const { runtime } = await pairing();
    const peer = await relay.connectFor(runtime);
    const answer = peer.register({ ...runtime, admission: 'supporter-token' });

    await asked;
    relay.clock.advance(5_000);
    expect(await answer).toEqual({ type: 'error', code: 'REGISTRATION_TIMEOUT' });
    expect(await peer.closed).toEqual({ code: 4_005, reason: 'REGISTRATION_TIMEOUT' });
  });

  it('keeps both sides open while a frame passes within each idle timeout', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_IDLE_TIMEOUT_MS: '60000' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    relay.clock.advance(59_999);
    runtimePeer.send(Buffer.from('still here'));
    expect(await devicePeer.nextFrame()).toEqual(Buffer.from('still here'));
    relay.clock.advance(59_999);
    devicePeer.send(Buffer.from('me too'));
    expect(await runtimePeer.nextFrame()).toEqual(Buffer.from('me too'));
  });

  it('closes both sides with IDLE_TIMEOUT once no frame passes for the idle timeout', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_IDLE_TIMEOUT_MS: '60000' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    relay.clock.advance(60_000);
    expect(await runtimePeer.closed).toEqual({ code: 4_006, reason: 'IDLE_TIMEOUT' });
    expect(await devicePeer.closed).toEqual({ code: 4_006, reason: 'IDLE_TIMEOUT' });
  });

  it('closes a device whose runtime left once the device has been idle for the idle timeout', async () => {
    const relay = await startTestRelay({ env: { STENDAR_RELAY_IDLE_TIMEOUT_MS: '60000' } });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);

    runtimePeer.socket.close();
    expect(await devicePeer.nextNotice()).toEqual({ type: 'peer', peer: 'offline' });
    relay.clock.advance(60_000);
    expect(await devicePeer.nextNotice()).toEqual({ type: 'error', code: 'IDLE_TIMEOUT' });
    expect(await devicePeer.closed).toEqual({ code: 4_006, reason: 'IDLE_TIMEOUT' });
  });

  it('drops a peer that stops reading once its unsent frames pass the buffer limit, and tells the sender', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_MAX_FRAME_BYTES: '65536',
        STENDAR_RELAY_MAX_BUFFERED_BYTES: '65536',
        STENDAR_RELAY_MAX_FRAMES_PER_SECOND: '100000',
      },
    });
    const { runtimePeer, devicePeer } = await pairedPeers(relay);
    devicePeer.socket.pause();
    const firstNotice = runtimePeer.nextNotice();
    const frame = Buffer.alloc(65_536, 1);
    const sendFrame = () =>
      new Promise<'sent'>((resolve, reject) => {
        runtimePeer.socket.send(frame, (error) => {
          if (error) reject(error);
          else resolve('sent');
        });
      });

    let outcome: RelayNotice | 'sent' = 'sent';
    for (let sent = 0; outcome === 'sent' && sent < 2_000; sent += 1) {
      outcome = await Promise.race([firstNotice, sendFrame()]);
    }
    expect(outcome).toEqual({ type: 'peer', peer: 'offline' });
    expect(await runtimePeer.nextNotice()).toEqual({ type: 'error', code: 'PEER_OFFLINE' });
  });
});

const longHttpTimeout = { STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '600000' };
const tooManyRequests =
  'HTTP/1.1 429 Too Many Requests\r\nStrict-Transport-Security: max-age=63072000\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

describe('relay refusals', () => {
  it.each([
    ['another path', '/elsewhere', /^HTTP\/1\.1 404 Not Found\r\n/u],
    ['a target that is not a valid URL', '//:80', /^HTTP\/1\.1 400 Bad Request\r\n/u],
  ])(
    'frees the connection slot of an upgrade on %s once it answers, even while the client keeps its side open',
    async (_target, target, answer) => {
      const relay = await startTestRelay({
        env: { ...longHttpTimeout, STENDAR_RELAY_MAX_CONNECTIONS: '1' },
      });
      const client = await openHalfOpenSocket(relay.relay.port);
      client.socket.write(upgradeRequest(target));

      expect(await client.ended).toMatch(answer);
      await vi.waitFor(() => relay.connect());
    },
  );

  it('frees the connection slot of an upgrade from a listed proxy that its forwarded address may not open, even while the proxy keeps its side open', async () => {
    const relay = await startTestRelay({
      env: {
        ...longHttpTimeout,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
        STENDAR_RELAY_MAX_CONNECTIONS: '2',
      },
    });
    await relay.connect({ 'X-Forwarded-For': '192.0.2.1' });
    const proxy = await openHalfOpenSocket(relay.relay.port);
    proxy.socket.write(upgradeRequest('/relay', { 'X-Forwarded-For': '192.0.2.1' }));

    expect(await proxy.ended).toMatch(/^HTTP\/1\.1 429 /u);
    await vi.waitFor(() => relay.connect({ 'X-Forwarded-For': '192.0.2.2' }));
  });

  it('frees the connection slot of a page request from a listed proxy that its forwarded address may not make, even while the proxy keeps its side open', async () => {
    const relay = await startTestRelay({
      env: {
        ...longHttpTimeout,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
        STENDAR_RELAY_MAX_CONNECTIONS: '1',
      },
    });
    const pageRequest = `GET / HTTP/1.1\r\nHost: relay.test\r\n${testEdgeHeader}\r\nX-Forwarded-For: 192.0.2.1\r\n\r\n`;
    expect(
      await rawExchange(
        relay.relay.port,
        pageRequest.replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n'),
      ),
    ).toMatch(/^HTTP\/1\.1 404 /u);
    const proxy = await vi.waitFor(() => openHalfOpenSocket(relay.relay.port));
    proxy.socket.write(pageRequest);

    expect(await proxy.ended).toMatch(/^HTTP\/1\.1 429 /u);
    await vi.waitFor(() => relay.connect({ 'X-Forwarded-For': '192.0.2.2' }));
  });

  it('frees the connection slot of a connection over the per-address rate once it answers, even while the client keeps its side open', async () => {
    const relay = await startTestRelay({
      env: {
        ...longHttpTimeout,
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
        STENDAR_RELAY_MAX_CONNECTIONS: '1',
      },
    });
    const first = await relay.connect();
    first.socket.close();
    await first.closed;
    const over = await vi.waitFor(async () => {
      const client = await openHalfOpenSocket(relay.relay.port);
      expect(await client.ended).toBe(tooManyRequests);
      return client;
    });

    relay.clock.advance(60_000);
    await vi.waitFor(() => relay.connect());
    expect(over.received()).toBe(tooManyRequests);
  });

  it('answers silent connections over the per-address limit with 429 and ends them at once', async () => {
    const relay = await startTestRelay({
      env: { ...longHttpTimeout, STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1' },
    });
    await relay.connect();
    const silent = await openHalfOpenSockets(relay.relay.port, 20);

    expect(await Promise.all(silent.map((client) => client.ended))).toEqual(
      silent.map(() => tooManyRequests),
    );
  });

  it('ends silent connections over the total limit at once', async () => {
    const relay = await startTestRelay({
      env: { ...longHttpTimeout, STENDAR_RELAY_MAX_CONNECTIONS: '2' },
    });
    await openRawSocket(relay.relay.port);
    await openRawSocket(relay.relay.port);
    const silent = await openHalfOpenSockets(relay.relay.port, 20);

    expect(await Promise.all(silent.map((client) => client.ended))).toEqual(silent.map(() => ''));
  });
});

describe('relay client addresses', () => {
  const throughProxy = (address: string) => ({ 'X-Forwarded-For': address });
  const oneConnectionEach = () =>
    startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });

  it('counts IPv6 clients in one /64 prefix as one address', async () => {
    const relay = await oneConnectionEach();
    await relay.connect(throughProxy('2001:db8:1:2::1'));

    expect(
      await refusedUpgradeStatus(relay.url, throughProxy('2001:DB8:1:2:ffff:ffff:ffff:ffff')),
    ).toBe(429);
  });

  it('counts IPv6 clients in different /64 prefixes apart', async () => {
    const relay = await oneConnectionEach();
    await relay.connect(throughProxy('2001:db8:1:2::1'));

    const other = await relay.connect(throughProxy('2001:db8:1:3::1'));
    expect(other.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('counts IPv4-mapped IPv6 clients apart by their whole IPv4 address', async () => {
    const relay = await oneConnectionEach();
    await relay.connect(throughProxy('::ffff:192.0.2.1'));

    const other = await relay.connect(throughProxy('::ffff:192.0.2.2'));
    expect(other.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('counts an IPv4-mapped IPv6 client and the same IPv4 client as one address', async () => {
    const relay = await oneConnectionEach();
    await relay.connect(throughProxy('192.0.2.1'));

    expect(await refusedUpgradeStatus(relay.url, throughProxy('::ffff:c000:201'))).toBe(429);
  });
});
