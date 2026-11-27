---
title: Paired phones
description: Turn the relay on, pair a phone by comparing six digits, see the relay status, and rename or revoke a paired phone.
sidebar:
  order: 20
---

A paired phone is a phone page that you pair with your Stendar daemon through a relay. A paired phone works in mode notify: it shows the proposals that wait on your decision and the terms of the one you open, and it decides nothing. Decide in the CLI with `stendar proposals decide <actionId>`.

The relay host serves the phone page, so a phone finishes pairing in its browser. The page needs a secure context, WebCrypto X25519, IndexedDB and a platform authenticator, which current Safari on iOS and iPadOS and current Chrome on Android have. On iOS and iPadOS, add the page to the Home Screen and pair from there, because Safari and each Home Screen app keep separate storage.

Every `stendar relay` command needs your login passphrase. Enter it at the prompt, or pass it on an inherited file descriptor with `--secret-fd <fd>`.

## What the relay sees

The daemon opens outbound WebSocket connections to the relay and opens no listener. The relay forwards end-to-end encrypted frames between the daemon and each paired phone, and it cannot read them. It does see connection metadata, such as IP addresses and connection times.

The relay host also serves the phone page. A browser sends no part of the link after `#` in a request, so the pairing code in the link is not in any request the relay host receives. The page itself reads that part of the link, though, and it reads what the daemon sends the phone. A relay host that serves a hostile page can read both. Pair only through a relay host you trust to serve the Stendar phone page.

## Turn the relay on

For a relay that you choose and run, a user-operated relay, pass its `wss:` address:

```bash
stendar relay enable --url wss://relay.example.com/relay
```

If the relay needs a shared secret, add `--shared-secret` to enter it at a prompt, or `--shared-secret-fd <fd>` to read it from an inherited file descriptor. A `ws:` address works only on this computer, at `127.0.0.1`, `[::1]` or `localhost`, for a test relay. The address must carry no user name, password, query or fragment. Stendar refuses an address that looks like a credential, key or recovery code, and an address whose page address would look like one, with `relay_url_invalid`.

For the Stendar-operated relay at `wss://relay.stendar.com/relay`, pass `--hosted`:

```bash
stendar relay enable --hosted
```

Add `--admission-token` or `--admission-token-fd <fd>` when you have an admission token. Before it turns the relay on, the command prints this notice to stderr:

```text
Stendar Corp. operates the Stendar-operated Relay.
It sees connection metadata, such as IP addresses and connection times, but it cannot decrypt the traffic it forwards between this computer and your phone.
Using the Stendar-operated Relay accepts the Terms: https://stendar.com/legal/terms
Privacy: https://stendar.com/legal/privacy
```

The notice informs you and asks nothing. The [Terms](https://stendar.com/legal/terms) and the [privacy notice](https://stendar.com/legal/privacy) describe the service.

The command prints `{"kind":"enabled","relay":{"kind":"user-operated","url":"wss://relay.example.com/relay"}}`, with `stendar-operated` for `--hosted`, and exits `0`. Stendar holds the shared secret or admission token in its protected secret custody and never prints it. Running `stendar relay enable` again replaces the address and the secret, and closes every relay connection before it opens new ones. The command exits `2` with `custody_unavailable` when custody cannot hold the secret or the daemon's relay key.

## Read the relay status

```bash
stendar relay status
```

The command prints `{"kind":"status","relay":{...},"phones":[...]}`. While the relay is off, `relay` is `{"state":"disabled"}`. While it is on, `relay` holds:

- `endpoint`: the relay kind and address.
- `connection`: `connected` while every relay connection of the daemon is registered, `connecting` while one is not yet, and `idle` while the daemon holds none, as when no phone is paired and no pairing is open. After a dropped connection, the daemon waits a random time of up to 1 second before it tries again, and doubles that bound after each failed try, up to 1 minute. The bound returns to 1 second once a connection has stayed up for 30 seconds.
- `admission`: `none` when you gave no secret, `held` when custody holds it, and `missing` when custody no longer holds it. While it is `missing`, the daemon does not register with the relay. Run `stendar relay enable` again with the secret.
- `lastRefusal`: the last refusal the relay sent, with its `code` and `at`, or `null`. The codes are `INVALID_MESSAGE`, `UNSUPPORTED_VERSION`, `MAILBOX_MISMATCH`, `MAILBOX_NOT_OPEN`, `ADMISSION_REFUSED`, `REGISTRATION_TIMEOUT`, `IDLE_TIMEOUT`, `RATE_LIMITED` and `REPLACED`. Turning the relay on or off clears it.

Each entry of `phones` holds the phone's `channelId`, `name`, `lastContactAt`, and `connected`, which is true while the phone is on the relay. Stendar records `lastContactAt` at most once a minute for each phone.

## Pair a phone

Run this in a terminal where you can see the phone:

```bash
stendar relay pair --name "My phone"
```

`--name` takes 1 to 64 characters with no control characters, and the name is `Phone` without it. The command needs an interactive terminal, because you compare six digits there. Without one it exits `2` with `CONFIRMATION_REQUIRED`.

1. The command prints `{"kind":"pairing-started","pairingId","expiresAt"}` and shows the pairing link on stderr, with a QR code when the terminal is wide enough. The link works once, for 10 minutes. Whoever opens it first can pair, so show it only to your phone.
2. When the phone opens the link, the phone and the terminal each show six digits. The terminal asks whether they match.
3. Answer `y` only when they match. The daemon checks the digits, stores the phone as a messaging channel in mode notify, and sends the phone its own relay mailbox over the encrypted channel. It waits up to 30 seconds for the phone to open that mailbox.
4. The command prints `{"kind":"paired","channelId"}` and exits `0`.

Any other answer cancels the pairing and prints `{"kind":"declined","cancelled":true}`, with `cancelled` false when the pairing had already ended. A pairing that nobody confirms within 10 minutes prints `pairing-expired` the same way. A pairing that ends another way prints `{"kind":"pairing-ended","pairingId","reason"}`, where `reason` is `expired`, `cancelled`, `replaced` or `failed`. Each of these exits `2`.

The start exits `2` with `relay_disabled` while the relay is off, `too_many_phones` when 8 phones are already paired, `link_unavailable` when the daemon could not make a pairing link that holds no text that looks like a secret, and `custody_unavailable` when custody cannot hold the phone's relay token. The confirm exits `2` with `sas_mismatch` when the digits differ from the daemon's, `not_awaiting_confirmation` when the pairing no longer waits on the digits, and `relay_unavailable` when the phone is not on the relay, does not open its own mailbox in time, or the daemon could not read its own storage to finish the pairing. When the daemon had already stored the phone, `relay_unavailable` revokes it. So does a daemon that stops in the middle of a pairing. Run `stendar relay pair` again.

## Rename and revoke a paired phone

```bash
stendar relay devices list
stendar relay devices rename <channelId> "Work phone"
stendar relay devices revoke <channelId>
```

`stendar relay devices list` prints `{"kind":"devices","devices":[...]}` with each paired phone, its state, its name, and whether it registered a passkey. Rename and revoke print `{"kind":"changed","channelId","version"}`, or exit `2` with `not_active` for a revoked phone and `unknown` for a channel that is not one of your phones.

Revoking takes effect at once. The daemon closes the phone's relay connection and deletes its relay token from custody. Stendar keeps the phone's record, marked revoked.

A phone registers one passkey. The daemon refuses a second one, so to change the passkey, revoke the phone and pair it again.

## What a paired phone reads

Stendar answers only these reads for a paired phone, and each one returns only your data:

- Up to 20 waiting proposals, newest first, each with its title and expiry.
- The decision material of one waiting proposal, the same material `stendar proposals decide` shows.
- Up to 20 of your recent decisions, newest first.

The phone page asks for the first two. It shows the waiting proposals and the terms of the one you open. It does not ask for your recent decisions, so Stendar sends the page none.

A paired phone decides nothing. Stendar refuses any decision setting above notify for a paired phone with `channel_cannot_decide`. While the relay is off, the daemon answers every phone read with `unavailable`. It answers a list with `unavailable` too, rather than a shorter list, when it cannot read one of the records the list names. It answers at most 60 requests in any minute on one phone's connection and closes the connection at the next one, and it answers at most 6 phone handshakes in any minute on one phone's mailbox.

## Turn the relay off

```bash
stendar relay disable
```

The command closes every relay connection, ends any open pairing, and deletes the shared secret or admission token from custody. It keeps your paired phones, so they reconnect when you turn the relay on again. It prints `{"kind":"disabled"}`, or `{"kind":"already_disabled"}` when the relay was off, and exits `0`.

## When an answer is lost

When the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT`, or the connection is lost after Stendar sent a change, `stendar relay enable`, `disable`, `pair`, `devices rename` and `devices revoke` print `outcome-unknown` and exit `6`. The change may still complete. Check it with `stendar relay status` before you run the command again.
