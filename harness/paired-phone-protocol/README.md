# @stendar/paired-phone-protocol

Private module that defines what the Stendar daemon and a paired phone say to each other: the pairing code that the daemon shows, and the application messages that travel inside the end-to-end channel of [`@stendar/relay-channel`](../relay-channel/README.md). The daemon and the phone page both import this module.

The module performs no I/O, reads no environment values, and imports no Node builtin, so a browser page can load it. It depends only on [`@stendar/relay-protocol`](../relay-protocol/README.md), zod, and the zod-only contract entrypoints of [`@stendar/control`](../../control/README.md): `contracts/decision-material`, `contracts/paired-phone` and `contracts/relay-wire`. Control owns the decision material, the passkey, the waiting proposal summary, the recent decision, the list limit and the relay URL rule. This module re-exports them under the names it uses in its messages.

## Pairing code

`encodePairingCode` writes these bytes in this order, as unpadded base64url:

1. The version byte, which is 1.
2. The 32 bytes of the phone's one-time pairing token.
3. The 32 bytes of the hash of the daemon's one-time pairing token.
4. The daemon's 32-byte X25519 static public key.
5. The 32-byte pairing secret.
6. The relay URL in UTF-8.

The two tokens follow the relay protocol's mailbox scheme, so the phone registers as the device of the pairing mailbox. `parsePairingCode` refuses another version as `unsupported-version`, and a code of another length or with another relay URL as `invalid`.

Control's relay URL rule, which this module re-exports, accepts a `wss:` URL, or a `ws:` URL on `127.0.0.1`, `[::1]`, or `localhost`, with no credentials, query, or fragment. `relayPageUrl` gives the page that the relay serves: the directory that holds the relay path, over `https:`, or `http:` for a loopback relay. `pairingLink` puts the code in the fragment of that page's URL. A browser sends no fragment in a request, so the code is not in any request the relay host receives. The page that the relay host serves reads the fragment, though, so a relay host that serves a hostile page can read the code. Pair only through a relay host you trust to serve the Stendar phone page.

## Pinned handshakes

After pairing, both sides open the phone's permanent mailbox with a pinned handshake. `pairedPhonePrologue` gives its prologue, the ASCII bytes of `stendar-paired-phone-v1:` followed by the mailbox ID. A handshake on another mailbox binds another prologue and fails.

## Messages

Every message is one JSON text with `version` 1 and a `type`, sealed as one transport frame.

| Sender | Type                     | Meaning                                                                                             |
| ------ | ------------------------ | --------------------------------------------------------------------------------------------------- |
| Daemon | `mailbox-assignment`     | Sent once, over the pairing session: the phone's permanent device token and the runtime token hash. |
| Phone  | `register-passkey`       | The passkey's credential ID, public key, COSE algorithm, and page origin. Accepted once per phone.  |
| Daemon | `passkey-registered`     | The daemon stored the passkey on the phone's record.                                                |
| Phone  | `list-waiting-proposals` | List the proposals that wait for this person's decision.                                            |
| Daemon | `waiting-proposals`      | At most 20 proposals, newest first, each with its title and expiry.                                 |
| Phone  | `read-decision-material` | Read the decision material of one waiting proposal.                                                 |
| Daemon | `decision-material`      | The decision material that `stendar proposals decide` shows.                                        |
| Phone  | `list-recent-decisions`  | List the person's most recent decisions.                                                            |
| Daemon | `recent-decisions`       | At most 20 decisions, newest first.                                                                 |
| Daemon | `error`                  | A refused request, with its request ID when the request carried one.                                |

Each phone request carries a `requestId` of 1 to 64 base64url characters, and the answer repeats it. `parsePhoneRequest` refuses a request of another version as `unsupported-version`, a type that the module does not define as `unsupported-request`, and any other malformed request as `invalid-request`. The daemon also answers `not-found`, `unavailable`, and `passkey-already-registered` for a second `register-passkey` on a phone that holds a passkey. To change the passkey, revoke the phone and pair it again.

In `register-passkey`, `credentialId` is the passkey's credential ID and `publicKey` is its public key as a DER-encoded SubjectPublicKeyInfo, both in unpadded base64url. `algorithm` is the COSE algorithm identifier of that key, such as -7 for ES256.

The daemon answers `unavailable` to every read while the relay is off, and to a list whose records it cannot read. It answers at most 60 requests in any minute on one phone's connection and closes the connection at the next one, so the phone reconnects with a new handshake. It answers at most 6 handshakes in any minute on one phone's mailbox and ignores another until the oldest of those six is a minute old.
