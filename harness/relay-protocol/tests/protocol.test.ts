import { describe, expect, it } from 'vitest';

import {
  MailboxIdSchema,
  RELAY_REFUSAL_CLOSE_CODES,
  RelayTokenHashSchema,
  RelayTokenSchema,
  createRelayRegistration,
  createRelayToken,
  deriveMailboxId,
  hashRelayToken,
  mailboxRoutingKey,
  parseRelayClientMessage,
  parseRelayNotice,
  readRelayRoutingKey,
  registrationMailboxId,
  relayConnectionUrl,
  relayNoticeText,
} from '../src/index.js';

const runtimeToken = RelayTokenSchema.parse('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
const deviceToken = RelayTokenSchema.parse('ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8');
const runtimeHashVector = 'Yw3NKWbEM2aRElRIu7JbT_QSpJxzLbLIq8G4WBvXEN0';
const deviceHashVector = 'ctu3M2x2eAAj-D2kw1Xy7uqFczsT00d2l5F3kMEikIQ';
const mailboxId = 'vCIA-Oy1dlB-CMpb9lPLO3sOB0sMx2BHBZNOUCq5-dw';

describe('relay mailbox derivation', () => {
  it('hashes a token as SHA-256 of its 32 decoded bytes, in unpadded base64url', async () => {
    expect(await hashRelayToken(runtimeToken)).toBe(runtimeHashVector);
    expect(await hashRelayToken(deviceToken)).toBe(deviceHashVector);
  });

  it('derives the mailbox ID as SHA-256 of the v1 label, the runtime token hash, then the device token hash', async () => {
    expect(
      await deriveMailboxId({
        runtimeTokenHash: RelayTokenHashSchema.parse(runtimeHashVector),
        deviceTokenHash: RelayTokenHashSchema.parse(deviceHashVector),
      }),
    ).toBe(mailboxId);
  });

  it('gives the runtime and the device the same mailbox ID from their own token and the other side hash', async () => {
    const runtime = await createRelayRegistration({
      role: 'runtime',
      token: runtimeToken,
      peerTokenHash: RelayTokenHashSchema.parse(deviceHashVector),
    });
    const device = await createRelayRegistration({
      role: 'device',
      token: deviceToken,
      peerTokenHash: RelayTokenHashSchema.parse(runtimeHashVector),
    });
    expect(runtime.mailboxId).toBe(mailboxId);
    expect(device.mailboxId).toBe(mailboxId);
    expect(await registrationMailboxId(runtime)).toBe(mailboxId);
    expect(await registrationMailboxId(device)).toBe(mailboxId);
  });

  it('derives a different mailbox ID when a device presents the runtime hashes in the runtime order', async () => {
    const device = await createRelayRegistration({
      role: 'device',
      token: runtimeToken,
      peerTokenHash: RelayTokenHashSchema.parse(deviceHashVector),
    });
    expect(device.mailboxId).toBe('YhEhCrJ_-iWYjkIl_VBXHAWVJW7B1A6S_my4M4SrR4Q');
  });

  it('creates tokens of 32 random bytes that the token schema accepts', () => {
    const first = createRelayToken();
    const second = createRelayToken();
    expect(RelayTokenSchema.safeParse(first).success).toBe(true);
    expect(first).not.toBe(second);
  });

  it('accepts only the canonical 43-character base64url spelling of 32 bytes as a token', () => {
    expect(RelayTokenSchema.safeParse(runtimeToken).success).toBe(true);
    expect(RelayTokenSchema.safeParse('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh9').success).toBe(
      false,
    );
    expect(RelayTokenSchema.safeParse(`${runtimeToken}=`).success).toBe(false);
    expect(RelayTokenSchema.safeParse(runtimeToken.slice(1)).success).toBe(false);
    expect(RelayTokenSchema.safeParse(runtimeToken.replace('A', '+')).success).toBe(false);
  });
});

describe('relay routing key', () => {
  it('is the first four bits of the mailbox ID, as one lowercase hex digit', () => {
    const rest = 'A'.repeat(42);
    const digitOfFirstCharacter = [
      ['A', '0'],
      ['D', '0'],
      ['E', '1'],
      ['Y', '6'],
      ['n', '9'],
      ['o', 'a'],
      ['v', 'b'],
      ['8', 'f'],
      ['_', 'f'],
    ] as const;
    expect(
      digitOfFirstCharacter.map(([first]) =>
        mailboxRoutingKey(MailboxIdSchema.parse(`${first}${rest}`)),
      ),
    ).toEqual(digitOfFirstCharacter.map(([, digit]) => digit));
  });

  it('puts the key of the registration mailbox in the address, the same for the runtime and the device', async () => {
    const runtime = await createRelayRegistration({
      role: 'runtime',
      token: runtimeToken,
      peerTokenHash: RelayTokenHashSchema.parse(deviceHashVector),
    });
    const device = await createRelayRegistration({
      role: 'device',
      token: deviceToken,
      peerTokenHash: RelayTokenHashSchema.parse(runtimeHashVector),
    });
    expect(relayConnectionUrl('wss://relay.example.test/relay', runtime)).toBe(
      'wss://relay.example.test/relay?r=b',
    );
    expect(relayConnectionUrl('ws://127.0.0.1:43123/own/relay', device)).toBe(
      'ws://127.0.0.1:43123/own/relay?r=b',
    );
  });

  it('reads only the one spelling that the address builder writes', () => {
    expect(readRelayRoutingKey('?r=b')).toEqual({ kind: 'key', key: 'b' });
    expect(readRelayRoutingKey('')).toEqual({ kind: 'missing' });
    for (const query of [
      '?r=',
      '?r=B',
      '?r=g',
      '?r=0b',
      '?r=b&r=7',
      '?r=b&x=1',
      '?x=1',
      '?r=%62',
      '?R=b',
    ]) {
      expect([query, readRelayRoutingKey(query)]).toEqual([query, { kind: 'invalid' }]);
    }
  });
});

const runtimeRegistration = {
  type: 'register',
  version: 1,
  role: 'runtime',
  mailboxId,
  token: runtimeToken,
  peerTokenHash: deviceHashVector,
};

describe('relay client message parsing', () => {
  it('parses a runtime registration with an admission value', () => {
    const parsed = parseRelayClientMessage(
      JSON.stringify({ ...runtimeRegistration, admission: 'operator-secret' }),
    );
    expect(parsed).toEqual({
      kind: 'registration',
      registration: { ...runtimeRegistration, admission: 'operator-secret' },
    });
  });

  it('parses a device registration', () => {
    const device = {
      ...runtimeRegistration,
      role: 'device',
      token: deviceToken,
      peerTokenHash: runtimeHashVector,
    };
    expect(parseRelayClientMessage(JSON.stringify(device))).toEqual({
      kind: 'registration',
      registration: device,
    });
  });

  it('refuses as an invalid message text that is not a registration of this version shape', () => {
    const device = { ...runtimeRegistration, role: 'device' };
    for (const text of [
      'not json',
      '[]',
      JSON.stringify({ ...device, admission: 'operator-secret' }),
      JSON.stringify({ ...runtimeRegistration, extra: true }),
      JSON.stringify({ ...runtimeRegistration, token: 'short' }),
      JSON.stringify({ ...runtimeRegistration, role: 'observer' }),
      JSON.stringify({ ...runtimeRegistration, type: 'frame' }),
      JSON.stringify({ ...runtimeRegistration, admission: '' }),
    ]) {
      expect(parseRelayClientMessage(text)).toEqual({ kind: 'refusal', code: 'INVALID_MESSAGE' });
    }
  });

  it('refuses a registration of another protocol version as unsupported', () => {
    expect(parseRelayClientMessage(JSON.stringify({ ...runtimeRegistration, version: 2 }))).toEqual(
      { kind: 'refusal', code: 'UNSUPPORTED_VERSION' },
    );
  });
});

describe('relay notices', () => {
  it('reads back every notice the relay writes', () => {
    for (const notice of [
      { type: 'registered', peer: 'online' },
      { type: 'registered', peer: 'offline' },
      { type: 'peer', peer: 'online' },
      { type: 'peer', peer: 'offline' },
      { type: 'error', code: 'PEER_OFFLINE' },
      { type: 'error', code: 'MAILBOX_NOT_OPEN' },
    ] as const) {
      expect(JSON.parse(relayNoticeText(notice))).toEqual(notice);
      expect(parseRelayNotice(relayNoticeText(notice))).toEqual({ kind: 'notice', notice });
    }
  });

  it('reads text that is not a defined notice as invalid', () => {
    for (const text of [
      'not json',
      JSON.stringify({ type: 'error', code: 'SOMETHING_ELSE' }),
      JSON.stringify({ type: 'peer', peer: 'online', extra: 1 }),
    ]) {
      expect(parseRelayNotice(text)).toEqual({ kind: 'invalid' });
    }
  });

  it('gives every refusal its own close code in the application range 4000 to 4999', () => {
    const closeCodes = Object.values(RELAY_REFUSAL_CLOSE_CODES);
    expect(new Set(closeCodes).size).toBe(closeCodes.length);
    for (const closeCode of closeCodes) {
      expect(closeCode).toBeGreaterThanOrEqual(4_000);
      expect(closeCode).toBeLessThanOrEqual(4_999);
    }
  });
});
