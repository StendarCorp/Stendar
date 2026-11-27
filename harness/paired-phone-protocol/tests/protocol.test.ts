import { RelayTokenHashSchema, RelayTokenSchema, MailboxIdSchema } from '@stendar/relay-protocol';
import { describe, expect, it } from 'vitest';

import {
  encodePairingCode,
  encodePhoneMessage,
  encodeRuntimeMessage,
  pairedPhonePrologue,
  pairingLink,
  parsePairingCode,
  parsePairingLink,
  parsePhoneRequest,
  parseRuntimeMessage,
  type PairingCode,
  type PhoneRequest,
  type RuntimeMessage,
} from '../src/index.js';

const base64urlOf = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
const fieldOf = (first: number): string =>
  base64urlOf(Uint8Array.from({ length: 32 }, (_, index) => first + index));

const deviceToken = RelayTokenSchema.parse(fieldOf(32));
const runtimeTokenHash = RelayTokenHashSchema.parse(fieldOf(96));
const responderKey = Uint8Array.from({ length: 32 }, (_, index) => index + 64);
const pairingSecret = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);

const code: PairingCode = {
  relayUrl: 'wss://relay.example.test/relay',
  deviceToken,
  runtimeTokenHash,
  responderKey,
  pairingSecret,
};

const material: Extract<RuntimeMessage, { readonly type: 'decision-material' }>['material'] = {
  revision: 'decision-material.v1',
  effectType: 'exchange-order',
  title: 'Buy 0.01 BTC',
  lines: [{ label: 'Amount', value: '0.01 BTC', disclosureClass: 'terms' }],
  consequences: 'Coinbase fills a market order.',
  feeExplanation: 'Coinbase charges its taker fee.',
  expiresAt: '2026-11-23T12:10:00.000Z',
};

const bytesOf = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );

describe('pairing code', () => {
  it('lays out version 1, the device token, the runtime token hash, the responder key, the pairing secret, then the relay URL', () => {
    const bytes = bytesOf(encodePairingCode(code));
    expect(bytes[0]).toBe(1);
    expect(bytes.slice(1, 33)).toEqual(bytesOf(deviceToken));
    expect(bytes.slice(33, 65)).toEqual(bytesOf(runtimeTokenHash));
    expect(bytes.slice(65, 97)).toEqual(responderKey);
    expect(bytes.slice(97, 129)).toEqual(pairingSecret);
    expect(new TextDecoder().decode(bytes.slice(129))).toBe(code.relayUrl);
  });

  it('reads back every field it wrote', () => {
    expect(parsePairingCode(encodePairingCode(code))).toEqual({ kind: 'pairing-code', code });
  });

  it('refuses a code of another version as unsupported, and a short code or a code with a non-WebSocket URL as invalid', () => {
    const bytes = bytesOf(encodePairingCode(code));
    const rewritten = (changed: Uint8Array) =>
      btoa(String.fromCharCode(...changed))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/u, '');
    expect(parsePairingCode(rewritten(Uint8Array.of(2, ...bytes.slice(1))))).toEqual({
      kind: 'unsupported-version',
    });
    expect(parsePairingCode(rewritten(bytes.slice(0, 128)))).toEqual({ kind: 'invalid' });
    const httpUrl = new TextEncoder().encode('https://relay.example.test/relay');
    expect(parsePairingCode(rewritten(Uint8Array.of(...bytes.slice(0, 129), ...httpUrl)))).toEqual({
      kind: 'invalid',
    });
    expect(parsePairingCode('not base64url!')).toEqual({ kind: 'invalid' });
  });

  it('puts the whole code in the fragment of a link to the page that the relay serves, which the browser sends in no request and that page reads', () => {
    const link = pairingLink(code);
    const url = new URL(link);
    expect(`${url.origin}${url.pathname}${url.search}`).toBe('https://relay.example.test/');
    expect(url.hash.slice(1)).toBe(encodePairingCode(code));
    expect(parsePairingLink(link)).toEqual({ kind: 'pairing-code', code });
  });

  it('writes no code for a relay URL outside the rule that control owns', () => {
    expect(() =>
      encodePairingCode({ ...code, relayUrl: 'https://relay.example.test/relay' }),
    ).toThrow(RangeError);
  });
});

describe('pinned handshake prologue', () => {
  it('binds the paired-phone version label and the mailbox ID, so a handshake on another mailbox fails', () => {
    const mailbox = MailboxIdSchema.parse(fieldOf(128));
    const other = MailboxIdSchema.parse(fieldOf(160));
    expect(new TextDecoder().decode(pairedPhonePrologue(mailbox))).toBe(
      `stendar-paired-phone-v1:${mailbox}`,
    );
    expect(pairedPhonePrologue(mailbox)).not.toEqual(pairedPhonePrologue(other));
  });
});

describe('phone requests', () => {
  it('reads the three read requests and a passkey registration', () => {
    const requests: readonly PhoneRequest[] = [
      { version: 1, type: 'list-waiting-proposals', requestId: 'r1' },
      {
        version: 1,
        type: 'read-decision-material',
        requestId: 'r2',
        actionId: `act_${'a'.repeat(32)}`,
      },
      { version: 1, type: 'list-recent-decisions', requestId: 'r3' },
      {
        version: 1,
        type: 'register-passkey',
        requestId: 'r4',
        credentialId: 'AAEC',
        publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQc',
        algorithm: -7,
        origin: 'https://relay.example.test',
      },
    ];
    for (const request of requests) {
      expect(parsePhoneRequest(encodePhoneMessage(request))).toEqual({ kind: 'request', request });
    }
  });

  it('refuses a request type it does not define as unsupported, and answers to its request ID', () => {
    expect(
      parsePhoneRequest(
        JSON.stringify({ version: 1, type: 'decide', requestId: 'r9', actionId: 'x' }),
      ),
    ).toEqual({ kind: 'refusal', code: 'unsupported-request', requestId: 'r9' });
  });

  it('refuses another version as unsupported-version and malformed text as invalid-request', () => {
    expect(
      parsePhoneRequest(
        JSON.stringify({ version: 2, type: 'list-recent-decisions', requestId: 'r1' }),
      ),
    ).toEqual({ kind: 'refusal', code: 'unsupported-version', requestId: 'r1' });
    expect(parsePhoneRequest('{')).toEqual({
      kind: 'refusal',
      code: 'invalid-request',
      requestId: null,
    });
    expect(
      parsePhoneRequest(
        JSON.stringify({
          version: 1,
          type: 'read-decision-material',
          requestId: 'r1',
          actionId: 'act_1',
        }),
      ),
    ).toEqual({ kind: 'refusal', code: 'invalid-request', requestId: 'r1' });
  });

  it('refuses a passkey whose origin is not an HTTPS origin', () => {
    expect(
      parsePhoneRequest(
        JSON.stringify({
          version: 1,
          type: 'register-passkey',
          requestId: 'r1',
          credentialId: 'AAEC',
          publicKey: 'AAEC',
          algorithm: -7,
          origin: 'http://relay.example.test',
        }),
      ),
    ).toEqual({ kind: 'refusal', code: 'invalid-request', requestId: 'r1' });
  });
});

describe('runtime messages', () => {
  it('reads every message the runtime sends', () => {
    const messages: readonly RuntimeMessage[] = [
      { version: 1, type: 'mailbox-assignment', deviceToken, runtimeTokenHash },
      { version: 1, type: 'passkey-registered', requestId: 'r4' },
      {
        version: 1,
        type: 'waiting-proposals',
        requestId: 'r1',
        proposals: [
          {
            actionId: `act_${'a'.repeat(32)}`,
            title: material.title,
            effectType: material.effectType,
            assignedAt: '2026-11-23T12:00:00.000Z',
            expiresAt: material.expiresAt,
          },
        ],
      },
      {
        version: 1,
        type: 'decision-material',
        requestId: 'r2',
        actionId: `act_${'a'.repeat(32)}`,
        material,
      },
      {
        version: 1,
        type: 'recent-decisions',
        requestId: 'r3',
        decisions: [
          {
            actionId: `act_${'b'.repeat(32)}`,
            outcome: 'rejected',
            decidedAt: '2026-11-23T11:00:00.000Z',
            title: null,
          },
        ],
      },
      { version: 1, type: 'error', requestId: null, code: 'unsupported-request' },
      { version: 1, type: 'error', requestId: 'p1', code: 'passkey-already-registered' },
    ];
    for (const message of messages) {
      expect(parseRuntimeMessage(encodeRuntimeMessage(message))).toEqual({
        kind: 'message',
        message,
      });
    }
  });

  it('refuses a runtime message of another version', () => {
    expect(
      parseRuntimeMessage(
        JSON.stringify({ version: 2, type: 'passkey-registered', requestId: 'r' }),
      ),
    ).toEqual({ kind: 'invalid' });
  });
});
