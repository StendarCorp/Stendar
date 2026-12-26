import { readFile } from 'node:fs/promises';
import { secretMaterialPaths } from '@stendar/control/contracts';
import { RelayTokenHashSchema, RelayTokenSchema, MailboxIdSchema } from '@stendar/relay-protocol';
import { describe, expect, it } from 'vitest';

import {
  encodePairingCode,
  encodePhoneMessage,
  encodeRuntimeMessage,
  encodePairingProof,
  pairedPhonePrologue,
  pairingLink,
  parsePairingCode,
  parsePairingLink,
  parsePhoneRequest,
  parseRuntimeMessage,
  parsePairingProof,
  PAIRED_PHONE_ERROR_CODES,
  TERMINAL_CODE_ATTEMPTS,
  PhoneStopIdSchema,
  type PairingCode,
  type PhoneRequest,
  type RuntimeMessage,
} from '../src/index.js';
import {
  PHONE_REQUEST_TYPES,
  RUNTIME_MESSAGE_TYPES,
  PAIRING_PROOF_TYPES,
} from '../src/messages.js';

const base64urlOf = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
const fieldOf = (first: number): string =>
  base64urlOf(Uint8Array.from({ length: 32 }, (_, index) => first + index));
const shareOf = (first: number) => Uint8Array.from({ length: 32 }, (_, index) => first + index);
const tagOf = (first: number) => Uint8Array.from({ length: 64 }, (_, index) => first + index);

const challengeId = (digit: string): string => `ppc_${digit.repeat(32)}`;
const stopIdOf = (first: number) => PhoneStopIdSchema.parse(fieldOf(first));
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

const base64urlBytes = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );

const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const bytesOf = (text: string): Uint8Array => {
  const bits = [...text]
    .map((character) => base32Alphabet.indexOf(character).toString(2).padStart(5, '0'))
    .join('');
  return Uint8Array.from({ length: Math.floor(bits.length / 8) }, (_, index) =>
    Number.parseInt(bits.slice(index * 8, index * 8 + 8), 2),
  );
};

const base32Of = (bytes: Uint8Array): string => {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return Array.from({ length: Math.ceil(bits.length / 5) }, (_, index) =>
    base32Alphabet.charAt(Number.parseInt(bits.slice(index * 5, index * 5 + 5).padEnd(5, '0'), 2)),
  ).join('');
};

const codeFromBytes = (bytes: Uint8Array, relayUrl: string): PairingCode => ({
  relayUrl,
  deviceToken: RelayTokenSchema.parse(base64urlOf(bytes.slice(1, 33))),
  runtimeTokenHash: RelayTokenHashSchema.parse(base64urlOf(bytes.slice(33, 65))),
  responderKey: bytes.slice(65, 97),
  pairingSecret: bytes.slice(97, 129),
});

describe('pairing code', () => {
  it('writes the code as unpadded RFC 4648 base32', () => {
    expect(encodePairingCode(code)).toBe(
      'AEQCCIRDEQSSMJZIFEVCWLBNFYXTAMJSGM2DKNRXHA4TUOZ4HU7D6YDBMJRWIZLGM5UGS2TLNRWW433QOFZHG5DVOZ3XQ6L2PN6H27T7IBAUEQ2EIVDEOSCJJJFUYTKOJ5IFCUSTKRKVMV2YLFNFWXC5LZP777X57T57V6PY673PL5HT6LY7B37O5XWOX2XJ5DT6NZPE4PRODYDXONZTULZPOJSWYYLZFZSXQYLNOBWGKLTUMVZXIL3SMVWGC6I',
    );
  });

  it('lays out version 1, the device token, the runtime token hash, the responder key, the pairing secret, then the relay URL', () => {
    const bytes = bytesOf(encodePairingCode(code));
    expect(bytes[0]).toBe(1);
    expect(bytes.slice(1, 33)).toEqual(base64urlBytes(deviceToken));
    expect(bytes.slice(33, 65)).toEqual(base64urlBytes(runtimeTokenHash));
    expect(bytes.slice(65, 97)).toEqual(responderKey);
    expect(bytes.slice(97, 129)).toEqual(pairingSecret);
    expect(new TextDecoder().decode(bytes.slice(129))).toBe(code.relayUrl);
  });

  it('reads back every field it wrote', () => {
    expect(parsePairingCode(encodePairingCode(code))).toEqual({ kind: 'pairing-code', code });
  });

  it('refuses a code of another version as unsupported, and a short code or a code with a non-WebSocket URL as invalid', () => {
    const bytes = bytesOf(encodePairingCode(code));
    expect(parsePairingCode(base32Of(Uint8Array.of(2, ...bytes.slice(1))))).toEqual({
      kind: 'unsupported-version',
    });
    expect(parsePairingCode(base32Of(bytes.slice(0, 128)))).toEqual({ kind: 'invalid' });
    const httpUrl = new TextEncoder().encode('https://relay.example.test/relay');
    expect(parsePairingCode(base32Of(Uint8Array.of(...bytes.slice(0, 129), ...httpUrl)))).toEqual({
      kind: 'invalid',
    });
    expect(parsePairingCode('not base32!')).toEqual({ kind: 'invalid' });
  });

  it('accepts only the spelling that encodePairingCode writes: no small letters and no stray bits after the last byte', () => {
    const written = encodePairingCode(code);
    expect(parsePairingCode(written.toLowerCase())).toEqual({ kind: 'invalid' });
    const last = base32Alphabet.indexOf(written.at(-1) ?? '');
    const respelled = `${written.slice(0, -1)}${base32Alphabet.charAt(last + 1)}`;
    expect(bytesOf(respelled)).toEqual(bytesOf(written));
    expect(parsePairingCode(respelled)).toEqual({ kind: 'invalid' });
  });

  it('writes a link in which no text looks like a secret, for fields whose base64url would spell a recovery code', () => {
    const recoveryCodeShaped = `AQAA-${'A'.repeat(20)}-${'A'.repeat(146)}`;
    const fields = codeFromBytes(base64urlBytes(recoveryCodeShaped), code.relayUrl);
    expect(secretMaterialPaths(`#${recoveryCodeShaped}`)).not.toEqual([]);

    const link = pairingLink(fields);

    expect(secretMaterialPaths(link)).toEqual([]);
    expect(parsePairingLink(link)).toEqual({ kind: 'pairing-code', code: fields });
  });

  it('writes no secret-looking text in links with random fields, on a hosted, a loopback and a hex-path relay address', () => {
    const relayUrls = [
      'wss://relay.stendar.com/relay',
      'ws://127.0.0.1:43123/relay',
      'wss://relay.example.test/0123456789abcdef012/relay',
    ];
    const flagged = relayUrls.flatMap((relayUrl) =>
      Array.from({ length: 2_000 }, () =>
        pairingLink(codeFromBytes(crypto.getRandomValues(new Uint8Array(129)), relayUrl)),
      ).filter((link) => secretMaterialPaths(link).length > 0),
    );

    expect(flagged).toEqual([]);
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
  it('reads the read requests, the passkey registration, the decision and the stop', () => {
    const requests: readonly PhoneRequest[] = [
      { version: 1, type: 'list-waiting-proposals', requestId: 'r1' },
      {
        version: 1,
        type: 'read-decision-material',
        requestId: 'r2',
        actionId: `act_${'a'.repeat(32)}`,
      },
      { version: 1, type: 'list-recent-decisions', requestId: 'r3' },
      { version: 1, type: 'begin-passkey-registration', requestId: 'r4' },
      {
        version: 1,
        type: 'register-passkey',
        requestId: 'r5',
        challengeId: challengeId('a'),
        credentialId: 'AAEC',
        clientDataJSON: 'AAEC',
        attestationObject: 'AAEC',
      },
      {
        version: 1,
        type: 'begin-decision',
        requestId: 'r6',
        actionId: `act_${'a'.repeat(32)}`,
        outcome: 'approve',
      },
      {
        version: 1,
        type: 'decide',
        requestId: 'r7',
        challengeId: challengeId('b'),
        assertion: {
          credentialId: 'AAEC',
          clientDataJSON: 'AAEC',
          authenticatorData: 'AAEC',
          signature: 'AAEC',
        },
      },
      { version: 1, type: 'decide', requestId: 'r9', challengeId: challengeId('c') },
      { version: 1, type: 'emergency-stop', requestId: 'r8', stopId: stopIdOf(128) },
    ];
    for (const request of requests) {
      expect(parsePhoneRequest(encodePhoneMessage(request))).toEqual({ kind: 'request', request });
    }
  });

  it('refuses a stop whose id a request counter could produce, and takes 32 random bytes', () => {
    const stopWith = (stopId: string): string =>
      JSON.stringify({ version: 1, type: 'emergency-stop', requestId: 'r8', stopId });
    const counters = ['r1', 'r8', '1', '', 'stop-once'];

    expect(counters.map((counter) => parsePhoneRequest(stopWith(counter)))).toEqual(
      counters.map(() => ({ kind: 'refusal', code: 'invalid-request', requestId: 'r8' })),
    );
    expect(parsePhoneRequest(stopWith(fieldOf(160))).kind).toBe('request');
    expect(() =>
      encodePhoneMessage({
        version: 1,
        type: 'emergency-stop',
        requestId: 'r8',
        stopId: 'r1',
      } as unknown as PhoneRequest),
    ).toThrow();
  });

  it('takes a push subscription only with an uncompressed P-256 point and keys in canonical unpadded base64url', () => {
    const point = Buffer.alloc(65, 0x11);
    point[0] = 0x04;
    const auth = Buffer.alloc(16, 0x22);
    const turnOn = (p256dh: string, secret: string): string =>
      JSON.stringify({
        version: 1,
        type: 'turn-on-notifications',
        requestId: 'n1',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
          p256dh,
          auth: secret,
        },
      });
    const compressed = Buffer.from(point);
    compressed[0] = 0x05;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const strayBits = (text: string): string =>
      `${text.slice(0, -1)}${alphabet.charAt(alphabet.indexOf(text.slice(-1)) + 1)}`;
    const refused = { kind: 'refusal', code: 'invalid-request', requestId: 'n1' };

    expect(
      parsePhoneRequest(turnOn(point.toString('base64url'), auth.toString('base64url'))).kind,
    ).toBe('request');
    expect(
      [
        turnOn(compressed.toString('base64url'), auth.toString('base64url')),
        turnOn(strayBits(point.toString('base64url')), auth.toString('base64url')),
        turnOn(point.toString('base64url'), strayBits(auth.toString('base64url'))),
      ].map(parsePhoneRequest),
    ).toEqual([refused, refused, refused]);
  });

  it('refuses a request type it does not define as unsupported, and answers to its request ID', () => {
    expect(
      parsePhoneRequest(
        JSON.stringify({ version: 1, type: 'approve', requestId: 'r9', actionId: 'x' }),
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

  it('refuses a registration or a decision that names no challenge of its own', () => {
    expect(
      parsePhoneRequest(
        JSON.stringify({
          version: 1,
          type: 'register-passkey',
          requestId: 'r1',
          credentialId: 'AAEC',
          clientDataJSON: 'AAEC',
          attestationObject: 'AAEC',
        }),
      ),
    ).toEqual({ kind: 'refusal', code: 'invalid-request', requestId: 'r1' });
    expect(
      parsePhoneRequest(
        JSON.stringify({
          version: 1,
          type: 'decide',
          requestId: 'r2',
          challengeId: 'ppc_not-a-challenge',
        }),
      ),
    ).toEqual({ kind: 'refusal', code: 'invalid-request', requestId: 'r2' });
    expect(
      parsePhoneRequest(
        JSON.stringify({
          version: 1,
          type: 'begin-decision',
          requestId: 'r3',
          actionId: `act_${'a'.repeat(32)}`,
          outcome: 'stop',
        }),
      ),
    ).toEqual({ kind: 'refusal', code: 'invalid-request', requestId: 'r3' });
  });
});

describe('runtime messages', () => {
  it('reads every message the runtime sends', () => {
    const messages: readonly RuntimeMessage[] = [
      {
        version: 1,
        type: 'mailbox-assignment',
        deviceToken,
        runtimeTokenHash,
        confirmation: tagOf(7),
      },
      { version: 1, type: 'code-answer', share: shareOf(9) },
      { version: 1, type: 'terminal-code-refused', attemptsLeft: 0 },
      { version: 1, type: 'terminal-code-refused', attemptsLeft: TERMINAL_CODE_ATTEMPTS - 1 },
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
      { version: 1, type: 'waiting-proposals', requestId: 'r1', proposals: [], unreadable: 2 },
      {
        version: 1,
        type: 'decision-material',
        requestId: 'r2',
        actionId: `act_${'a'.repeat(32)}`,
        material,
        outcomes: ['approve', 'reject'],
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
      {
        version: 1,
        type: 'passkey-registration-challenge',
        requestId: 'r4',
        challengeId: challengeId('a'),
        challenge: fieldOf(32),
        expiresAt: '2026-11-23T12:02:00.000Z',
        relyingPartyId: 'relay.example.test',
        algorithm: -7,
      },
      {
        version: 1,
        type: 'decision-challenge',
        requestId: 'r6',
        challengeId: challengeId('b'),
        challenge: fieldOf(64),
        expiresAt: '2026-11-23T12:02:00.000Z',
        credentialId: 'AAEC',
        relyingPartyId: 'relay.example.test',
        actionId: `act_${'a'.repeat(32)}`,
        outcome: 'approve',
      },
      {
        version: 1,
        type: 'decision-challenge',
        requestId: 'r9',
        challengeId: challengeId('c'),
        challenge: fieldOf(64),
        expiresAt: '2026-11-23T12:02:00.000Z',
        credentialId: null,
        relyingPartyId: 'relay.example.test',
        actionId: `act_${'a'.repeat(32)}`,
        outcome: 'reject',
      },
      {
        version: 1,
        type: 'decided',
        requestId: 'r7',
        actionId: `act_${'a'.repeat(32)}`,
        outcome: 'approved_once',
        title: material.title,
      },
      {
        version: 1,
        type: 'stopped',
        requestId: 'r8',
        cancelled: 4_096,
      },
      { version: 1, type: 'already-stopped', requestId: 'r9' },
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

  it('refuses a wrong-code answer that leaves a negative number of tries or all of them', () => {
    for (const attemptsLeft of [-1, TERMINAL_CODE_ATTEMPTS]) {
      expect(
        parseRuntimeMessage(
          JSON.stringify({ version: 1, type: 'terminal-code-refused', attemptsLeft }),
        ),
      ).toEqual({ kind: 'invalid' });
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

describe('the proof of the terminal code the phone sends while it pairs', () => {
  it('reads a code share and a code confirmation that it encoded', () => {
    const share = { version: 1, type: 'code-share', share: shareOf(3) } as const;
    const confirmation = { version: 1, type: 'code-confirmation', tag: tagOf(5) } as const;

    expect([
      parsePairingProof(encodePairingProof(share)),
      parsePairingProof(encodePairingProof(confirmation)),
    ]).toEqual([
      { kind: 'proof', proof: share },
      { kind: 'proof', proof: confirmation },
    ]);
  });

  it.each([
    { entry: '{"version":1,"type":"terminal-code","code":"012345"}', why: 'the code itself' },
    {
      entry: `{"version":1,"type":"code-share","share":"${base64urlOf(tagOf(1))}"}`,
      why: 'a 64-byte share',
    },
    {
      entry: `{"version":1,"type":"code-confirmation","tag":"${fieldOf(1)}"}`,
      why: 'a 32-byte tag',
    },
    { entry: `{"version":1,"type":"code-share","share":"${fieldOf(1)}=="}`, why: 'padding' },
    {
      entry: `{"version":1,"type":"code-share","share":"${fieldOf(1)}","x":1}`,
      why: 'an extra field',
    },
    { entry: `{"version":2,"type":"code-share","share":"${fieldOf(1)}"}`, why: 'version 2' },
    { entry: '{"version":1,"type":"code-share"', why: 'malformed JSON' },
  ])('refuses a proof with $why', ({ entry }) => {
    expect(parsePairingProof(entry)).toEqual({ kind: 'invalid' });
  });
});

describe('the package README message table', () => {
  it('names every message type the protocol defines, each under the side that sends it', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const rows = [...readme.matchAll(/^\| (Phone|Daemon) +\| `([a-z-]+)` +\|/gmu)].map(
      ([, sender, type]) => `${String(sender)} ${String(type)}`,
    );

    expect(rows.toSorted()).toEqual(
      [
        ...PHONE_REQUEST_TYPES.map((type) => `Phone ${type}`),
        ...PAIRING_PROOF_TYPES.map((type) => `Phone ${type}`),
        ...RUNTIME_MESSAGE_TYPES.map((type) => `Daemon ${type}`),
      ].toSorted(),
    );
  });

  it('names every error code the protocol defines, once each', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    const codes = [...readme.matchAll(/^\| `([a-z-]+)` +\| /gmu)].map(([, code]) => String(code));

    expect(codes.toSorted()).toEqual([...PAIRED_PHONE_ERROR_CODES].toSorted());
  });
});
