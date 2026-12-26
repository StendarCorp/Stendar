# @stendar/paired-phone-protocol

Private module that defines what the Stendar daemon and a paired phone say to each other: the pairing code that the daemon shows, and the application messages that travel inside the end-to-end channel of [`@stendar/relay-channel`](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-channel/README.md). The daemon and the phone page both import this module.

The module performs no I/O, reads no environment values, and imports no Node builtin, so a browser page can load it. It depends only on [`@stendar/relay-protocol`](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-protocol/README.md), zod, and the zod-only contract entrypoints of [`@stendar/control`](https://github.com/StendarCorp/Stendar/blob/main/control/README.md): `contracts/decision-material`, `contracts/paired-phone` and `contracts/relay-wire`. Control owns the decision material, the passkey, the waiting proposal summary, the recent decision, the list limit and the relay URL rule. This module re-exports them under the names it uses in its messages.

## Pairing code

`encodePairingCode` writes these bytes in this order, as unpadded base32 in the RFC 4648 alphabet of capital letters and the digits 2 to 7:

1. The version byte, which is 1.
2. The 32 bytes of the phone's one-time pairing token.
3. The 32 bytes of the hash of the daemon's one-time pairing token.
4. The daemon's 32-byte X25519 static public key.
5. The 32-byte pairing secret.
6. The relay URL in UTF-8.

The two tokens follow the relay protocol's mailbox scheme, so the phone registers as the device of the pairing mailbox. `parsePairingCode` refuses another version as `unsupported-version`. It refuses as `invalid` a code of another length, a code with another relay URL, and any spelling other than the one `encodePairingCode` writes.

The daemon refuses to send any text that looks like a secret, such as a recovery code. A code holds no hyphen and no small letter, so it is one word of more than 200 characters, and no secret pattern matches it, whatever its bytes.

Control's relay URL rule, which this module re-exports, accepts a `wss:` URL, or a `ws:` URL on `127.0.0.1`, `[::1]`, or `localhost`, with no credentials, query, or fragment. `relayPageUrl` gives the page that the relay serves: the directory that holds the relay path, over `https:`, or `http:` for a loopback relay. `pairingLink` puts the code in the fragment of that page's URL. A browser sends no fragment in a request, so the code is not in any request the relay host receives. The page that the relay host serves reads the fragment, though, so a relay host that serves a hostile page can read the code. Pair only through a relay host you trust to serve the Stendar phone page.

## Pinned handshakes

After pairing, both sides open the phone's permanent mailbox with a pinned handshake. `pairedPhonePrologue` gives its prologue, the ASCII bytes of `stendar-paired-phone-v1:` followed by the mailbox ID. A handshake on another mailbox binds another prologue and fails.

## Proving the terminal code

The phone never sends the code the person types. It proves the code with CPace, a password-authenticated key exchange, inside the pairing session, through `offerCode` and `createCodeVerifier` from [`@stendar/relay-channel`](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-channel/README.md). A middleman that runs one session with the phone and another with the daemon cannot relay the proof, because each proof is bound to the handshake hash and both static keys of its own session. Each try gives such a middleman one guess at the code.

A try takes four messages in this order: `code-share`, `code-answer`, `code-confirmation`, then `terminal-code-refused` or `mailbox-assignment`. The daemon counts the try before it sends `code-answer`, and it sends its own tag only in `mailbox-assignment`, after the phone's tag matched. The daemon ends the pairing on a message out of this order, on a second share in one try, and on any other message, including the code itself. The phone counts its own tries and stops after three, whatever number of tries the other end says is left.

## Messages

Every message is one JSON text with `version` 1 and a `type`, sealed as one transport frame.

| Sender | Type                             | Meaning                                                                                                                                                                                                                                     |
| ------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phone  | `code-share`                     | Sent over the pairing session: the phone's CPace share, made from the code the person typed.                                                                                                                                                |
| Daemon | `code-answer`                    | Sent over the pairing session: the daemon's CPace share. It counts one of the person's tries.                                                                                                                                               |
| Phone  | `code-confirmation`              | Sent over the pairing session: the phone's confirmation tag for this try.                                                                                                                                                                   |
| Daemon | `terminal-code-refused`          | Sent over the pairing session: the code was wrong, with how many tries are left.                                                                                                                                                            |
| Daemon | `mailbox-assignment`             | Sent once, over the pairing session: the device token, the runtime token hash and the daemon's tag.                                                                                                                                         |
| Phone  | `register-passkey`               | Answer a registration challenge with the browser's WebAuthn registration response. Accepted once.                                                                                                                                           |
| Daemon | `passkey-registered`             | The daemon stored the passkey on the phone's record.                                                                                                                                                                                        |
| Phone  | `list-waiting-proposals`         | List the proposals that wait for this person's decision.                                                                                                                                                                                    |
| Daemon | `waiting-proposals`              | At most 20 proposals, newest first, each with its title and expiry.                                                                                                                                                                         |
| Phone  | `read-decision-material`         | Read the decision material of one waiting proposal.                                                                                                                                                                                         |
| Daemon | `decision-material`              | The decision material that `stendar proposals decide` shows, with the outcomes this phone may record. While nobody can approve the proposal, `approval` says why, as `emergency_stop` or `unavailable`, and the outcomes hold no `approve`. |
| Phone  | `list-recent-decisions`          | List the person's most recent decisions.                                                                                                                                                                                                    |
| Daemon | `recent-decisions`               | At most 20 decisions, newest first.                                                                                                                                                                                                         |
| Phone  | `begin-passkey-registration`     | Ask for a challenge to register this phone's passkey.                                                                                                                                                                                       |
| Daemon | `passkey-registration-challenge` | The challenge, its expiry and the relying party the passkey registers with.                                                                                                                                                                 |
| Phone  | `begin-decision`                 | Ask for a challenge to approve or reject one waiting proposal.                                                                                                                                                                              |
| Daemon | `decision-challenge`             | The challenge, its expiry, the proposal and outcome it binds, and the passkey that must sign it.                                                                                                                                            |
| Phone  | `decide`                         | Answer a decision challenge, with a passkey assertion to approve, or with none to reject.                                                                                                                                                   |
| Daemon | `decided`                        | The daemon recorded the decision, with the proposal, the outcome and its title.                                                                                                                                                             |
| Phone  | `emergency-stop`                 | Stop everything, with a stop ID that the phone makes for this one press and never sends a second time.                                                                                                                                      |
| Daemon | `stopped`                        | Stendar stopped, with how many actions that stop cancelled.                                                                                                                                                                                 |
| Daemon | `already-stopped`                | Stendar is stopped. It took a stop with this ID before, or how many actions it cancelled is unknown.                                                                                                                                        |
| Phone  | `read-notifications`             | Ask whether this phone gets a push when a proposal starts waiting, and for Stendar's push key.                                                                                                                                              |
| Phone  | `turn-on-notifications`          | Store the browser's push subscription, whose endpoint is on a push service Stendar sends to.                                                                                                                                                |
| Phone  | `turn-off-notifications`         | Delete the phone's push subscription.                                                                                                                                                                                                       |
| Daemon | `notifications`                  | Whether the phone has a push subscription, with the public key that signs Stendar's pushes.                                                                                                                                                 |
| Daemon | `error`                          | A refused request, with its request ID when the request carried one.                                                                                                                                                                        |

Each phone request carries a `requestId` of 1 to 64 base64url characters, and the answer repeats it. `register-passkey` and `decide` carry the fields of the browser's WebAuthn response, in unpadded base64url, as `src/messages.ts` defines them. To change the passkey, revoke the phone and pair it again.

An `error` answer carries one of these codes:

| Code                         | Meaning                                                                                                                     |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `invalid-request`            | `parsePhoneRequest` could not read the request.                                                                             |
| `unsupported-version`        | The request has another protocol version.                                                                                   |
| `unsupported-request`        | The request has a type this module does not define.                                                                         |
| `not-found`                  | The phone is revoked, the proposal no longer waits on this person, or Stendar refused the stop.                             |
| `passkey-already-registered` | The phone already holds a passkey.                                                                                          |
| `passkey-missing`            | An approval came from a phone with no passkey, or with no signature.                                                        |
| `not-allowed`                | The decision settings or the cap rule out the outcome, or policy denies it.                                                 |
| `emergency-stop`             | An emergency stop is why the action never starts.                                                                           |
| `stale`                      | The proposal, its terms, its assignment or the person's authority moved on, it no longer waits, or someone lifted the stop. |
| `challenge-rejected`         | The challenge expired or was used, or the passkey or page origin changed since it was issued.                               |
| `assertion-rejected`         | The passkey assertion failed a check.                                                                                       |
| `clock-uncertain`            | An approval arrived while Stendar's clock is uncertain.                                                                     |
| `unavailable`                | The relay is off, the daemon could not use its records or encode its answer, or it cannot confirm the stop it recorded.     |

The daemon answers `unavailable` to every read while the relay is off, and to a list whose records it cannot read. It answers at most 60 requests in any minute on one phone's connection and closes the connection at the next one, so the phone reconnects with a new handshake. It answers at most 6 handshakes in any minute on one phone's mailbox and ignores another until the oldest of those six is a minute old.
