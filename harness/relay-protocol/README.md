# @stendar/relay-protocol

Private module that defines the wire protocol of the Stendar relay. The relay has two kinds of client: the runtime, which is one Stendar daemon, and the device, which is a phone paired with it. The relay, the daemon, and the phone page import this module.

The module performs no I/O, reads no environment values, and imports no Node builtin, so a browser page can load it. It hashes with WebCrypto through `globalThis.crypto.subtle`.

## Encoding

Every token, token hash, and mailbox ID is 32 bytes, written as 43 characters of unpadded base64url from [RFC 4648 section 5](https://www.rfc-editor.org/rfc/rfc4648#section-5). The schemas accept only the canonical spelling, whose last character carries no unused bits.

## Tokens and mailbox IDs

A relay token is 32 random bytes. `createRelayToken` makes one with `crypto.getRandomValues`. A token hash is SHA-256 of the token's 32 bytes.

A mailbox ID is SHA-256 of these bytes in this order:

1. The 24 ASCII bytes `stendar-relay-mailbox-v1`.
2. The 32 bytes of the runtime token hash.
3. The 32 bytes of the device token hash.

Each side knows its own token and the other side's token hash. A runtime registration hashes its own token into the second place. A device registration hashes its own token into the third place. `registrationMailboxId` derives the mailbox ID from a registration in that order.

Pairing uses the same scheme. Stendar mints both tokens and gives the phone its token and the runtime token hash.

## Registration

A client's first WebSocket message is a JSON text message:

```json
{
  "type": "register",
  "version": 1,
  "role": "runtime",
  "mailboxId": "<mailbox ID>",
  "token": "<own token>",
  "peerTokenHash": "<other side's token hash>",
  "admission": "<optional admission value>"
}
```

`role` is `runtime` or `device`. Only a runtime registration may carry `admission`, an opaque string of 1 to 1,024 characters that the relay's admission mode checks. No other field is allowed. `createRelayRegistration` builds a registration. `parseRelayClientMessage` parses one. It refuses any other text as `INVALID_MESSAGE`, and a registration that names another version as `UNSUPPORTED_VERSION`.

A registration carries the client's own token, so the relay can check that the token derives the mailbox ID. Anyone who reads a registration can register for the same role and mailbox and displace that client with `REPLACED`. Clients therefore reach the relay only over TLS, which keeps registrations off the wire in clear text. A client that displaces another still cannot read or forge its frames: the runtime and the device pin each other's key in their end-to-end encrypted session, so displacement interrupts the session but cannot impersonate either side.

After registration, data frames are binary WebSocket messages. The relay forwards each one unchanged to the other side. A client waits for the `registered` notice before it sends a data frame. The protocol defines no text message from a client other than the registration.

The relay serves the protocol at the path `RELAY_PATH`, which is `/relay`.

## Routing key

Each side adds a routing key to the relay address it connects to, such as `wss://relay.example.com/relay?r=7`. The key is the first four bits of the mailbox ID, written as one lowercase hex digit. Both sides of a mailbox therefore send the same key, and a proxy in front of several relays could send both to the same one without reading a message.

`relayConnectionUrl` builds the address from a registration. It is the only function that returns a `RelayConnectionUrl`. `readRelayRoutingKey` reads the query of an address. It accepts only the spelling that `relayConnectionUrl` writes, so an address with a second key or another parameter holds no key. The relay refuses a registration whose mailbox does not match the key in the address with `MAILBOX_MISMATCH`.

## Notices

The relay sends JSON text notices. `relayNoticeText` writes a notice, and `parseRelayNotice` reads one.

| Notice                                                        | Meaning                                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `{"type":"registered","peer":"online"}` or `"peer":"offline"` | The registration succeeded. `peer` says whether the other side is connected now.                       |
| `{"type":"peer","peer":"online"}`                             | The other side registered, or a newer connection replaced it. Start a new encrypted session with it.   |
| `{"type":"peer","peer":"offline"}`                            | The other side disconnected.                                                                           |
| `{"type":"error","code":"PEER_OFFLINE"}`                      | The relay dropped a data frame because the other side is not connected. The connection stays open.     |
| `{"type":"error","code":"<refusal code>"}`                    | The relay refused the connection. It closes the connection with the close code that the refusal names. |

`RELAY_REFUSAL_CLOSE_CODES` maps each refusal code to its WebSocket close code. The close reason is the refusal code.

| Refusal code           | Close code | Cause                                                                                                                                                                    |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `INVALID_MESSAGE`      | 4000       | A first message that is not a registration, a binary frame before registration, a message while the relay checks the registration, or a text message after registration. |
| `UNSUPPORTED_VERSION`  | 4001       | A registration for another protocol version.                                                                                                                             |
| `MAILBOX_MISMATCH`     | 4002       | The token and the peer token hash do not derive the mailbox ID, or the address carries no routing key or not the one of that mailbox.                                    |
| `MAILBOX_NOT_OPEN`     | 4003       | A device registered while no runtime held the mailbox.                                                                                                                   |
| `ADMISSION_REFUSED`    | 4004       | The relay's admission mode refused the runtime.                                                                                                                          |
| `REGISTRATION_TIMEOUT` | 4005       | The registration did not complete within the relay's registration timeout.                                                                                               |
| `IDLE_TIMEOUT`         | 4006       | No message or ping arrived from the client, and no data frame went to it, for the relay's idle timeout.                                                                  |
| `RATE_LIMITED`         | 4007       | The client sent more data frames per second than the relay allows.                                                                                                       |
| `REPLACED`             | 4008       | A newer connection registered for the same role and mailbox.                                                                                                             |

See the [relay README](https://github.com/StendarCorp/Stendar/blob/main/apps/relay/README.md) for the relay's limits and the close codes it sends without a notice.
