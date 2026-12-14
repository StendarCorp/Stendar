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
- A pairing responder accepts any initiator key. Its result is a `pairing-candidate` with the phone's `initiatorKey`, and `session()` returns the session.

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
- Store nothing about the phone until the person proves, over the session that `session()` returns, that they hold the phone and see the daemon's own screen. Stendar shows a random code at the terminal, and the phone proves it knows that code with [the code proof](#code-proof) on that session. The phone never sends the code.

## Key commitment

The initiation payload is SHA-256 of the ASCII label `stendar-relay-channel-commitment-v1`, the initiator's static public key, and 32 random bytes. The completion payload reveals the 32 bytes. The responder fails a completion whose key and bytes do not match the commitment with `commitment-mismatch`. An initiator therefore fixes its static key before it sees the response. Only a holder of the pairing secret reaches a pairing session at all, and Stendar then gives each pairing link 3 tries at a 6-digit code that only its terminal shows.

## Code proof

A forged pairing code carries another responder key and pairing secret, so a phone that opens it runs its session with whoever made the code, and that party can run a second session with the daemon. The code proof keeps that party from passing the terminal code between the two sessions. It runs `CPACE-X25519-SHA512` from [draft-irtf-cfrg-cpace](https://datatracker.ietf.org/doc/draft-irtf-cfrg-cpace/) inside the session:

- The password is the terminal code as ASCII.
- The session ID is the Noise handshake hash, which `session.binding.handshakeHash` exposes. It differs for every handshake, so a share or a tag from one session fails in every other.
- The channel identifier is `stendar-pairing-cpace-v1`, the phone's static key and the daemon's static key, each length-prefixed. `session.binding` holds both keys as that side saw them in its handshake. The daemon stores the `initiatorKey` the proof ran under.
- The associated data of both shares is empty.

```ts
const offer = await offerCode({ code, binding: phoneSession.binding });
const verifier = await createCodeVerifier({ code: shownCode, binding: daemonSession.binding });
const answer = await verifier.answer(offer.share);
const confirmation = await offer.confirm(answer.share);
const check = await answer.check(confirmation.tag);
const confirmed = check.kind === 'matched' && (await confirmation.answerConfirms(check.tag));
```

The phone sends its share first, the daemon answers with its own share, and the phone then sends its tag. The daemon sends its tag only after the phone's tag checks. Each side derives two keys from the CPace intermediate key with HMAC-SHA-512 under the labels `stendar-pairing-confirm-phone` and `stendar-pairing-confirm-daemon`, and each tag is HMAC-SHA-512 under its side's key of the role and both shares. So the phone's tag sent back is not a daemon tag, and a tag from one attempt fails in the next. Tags are checked with WebCrypto's `verify`.

`createCodeVerifier()` maps the code to a curve point once, so the daemon should create it when it shows the code. Each `answer()` takes a fresh secret scalar. `offerCode()`, `confirm()`, `check()` and `answerConfirms()` each run once, and a second call rejects. A share that is not 32 bytes, or that gives an all-zero shared secret, such as a low-order point, returns `invalid-share`.

The map from the code to the curve is Elligator2 for curve25519 from [RFC 9380](https://www.rfc-editor.org/rfc/rfc9380#section-6.7.1), written with JavaScript BigInt arithmetic, whose time can depend on its input. It handles only a value derived from the code and public session data. Scalars, static keys and the shared secret stay in WebCrypto's X25519. SECURITY records this as an accepted limit.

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

`initiatePairingHandshake()` and `initiateHandshake()` return the initiation frame and `readResponse()`. On success, `readResponse()` returns the completion frame and the session. `respondToHandshake()` and `readInitiation()` return the response frame and `readCompletion()`.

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

`tests/cpace.test.ts` replays the `CPACE-X25519-SHA512` test vectors of draft-irtf-cfrg-cpace, taken from the editor's copy at commit `8fb4056e1b9201927d9f651b9970d9d5660c7892`, which the IETF published as revision 21, and its low-order point vectors. `tests/elligator2.test.ts` replays the `curve25519_XMD:SHA-512_ELL2_RO_` and `_NU_` map vectors of RFC 9380, taken from `cfrg/draft-irtf-cfrg-hash-to-curve` at commit `664b13592116cecc9e52fb192dcde0ade36f904e`, and checks an input of zero and inputs at or above the field prime. `tests/fixtures` holds both sets.

`tests/browser.test.ts` serves `dist` from `127.0.0.1` to headless Chrome over the DevTools protocol. It pairs a page in Chrome with a daemon side in Node and opens frames in both directions. It also loads the page from `relay-channel.test`, which Chrome maps to `127.0.0.1` and does not treat as a secure context. Chrome runs with its background network requests turned off and with every other host name unresolvable. The test passes `--no-sandbox` only when it runs as root or when `CI` is `true`.

The browser test needs `google-chrome`, `google-chrome-stable`, `chromium`, or `chromium-browser` on `PATH`. It declares the `ubuntu-latest` lane, whose GitHub runner image includes Google Chrome, so it fails there without a browser and skips with the reason elsewhere. Each browser test starts its own Chrome, so `vitest.config.ts` gives every test 30 seconds instead of Vitest's 5-second default. A cold browser start on a loaded runner can take longer than 5 seconds. The browser tests also run in a Vitest project of their own, after the package's other test files in the same Vitest run finish, so none of those load the runner while Chrome starts. Other packages' tests can still run at the same time when several packages test at once. That project starts Chrome once before its tests, because the first start on a fresh runner can take many seconds. It gives that start 60 seconds and goes on without it if Chrome does not listen by then. `pnpm check:browser-test-timeout` holds every package that launches a browser to these rules.
