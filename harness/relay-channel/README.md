# @stendar/relay-channel

Private module for an end-to-end channel between the local-runtime daemon and a paired phone's browser page. A relay between the two carries only ciphertext. The relay host also serves the phone page, so it can read what that page reads. The module is written for the daemon and for the phone page, and both import it.

The module performs no I/O. It takes and returns `Uint8Array` frames, and the caller moves them over the relay. It uses only WebCrypto through `globalThis.crypto.subtle`, so one code path runs in Node 22.13 and later and in browsers. It imports no dependency and no Node builtin.

A browser offers `crypto.subtle` only in a secure context, so serve the phone page over HTTPS or from localhost. Without `crypto.subtle`, each function that needs it throws an `Error` that says so.

## Protocol

The channel runs `Noise_XX_25519_AESGCM_SHA256` from revision 34 of the [Noise Protocol Framework](https://noiseprotocol.org/noise.html). The phone is the initiator and the daemon is the responder:

```text
-> e
<- e, ee, s, es
-> s, se
```

## Prologues

Each handshake binds a prologue, which starts with an ASCII label for its mode:

- A pairing handshake binds `stendar-relay-channel-v1-pairing` followed by the pairing secret. The caller passes no other prologue bytes.
- A pinned handshake binds `stendar-relay-channel-v1-pinned` followed by the caller's `prologue`. Both sides must pass the same bytes, such as an identifier of the pairing that both sides stored. An empty `prologue` throws `RangeError`.

When the two sides bind different prologues, the phone fails on the response with `authentication-failed`.

## Keys and pinning

`StaticKey.generate()` creates an X25519 key whose private key is a non-extractable `CryptoKey`. A page can store that `CryptoKey` in IndexedDB and rebuild the key with `StaticKey.fromPrivateKey()`, which derives the public key as X25519 of the private key and the base point 9, as [RFC 7748](https://www.rfc-editor.org/rfc/rfc7748#section-6.1) defines it. `fromPrivateKey()` throws `TypeError` for a key that is extractable or that is not an X25519 private key with the `deriveBits` usage. `x25519PublicKey()` throws `RangeError` for bytes that are not 32 long.

Each handshake generates its own non-extractable ephemeral key. A caller cannot supply one. The package exports only its entry point, so the internal Noise module, which accepts other X25519 functions to replay test vectors, cannot be imported.

Each side pins its peer's static key:

- `initiatePairingHandshake()` and `initiateHandshake()` take `responderKey`, the daemon key. When the response decrypts to another key, the phone fails with `responder-key-mismatch` and writes no completion.
- `respondToHandshake()` takes `initiatorKey`, the phone key that the daemon pinned at pairing. A completion from another key fails with `initiator-key-mismatch`.
- A pairing responder accepts any initiator key. Its result is a `pairing-candidate` with the phone's `initiatorKey` and the six digits, and `confirm()` returns the session.

## Pairing

The daemon puts its static public key and a pairing secret of at least 16 random bytes in the pairing code. The phone reads both from the code and starts the handshake. The daemon passes the initiation to its pairing responder:

```ts
const started = await initiatePairingHandshake({
  pairingSecret,
  staticKey: phoneKey,
  responderKey,
});

const responder = createPairingResponder({ pairingSecret, staticKey: daemonKey });
const answer = await responder.readInitiation(started.frame);
```

A pairing secret shorter than 16 bytes throws `RangeError` on either side. A phone without the pairing secret fails on the response with `authentication-failed`.

A pairing responder reads one initiation. It refuses every later initiation with `step-already-taken`, also when it refused the first one.

The daemon must do the following:

- Generate a new pairing secret with `crypto.getRandomValues()` for each pairing code, and create one pairing responder for that secret.
- Show a new pairing code after a pairing handshake fails.
- Store nothing about the phone until the person proves, over the session that `confirm()` returns, that they hold the phone and see the daemon's own screen. Stendar shows a random code at the terminal, and the phone sends it on that session. Comparing the six digits below is not that proof, because a person can answer that they match without looking, and whoever holds the phone derives them without seeing the terminal.

## Short authentication string

Both sides derive six digits from the final handshake hash. The digits are HMAC-SHA-256 keyed by the handshake hash over the ASCII string `stendar-sas-v1`. The first eight bytes of the result are read as a big-endian unsigned integer, reduced modulo 1,000,000, and padded with zeros to six digits.

The reduction has a modulo bias. 2^64 is 18,446,744,073,709 times 1,000,000 plus 551,616. So each value from `000000` to `551615` comes from 18,446,744,073,710 of the 2^64 inputs, and each value from `551616` to `999999` comes from one input fewer. The two probabilities differ by a factor of about 5.4 times 10^-14.

The initiation payload is SHA-256 of the ASCII label `stendar-relay-channel-commitment-v1`, the initiator's static public key, and 32 random bytes. The completion payload reveals the 32 bytes. The responder fails a completion whose key and bytes do not match the commitment with `commitment-mismatch`. An initiator therefore fixes its static key before it sees the response. A man in the middle that runs one pairing handshake with each side then matches the two sets of digits with a chance of one in 1,000,000. Because a pairing responder reads one initiation, it gets one chance for each pairing code.

## Frames

Every frame starts with a version byte, which is 1, and a message type byte. A frame is at most 65,535 bytes, so a relay must carry frames of that size.

| Type       | Byte | Body after the 2-byte header                                                                       | Frame bytes  |
| ---------- | ---- | -------------------------------------------------------------------------------------------------- | ------------ |
| Initiation | 1    | The 32-byte ephemeral key and the 32-byte commitment                                               | 66           |
| Response   | 2    | The 32-byte ephemeral key, the 48-byte encrypted static key, and a 16-byte encrypted empty payload | 98           |
| Completion | 3    | The 48-byte encrypted static key and the 48-byte encryption of the 32 random bytes                 | 98           |
| Transport  | 4    | The AES-GCM ciphertext of the plaintext, with the 2-byte header as associated data                 | 18 to 65,535 |

A handshake step refuses a frame with another version with `unsupported-version`, another type with `unexpected-frame-type`, and another length with `malformed-frame`. A changed bit in an initiation, a response, or a completion fails the handshake with `authentication-failed`. A Diffie-Hellman result of all zeros, such as one from a low-order point, fails with `invalid-public-key`, also on a runtime whose X25519 returns the zeros instead of an error.

## Handshake steps

`initiatePairingHandshake()` and `initiateHandshake()` return the initiation frame and `readResponse()`. On success, `readResponse()` returns the completion frame, the session, and the digits. `respondToHandshake()` and `readInitiation()` return the response frame and `readCompletion()`.

A step returns `{ kind: 'failed', reason }` for a frame it refuses. When an error caused the failure, the result keeps that error as `cause`. Each step reads one frame. A second call fails with `step-already-taken`, so a failed step is final and the peers start a new handshake.

Caller mistakes throw. They include a key of the wrong type or length, an empty `prologue`, a short pairing secret, and a `maxPlaintextBytes` out of range.

## Sessions

`seal(plaintext)` returns a transport frame and `open(frame)` returns its plaintext. A plaintext is at most 65,517 bytes, which `MAX_PLAINTEXT_BYTES` exports. `maxPlaintextBytes` sets a lower application limit for both directions of the session. A limit that is not a whole number from 0 to 65,517 throws `RangeError`. `seal()` of a plaintext above the limit throws `RangeError`, and the session stays open.

Any failure closes the session for good:

- A changed, replayed, or reordered frame fails with `authentication-failed`. The receive nonce is implicit and increases by one with each frame, so a frame decrypts only in its own position.
- A frame with another version fails with `unsupported-version`, and a frame with another type, including a handshake type, fails with `unexpected-frame-type`.
- A frame above the limit fails with `frame-too-large`.
- A cipher state that reaches nonce 2^64-1, which Noise reserves, fails with `nonce-exhausted`.

The closed result keeps the error that caused the close as `cause`. After the close, `seal()` and `open()` return the first reason. The peers then start a new handshake. Calls made without waiting settle in the order they were made.

The channel does not detect that the last frames of a session were dropped. As section 13 of the Noise specification says, the messages that use the channel must signal the end of a session themselves.

## Tests

`tests/noise.test.ts` replays the `Noise_XX_25519_AESGCM_SHA256` vector of the [cacophony test vectors](https://github.com/haskell-cryptography/cacophony). `tests/fixtures/cacophony-noise-xx-25519-aesgcm-sha256.json` holds that vector, extracted from `https://raw.githubusercontent.com/haskell-cryptography/cacophony/master/vectors/cacophony.txt`, whose SHA-256 is `3bde7c09a6f349ee11c825c50fcc02649f8f02a47c857a459206b357f9386cae`.

`tests/browser.test.ts` serves `dist` from `127.0.0.1` to headless Chrome over the DevTools protocol. It pairs a page in Chrome with a daemon side in Node and opens frames in both directions. It also loads the page from `relay-channel.test`, which Chrome maps to `127.0.0.1` and does not treat as a secure context. Chrome runs with its background network requests turned off and with every other host name unresolvable. The test passes `--no-sandbox` only when it runs as root or when `CI` is `true`.

The browser test needs `google-chrome`, `google-chrome-stable`, `chromium`, or `chromium-browser` on `PATH`. It declares the `ubuntu-latest` lane, whose GitHub runner image includes Google Chrome, so it fails there without a browser and skips with the reason elsewhere. Each browser test starts its own Chrome, so `vitest.config.ts` gives every test 30 seconds instead of Vitest's 5-second default. A cold browser start on a loaded runner can take longer than 5 seconds. `pnpm check:browser-test-timeout` holds every package that launches a browser to that rule.
