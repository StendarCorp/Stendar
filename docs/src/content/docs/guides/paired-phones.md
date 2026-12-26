---
title: Approve from your phone
description: Turn the relay on, check the phone page it serves, pair a phone, register its passkey, decide and stop from it, and revoke it when you lose it.
sidebar:
  order: 20
---

Use a paired phone to read proposals, decide them, or stop Stendar away from the computer running the daemon. The relay connects the phone to the daemon and serves the page you open in your phone's browser.

A newly paired phone can show proposals and send an emergency stop. To approve a proposal from the phone, register its passkey and turn on approvals for that phone. Use [`stendar proposals decide`](/guides/financial-controls/#decide-proposals) to decide at the terminal.

Before you start, [set up Stendar](/getting-started/#4-run-setup) and make sure the daemon is running. Use current Safari on an iPhone or iPad, or current Chrome on Android. The phone page needs a secure browser context, WebCrypto X25519, IndexedDB, and a built-in authenticator for its passkey.

Every `stendar relay` command needs your login passphrase. Enter it at the prompt, or, with `--automation`, pass it on an inherited file descriptor with `--secret-fd <fd>`, as [Automation](/guides/cli/#automation) describes.

Choose and enable a relay, check the page it serves, and pair the phone. Then register the passkey and choose what the phone may decide. Notifications are optional.

This guide writes each result in its JSON form. At a terminal, the result shows one field per line, as [How results print](/guides/cli/#how-results-print) describes.

## What the relay sees

The daemon opens outbound WebSocket connections to the relay and opens no listener. The relay forwards end-to-end encrypted frames between the daemon and each paired phone, and it cannot read them. It does see connection metadata, such as IP addresses and connection times.

The relay host also serves the phone page. The pairing link carries a one-time secret after `#`. The browser keeps that part of the link out of its HTTP requests, and the phone page reads it locally. The terminal shows a separate six-digit code that you enter on the phone. A relay host that serves a hostile page can read the link secret, the code you type, and what the daemon sends the phone. Pair only through a relay host you trust to serve the Stendar phone page.

## Choose the hosted relay or your own

Choose `stendar relay enable --hosted` to use the Stendar-operated relay at `wss://relay.stendar.com/relay`. Stendar Corp. runs the relay and serves the phone page from it. [Check the page from your computer](#check-the-page-the-relay-serves) before pairing.

A relay you run yourself takes that trust back to you. The `stendar-relay` program and its container image are in the source repository, and the image holds the phone page built from the same commit. Two builds of one commit write the same page bytes, so a relay built from your release's commit serves the page that release expects. The [relay README](https://github.com/StendarCorp/Stendar/blob/main/apps/relay/README.md) says how to build and run it behind a reverse proxy that serves `wss:`, and the [phone page README](https://github.com/StendarCorp/Stendar/blob/main/apps/phone-page/README.md) says how to build and check the page. Then turn the relay on with its address, as below.

Either way, the relay forwards only end-to-end encrypted frames and sees the connection metadata that [What the relay sees](#what-the-relay-sees) describes.

## Turn the relay on

For a relay that you choose and run, a user-operated relay, pass its `wss:` address:

```bash
stendar relay enable --url wss://relay.example.com/relay
```

If the relay needs a shared secret, add `--shared-secret` to enter it at a prompt, or `--shared-secret-fd <fd>` to read it from an inherited file descriptor. A `ws:` address works only on this computer, at `127.0.0.1`, `[::1]` or `localhost`, for a test relay. The address must be at most 1,024 characters and carry no user name, password, query or fragment. Stendar refuses an address that looks like a credential, key or recovery code, and an address whose page address would look like one, with `relay_url_invalid`.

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

An agent credential that holds `messaging:read` can run `stendar relay status`, `stendar relay check-page` and `stendar relay devices list` with `--credential <name>`, without the login passphrase, as [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) describes.

## Check the page the relay serves

```bash
stendar relay check-page
```

The command reads the six phone page files from the relay's page address: `index.html`, `page.js`, `service-worker.js`, `page.css`, `manifest.webmanifest` and `licenses.txt`. It hashes them the way the release records the page, as the SHA-256 of the `sha256sum` listing of the files sorted by name, and compares that with the phone page SHA-256 that `stendar --version` prints. It follows no redirect, gives each file 15 seconds, and stops reading a file at 4 MiB. It prints `{"kind":"page-check","check":{...}}` and one sentence on stderr. The check `kind` is one of:

| `kind`             | Meaning                                                                                                                                                   | Exit |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `match`            | The relay serves the page this release expects.                                                                                                           | `0`  |
| `changed`          | The page differs, with the `expected` and `served` hashes. Do not approve from the phone until the relay serves the expected page, or run your own relay. | `2`  |
| `no-expected-hash` | This build records no page hash, as a build from source does. Compare `served` with the phone page SHA-256 on the release page.                           | `0`  |
| `unreachable`      | A page file could not be read, with the `file` and the `reason`, so nothing was compared.                                                                 | `4`  |

While the relay is off, the command reads nothing, prints `{"kind":"command-failed","code":"RELAY_DISABLED"}`, and exits `2`. `stendar doctor` runs the same check while the relay is on and reports it in its phone page part.

A match says the relay served the expected files to this computer when you ran the check. It cannot prove that the relay serves the same files to your phone, because the relay host chooses what it answers to each request. Run your own relay when that is not enough.

## Pair a phone

On an iPhone or iPad, open the new pairing link in Safari and add the page to the Home Screen before entering the pairing code. Open the Home Screen app to finish pairing. Safari and the Home Screen app keep separate storage. If the Home Screen app opens an expired or already used link, start a new pairing and paste the new link into **Pairing link**.

Run this in a terminal you can see while you hold the phone:

```bash
stendar relay pair --name "My phone"
```

`--name` takes 1 to 64 characters with no control characters, and the name is `Phone` without it. The command needs an interactive terminal, because it shows you the code to type on the phone. Without one it exits `2` with `CONFIRMATION_REQUIRED`.

1. Open the pairing link on your phone. The terminal shows the link, a QR code if there is enough room, and the pairing expiry. The link works once, for 10 minutes. Keep it private. The first person to open it can start pairing, and finishing requires the code in the next step.
2. When the phone opens the link, the terminal shows a random six-digit code, and the phone asks for it.
3. Type that code on the phone. The phone never sends the code. It proves to the daemon that it knows the code, and the daemon proves the same back, over the encrypted pairing channel. When the proof matches, the daemon stores the phone as a messaging channel in mode notify and sends the phone its own relay mailbox over the same channel. It waits up to 30 seconds for the phone to open that mailbox.
4. Wait for the terminal to print a `kind` line that says `paired`, and the phone's `channelId`. Keep the `channelId` for [setting the phone's decision mode](#set-what-a-phone-may-decide). You can find it later with `stendar relay devices list`.

At the start, the command prints `{"kind":"pairing-started","pairingId","expiresAt"}` on stdout and sends the link and QR code to stderr. It exits `0` once the phone pairs.

A wrong code is refused, and the phone and the terminal both say how many tries are left. The third wrong code ends the pairing. The phone counts its own tries too, and takes at most three codes for one pairing whatever the other end says. If the terminal says that a phone did not prove the code and you did not type one, someone else opened the link: press Ctrl+C. Press it too when your phone says Stendar did not accept a code that matches the terminal, because the phone may be talking to someone other than your daemon. A code counts only while the terminal that started the pairing still shows it, so Stendar stops taking codes for that pairing within 5 seconds of the command stopping. This also happens when you close the terminal.

A pairing that no phone connects to within 10 minutes expires, and the command prints `{"kind":"pairing-expired","cancelled":false}`. `cancelled` is true only when the command's own cancel ended the pairing before the daemon expired it. When Stendar is still finishing the pairing at the expiry, the command says so on stderr and keeps reading for up to 1 minute past the expiry. If the pairing has still not ended then, the command tells you to run `stendar relay devices list` and revoke a phone with that name that you did not pair, then cancels the pairing and prints `pairing-expired`.

A pairing that ends another way prints `{"kind":"pairing-ended","pairingId","reason"}`, where `reason` is one of these:

- `expired`
- `cancelled` when you cancelled it or a code arrived after the command stopped
- `replaced`
- `wrong_code` after three wrong codes
- `too_many_phones` when 8 phones are already paired
- `custody_unavailable` when custody cannot hold the phone's relay token
- `failed`

A pairing fails when the phone sends anything out of order, such as a second proof before the daemon answered the first, leaves the relay, does not open its own mailbox in time, or the daemon could not read its own storage to finish the pairing. When the daemon had already stored the phone, a failed pairing revokes it. So does a daemon that stops in the middle of a pairing. If the revoke fails while the command is still running, the reason is `phone_kept`, and the command tells you to run `stendar relay devices list` and revoke the phone by its name. A daemon that stops cannot report a failed revoke, so after one, check `stendar relay devices list` too.

Each `pairing-expired` and `pairing-ended` result exits `2`. Run `stendar relay pair` again.

### A link that did not come from your terminal

Someone who gets hold of your pairing link, from the clipboard, a chat it was pasted into or a swapped QR code, can make a forged link. It opens the real phone page, but the page then connects to them instead of to your daemon, while they connect to your daemon with the real link. A forged link cannot relay your code. The proof of the code is tied to the encrypted channel it runs in, so it fails on any channel but the one between your phone and your daemon. The other end learns at most whether one guess of its own was right, for each code you type. The phone takes three codes and your daemon allows three tries per code, so the other end gets at most six guesses at a one-in-a-million code.

When the other end cannot prove the code, the phone stores nothing and says that the link may not have come from your terminal. Start a new pairing at the terminal. When the phone says Stendar did not accept a code that matches the terminal, the link may not have come from your terminal either.

This does not help against someone who can see your terminal while it shows the link and the code, such as on a shared screen. That person can open the link first and pair their own phone. Pair with your screen private, and check `stendar relay devices list` for phones you do not recognise.

The start exits `2` with `relay_disabled` while the relay is off, `too_many_phones` when 8 phones are already paired, and `custody_unavailable` when custody cannot hold the relay's static key.

## Register a passkey on the phone

The page's Register a passkey button registers one passkey with your daemon:

1. The page asks the daemon for a registration challenge. The daemon mints 32 random bytes for that phone and keeps them for 2 minutes. They work once.
2. The phone makes a platform passkey and checks that it is you with Face ID, Touch ID, a fingerprint or its screen lock.
3. The page sends the credential ID, the client data and the attestation object. The daemon verifies them the way [Verifying an Authentication Assertion](https://www.w3.org/TR/webauthn-3/) and its registration counterpart describe. It checks the type, the challenge and the cross-origin field in the client data, the origin in the client data against the page origin of the relay this daemon connects to, the relying-party hash and the user-present and user-verified flags in the authenticator data, that the credential ID the page sent is the one the authenticator attested, and that the credential public key is an ES256 key on P-256 that this runtime can import. It requires the attestation format `none`, because it checks no attestation statement: it reads the public key the authenticator attested and nothing about the authenticator itself. It stores the credential ID, that public key and the signature counter, and writes an audit record.

The origin comes from the signed client data, not from anything the page says about itself, so a page served from another origin cannot register a passkey for your phone. The page served from the relay's own origin can: the daemon reads the key the registration carries and cannot tell a key the phone's hardware holds from one the page made up, and the user-verified flag is the page's claim, not something the daemon can check. So a relay host that serves a hostile page can register its own passkey on a phone that has none, and then approve up to the cap with nobody there. Register the passkey yourself as soon as you pair.

The daemon answers `passkey-registered`, or refuses with `assertion-rejected` and the check that failed, one of `malformed`, `type_mismatch`, `origin_mismatch`, `challenge_mismatch`, `rp_id_mismatch`, `user_not_present`, `user_not_verified`, `algorithm_unsupported`, `credential_mismatch`, `signature_invalid` or `counter_not_increasing`. It refuses an unknown, expired or already used challenge with `challenge-rejected`, a second passkey with `passkey-already-registered`, a revoked phone with `not-found`, and everything with `unavailable` while the relay is off.

A phone registers one passkey. The daemon refuses a second one, so to change the passkey, revoke the phone and pair it again. `stendar relay devices list` says whether a phone registered one and when, so a registration you did not make is visible there. A phone with no passkey still rejects and stops; only an approval needs the passkey.

## Get notifications on the phone

Notifications are off until you turn them on. The page's Notify me button asks the phone to allow notifications, then subscribes the page with your browser's push service and sends the daemon that subscription over the encrypted channel. The daemon stores it with the phone's record and writes an audit record that names the push service, not the subscription address.

When a proposal starts waiting on the phone, the daemon sends one push straight to the subscription's push service. It sends none for a proposal that an emergency stop holds, and looks again right before it sends one. A push that already left the daemon before the stop can still arrive. The page then usually lists nothing to decide, because a stop ends the work it holds, and a proposal you open anyway names the stop. Each push carries only the text `Stendar: a proposal is waiting`, encrypted for the page as [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291) describes, and the page shows `A proposal is waiting for your decision.` whatever the push carries. Open the page to see which proposal waits. A push never goes through the relay or through Stendar Corp. The daemon signs each push with a key it creates for this install and holds in its protected secret custody, as [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292) describes.

The push service sees when the daemon sends a push, the address of the computer that sends it, and the encrypted push, which it cannot read. Each push also names the origin of your relay's phone page, such as `https://relay.example.com`, as its contact, as RFC 8292 asks, so the push service learns which relay you use. The daemon sends only to the push services of Apple, Google and Mozilla, at `web.push.apple.com`, `fcm.googleapis.com` and `updates.push.services.mozilla.com`, and the page sends the daemon no subscription from another one. Safari on iOS and iPadOS 16.4 and later, and current Chrome on Android, use those services. On iPhone and iPad, notifications work only on a page opened from the Home Screen.

The page's Stop notifications button tells the daemon to delete the subscription, then drops it on the phone. When the browser replaces its subscription while the daemon still holds the old one, the page sends the daemon the new one the next time it opens. When the push service refused the old one first, the page shows notifications as off, and Notify me turns them on again. Revoking the phone deletes it too, and so does a push service that answers `404` or `410`, which means the subscription is gone. After any of these, the daemon sends that phone no push. While the relay is off, the daemon sends no push either, and it keeps the subscription for when you turn the relay on again. A push that fails for another reason, including a push service that refuses the daemon's signature, is tried again after 30 seconds, with the wait doubling after each failure up to 15 minutes. After the daemon starts again, it sends one push for any proposal that still waits, so a push it had not sent yet is not lost, though one you already got may come again. A push the push service could not deliver within an hour is dropped.

## Set what a phone may decide

```bash
stendar relay devices decisions <channelId> --mode <notify|reject|approve-and-reject> [--cap <usd|no-limit>] [--accept-weakness] [--confirm-no-per-action-limit]
```

| Mode                 | What the phone offers on a proposal you open                 |
| -------------------- | ------------------------------------------------------------ |
| `notify`             | Nothing. The phone shows the terms and decides nothing.      |
| `reject`             | Reject.                                                      |
| `approve-and-reject` | Approve and Reject. Approve only for a plan inside your cap. |

Use the channel ID from pairing or `stendar relay devices list`. To choose `approve-and-reject`, first register the phone's passkey. Set `--cap` to the most you will let the phone approve per action, measured in USD worst-case notional, or to `no-limit`. The other modes refuse `--cap`.

When you turn a decision on or raise the cap, the command asks you to confirm the phone's weakness statement. It uses your login passphrase and a fresh challenge bound to the exact settings. Without a terminal, pass `--accept-weakness`. With `--cap no-limit`, type `no per-action limit` after the statement, or pass `--confirm-no-per-action-limit`. Lowering the mode or the cap prints no statement.

The command prints `{"kind":"changed","channelId","version"}`, or exits `2` with `declined` when you turn the statement down, `WEAKNESS_CONFIRMATION_REQUIRED` when no terminal can show the statement and you passed no `--accept-weakness`, and `NO_ACTIVE_PHONE` when that channel ID is not an active phone of this Stendar. `stendar relay devices list` shows each phone's settings.

This is the statement, with the last sentence only for `approve-and-reject`:

> Phone decisions are weaker than the CLI. You decide in a browser on the phone, on a page the relay host serves. The relay forwards only encrypted frames and cannot read them, but a relay host that serves a hostile page can read what Stendar sends the phone and show you terms that are not the ones Stendar sent. An approval needs a signature from the one passkey this phone registered, and the page says a person unlocked it. Stendar cannot check that claim, and it cannot tell a passkey the phone holds from one a page made up: the first passkey to register is the one it trusts, so a relay host that serves a hostile page can register its own and approve up to the cap with nobody there. Register the passkey yourself as soon as you pair, and check when it was registered with stendar relay devices list. A rejection and a stop need no passkey, so anyone holding the unlocked phone, and a hostile page, can reject a proposal or stop everything. Approvals from this phone are limited to {cap} USD worst-case notional per action.

[What the relay sees](#what-the-relay-sees) describes the relay host's position in full. Your agent cannot see or change these settings.

## Decide from the phone

A proposal you open on the phone carries the buttons its decision settings allow: notify carries none and says to decide at the terminal, reject carries Reject, and approve-and-reject carries Approve and Reject, with Approve only up to its per-action cap on worst-case notional. The daemon sends the phone that list with the terms, and checks the settings again when the phone asks to decide, so a page that draws a button anyway is refused. While an emergency stop holds a proposal that still waits, or Stendar cannot read whether one does, the page shows the reason above the terms and carries no Approve. Reject stays if the settings allow it, and otherwise the page names the command that rejects the proposal at the terminal. Once a stop ended the proposal, the page shows no terms and says that the action never starts and must be proposed again. After Stendar refuses a decision, the page reads the proposal again. The first valid decision in any place to decide wins, so a proposal you decide at the terminal is settled on the phone too.

An approval needs the phone's passkey. A rejection does not, because it only reduces what Stendar may do: a phone with no passkey can reject and stop, never approve.

Each decision is bound to the proposal it names:

1. The page asks the daemon for a decision challenge for that action and that outcome. The daemon binds the challenge to the action, its version and plan digest, the digest of the terms the phone was shown, the assignment version, the decision epoch, your human authority epoch and the outcome. The challenge lasts 2 minutes and the daemon accepts it once.
2. For an approval, the phone signs the challenge with the passkey, checking that it is you. For a rejection, the page sends the challenge back with no signature.
3. The daemon verifies any assertion against the stored public key, with the registration's checks and a signature counter that must pass the stored one, unless both are zero, which is how an authenticator says it counts nothing. It checks that counter again in the transaction that records the decision, so two assertions in flight cannot both decide. It derives the binding again, and records the decision in the same transaction that consumes the challenge.

So one challenge decides one outcome of one proposal once, and a challenge or an assertion for another action, outcome, digest, assignment or epoch decides nothing. That holds for a rejection too: a rejection answers one proposal as its terms stood when the phone asked.

The daemon refuses with `stale` when the proposal, its terms, its assignment or your authority moved on since the challenge, `challenge-rejected` for a challenge that expired or was already used, `emergency-stop` when an emergency stop is why the action never starts, `not-allowed` when the settings, the cap or your policy rule out the outcome, `passkey-missing` for an approval from a phone with no passkey or with no signature, `not-found` for a revoked phone or a proposal that no longer waits on you, `unavailable` when it cannot read what the decision needs, `clock-uncertain` for an approval while Stendar's clock is uncertain, where a rejection still decides, and `assertion-rejected` with the check that failed.

A decision from the phone records the method `paired-device` in the audit log, with the phone's name, and with the credential ID of the passkey that confirmed it where one did.

## Stop everything from the phone

The page's Emergency stop asks once, then stops everything. It needs nothing but the phone's own key: no passkey, no decision setting above notify, and no emergency authority. No action that waits then ever starts, even after a resume, and Stendar starts nothing new until you resume it. The page says how many waiting actions it cancelled, or that some may still be listed as waiting.

The stop covers everything, as `stendar emergency stop --scope global` does. Resume it at the terminal with `stendar emergency resume --scope global`, which needs the resume authority you obtain once with `stendar emergency authority --capability resume --scope global`. [Emergency stop and resume](/guides/financial-controls/#emergency-stop-and-resume) describes both. When Stendar's answer to a stop does not arrive, the page says that it does not know whether the stop holds. Each press sends a new stop, so Try again stops everything also when the first stop got through or someone lifted it since. Several stops leave one stopped scope, which one resume lifts. Stendar carries on cancelling when the phone disconnects. The audit log names each action it cancelled. A revoked phone cannot stop, and no phone can while the relay is off.

## Rename and revoke a paired phone

```bash
stendar relay devices list
stendar relay devices rename <channelId> "Work phone"
stendar relay devices revoke <channelId>
```

`stendar relay devices list` prints `{"kind":"devices","devices":[...]}` with each paired phone, its state, its name, its decision settings, and whether it registered a passkey. Rename and revoke print `{"kind":"changed","channelId","version"}`, or exit `2` with `not_active` for a revoked phone and `unknown` for a channel that is not one of your phones.

Revoking takes effect at once. The daemon closes the phone's relay connection and deletes its relay token from custody. Stendar keeps the phone's record, marked revoked. A revoked phone reads nothing, registers no passkey, decides nothing and cannot stop.

## If you lose the phone

Revoke it from your computer:

```bash
stendar relay devices revoke <channelId>
```

`stendar relay devices list` gives the channel ID. Until you revoke it, whoever holds the phone needs its screen lock to open it. An approval also needs the passkey, which asks for Face ID, Touch ID, a fingerprint or the screen lock, and only up to the phone's cap. A rejection and an emergency stop need only the open page, so someone holding the unlocked phone can reject proposals or stop everything. The phone cannot unlock the daemon or change what it may decide.

## If the phone's browser storage is cleared

The phone's private key and device token live in the page's IndexedDB storage in the phone's browser. When that storage is cleared, or when you remove the Home Screen app on iOS or iPadOS, the phone can no longer reach the daemon. Stendar keeps the phone's record. Revoke it, then pair the phone again with `stendar relay pair` and register a new passkey. `stendar doctor` reports a phone that never reached the daemon as `phone_never_contacted`, and a phone that stopped reaching it as offline with the seconds since its last contact.

## What a paired phone reads

Stendar answers only these reads for a paired phone, and each one returns only your data:

- Up to 20 waiting proposals, newest first, each with its title and expiry.
- The decision material of one waiting proposal, the same material `stendar proposals decide` shows.
- Up to 20 of your recent decisions, newest first.
- Whether notifications are on for that phone, with the public key the page subscribes with.

The phone page asks for the first two and the last. It shows the waiting proposals and the terms of the one you open. It does not ask for your recent decisions, so Stendar sends the page none.

[Decide from the phone](#decide-from-the-phone) describes what a phone may decide, and [Stop everything from the phone](#stop-everything-from-the-phone) the one thing it can do with its key alone. While the relay is off, the daemon answers every phone read with `unavailable`. It answers a list with `unavailable` too, rather than a shorter list, when it cannot read one of the records the list names. It answers at most 60 requests in any minute on one phone's connection and closes the connection at the next one, and it answers at most 6 phone handshakes in any minute on one phone's mailbox.

## Turn the relay off

```bash
stendar relay disable
```

The command closes every relay connection, ends any open pairing, and deletes the shared secret or admission token from custody. It keeps your paired phones, so they reconnect when you turn the relay on again. It prints `{"kind":"disabled"}`, or `{"kind":"already_disabled"}` when the relay was off, and exits `0`.

## When an answer is lost

When the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT`, or the connection is lost after Stendar sent a change, `stendar relay enable`, `disable`, `pair`, `devices rename` and `devices revoke` print `outcome-unknown` and exit `6`. The change may still complete. Check it with `stendar relay status`. Do not run the command again while the change may still complete.
