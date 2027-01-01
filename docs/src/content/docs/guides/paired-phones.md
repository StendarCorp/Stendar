---
title: Approve from your phone
description: Turn the relay on, check the phone page it serves, pair a phone, register its passkey, decide and stop from it, and revoke it when you lose it.
sidebar:
  order: 20
---

Use a paired phone to read proposals, decide them, or stop Stendar away from the computer running the daemon. The relay connects the phone to the daemon and serves the page you open in your phone's browser.

A newly paired phone can show proposals and send an emergency stop. To approve a proposal from the phone, register its passkey and turn on approvals for that phone. Use [`stendar proposals decide`](/guides/financial-controls/#decide-proposals) to decide at the terminal.

Before you start, [set up Stendar](/getting-started/#4-run-setup) and make sure the daemon is running. Use current Safari on an iPhone or iPad, or current Chrome on Android. The phone page needs a secure browser context, WebCrypto X25519, IndexedDB, and a built-in authenticator for its passkey.

For commands that need your login passphrase, enter it at the prompt. See [Automation](/guides/cli/#automation) for scripts and [agent access](/guides/agent-computer/#let-the-agent-read-status) for read-only checks.

After you enable a relay, [check its page](#check-the-page-the-relay-serves) before pairing. Repeat this check after updating Stendar or changing relays.

This guide writes each result in its JSON form. At a terminal, the result shows one field per line, as [How results print](/guides/cli/#how-results-print) describes.

## What the relay sees

The daemon opens outbound WebSocket connections to the relay and opens no listener. The relay forwards end-to-end encrypted frames between the daemon and each paired phone, and it cannot read them. It does see connection metadata, such as IP addresses and connection times, and a random mailbox ID for each phone. The address that the daemon and the phone connect to carries the first four bits of that ID, such as `?r=7`, so a proxy in front of the relay can see those too.

The relay host also serves the phone page. The pairing link carries a one-time secret after `#`. The browser keeps that part of the link out of its HTTP requests, and the phone page reads it locally. The terminal shows a separate six-digit code that you enter on the phone. A relay host that serves a hostile page can read the link secret, the code you type, and what the daemon sends the phone. Pair only through a relay host you trust to serve the Stendar phone page.

## Choose the hosted relay or your own

Choose `stendar relay enable --hosted` to use the Stendar-operated relay at `wss://relay.stendar.com/relay`. Stendar Corp. runs the relay and serves the phone page from it. [Check the page from your computer](#check-the-page-the-relay-serves) before pairing.

If you run your own relay, build it from the same source as your installation. Follow the [relay setup instructions](https://github.com/StendarCorp/Stendar/blob/main/apps/relay/README.md) and [phone page build instructions](https://github.com/StendarCorp/Stendar/blob/main/apps/phone-page/README.md). Check the page before pairing, just as you would with the hosted relay. When you update, update Stendar first and your relay after it. A newer relay refuses an older Stendar, as [Read the relay status](#read-the-relay-status) describes.

Either way, the relay forwards only end-to-end encrypted frames and sees the connection metadata that [What the relay sees](#what-the-relay-sees) describes.

## Turn the relay on

For a relay that you choose and run, a user-operated relay, pass its `wss:` address:

```bash
stendar relay enable --url wss://relay.example.com/relay
```

If the relay needs a shared secret, add `--shared-secret` to enter it at a prompt, or `--shared-secret-fd <fd>` to read it from an inherited file descriptor. A `ws:` address works only on this computer, at `127.0.0.1`, `[::1]` or `localhost`, for a test relay. The address must be at most 1,024 characters and carry no user name, password, query or fragment. Stendar refuses an address that looks like a credential, key or recovery code, and an address whose page address would look like one, with `relay_url_invalid`.

Using the Stendar-operated relay accepts the [Terms of Service](https://stendar.com/legal/terms-of-service/). Read them and the [Privacy Policy](https://stendar.com/legal/privacy-policy/#6-the-optional-relay) before you enable it. The command proceeds without a separate confirmation.

```bash
stendar relay enable --hosted
```

If you have an admission token, add `--admission-token` or `--admission-token-fd <fd>`. The terminal displays the operator's notice and links to the terms and privacy information.

The command prints `{"kind":"enabled","relay":{"kind":"user-operated","url":"wss://relay.example.com/relay"}}`, with `stendar-operated` for `--hosted`, and exits `0`. Stendar holds the shared secret or admission token in its protected secret custody and never prints it. Running `stendar relay enable` again replaces the address and the secret, and closes every relay connection before it opens new ones. The command exits `2` with `custody_unavailable` when custody cannot hold the secret or the daemon's relay key.

## Read the relay status

```bash
stendar relay status
```

The command prints `{"kind":"status","relay":{...},"phones":[...]}`. While the relay is off, `relay` is `{"state":"disabled"}`. While it is on, `relay` holds:

- `endpoint`: the relay kind and address.
- `connection`: `connected` while every relay connection of the daemon is registered, `connecting` while one is not yet, and `idle` while the daemon holds none, as when no phone is paired and no pairing is open. After a dropped connection, the daemon waits a random time of up to 1 second before it tries again, and doubles that bound after each failed try, up to 1 minute. The bound returns to 1 second once a connection has stayed up for 30 seconds.
- `admission`: `none` when you gave no secret, `held` when custody holds it, and `missing` when custody no longer holds it. While it is `missing`, the daemon does not register with the relay. Run `stendar relay enable` again with the secret.
- `lastRefusal`: the last refusal the relay sent, with its `code` and `at`, or `null`. The codes are `INVALID_MESSAGE`, `UNSUPPORTED_VERSION`, `MAILBOX_MISMATCH`, `MAILBOX_NOT_OPEN`, `ADMISSION_REFUSED`, `REGISTRATION_TIMEOUT`, `IDLE_TIMEOUT`, `RATE_LIMITED` and `REPLACED`. Turning the relay on or off clears it. `MAILBOX_MISMATCH` usually means that Stendar is older than the relay and sends no routing key, the `?r=` part of the address. Stendar keeps trying, but the relay refuses it until you [update Stendar](/guides/faq/#how-do-i-update-to-a-new-build). If Stendar is up to date and you run the relay, check that your reverse proxy forwards the query of each request.

A phone page that was open while the relay was updated can stay on **Connecting**, because it still runs the older page. `lastRefusal` does not show this. Reload the page, or close the Home Screen app and open it again.

Each entry of `phones` holds the phone's `channelId`, `name`, `lastContactAt`, and `connected`, which is true while the phone is on the relay. Stendar records `lastContactAt` at most once a minute for each phone.

An agent credential that holds `messaging:read` can run `stendar relay status`, `stendar relay check-page` and `stendar relay devices list` with `--credential <name>`, without the login passphrase, as [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) describes.

## Check the page the relay serves

```bash
stendar relay check-page
```

The phone page displays proposals and sends your decisions. Your installed build records the page it expects. This command downloads the files from the relay and compares their combined SHA-256 with the value in `stendar --version`. When the outer `kind` is `page-check`, read `check.kind` for the result. Both `match` and `no-expected-hash` exit successfully.

| `check.kind`       | Meaning                                                                                                                           | Exit |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `match`            | The relay served the files your installation expects.                                                                             | `0`  |
| `changed`          | The `expected` and `served` hashes differ. Use the terminal.                                                                      | `2`  |
| `no-expected-hash` | This installation has no reference hash. Compare `served` with the SHA-256 for the phone page from the exact build you installed. | `0`  |
| `unreachable`      | A page file could not be read, with the `file` and the `reason`, so nothing was compared.                                         | `4`  |

While the relay is off, the command reads nothing, prints `{"kind":"command-failed","code":"RELAY_DISABLED"}`, and exits `2`. `stendar doctor` runs the same check while the relay is on and reports it in its phone page part.

:::caution
If the page differs or you cannot verify it, stop before pairing. For an existing pair, use [`stendar proposals decide`](/guides/financial-controls/#decide-proposals) at the terminal instead of approving on the phone. Wait for a match or [run your own relay](#choose-the-hosted-relay-or-your-own).
:::

A match covers the files your computer received at the time of the check. The relay host can choose which files it sends to your phone.

## Pair a phone

First [verify the phone page](#check-the-page-the-relay-serves). Pair only when you trust the host to serve that page.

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

As soon as you pair, select **Register a passkey** on the phone. Complete the device's identity check, then run `stendar relay devices list` on your computer. Confirm the registration time. If you see a registration you did not make, [revoke the phone](#if-you-lose-the-phone).

Stendar trusts the first passkey registered for that phone. It checks the page's origin and the registration response, but cannot establish that the phone's hardware holds the key. A malicious page served by the relay host could register its own key first and approve proposals up to the limit you set.

If the challenge expires, start registration again. If a passkey is already registered, you must revoke the phone and pair it again to change the key. Approval requires a passkey. Rejection and emergency stop do not.

## Get notifications on the phone

Notifications are off until you turn them on. The page's Notify me button asks the phone to allow notifications, then subscribes the page with your browser's push service and sends the daemon that subscription over the encrypted channel. The daemon stores it with the phone's record and writes an audit record that names the push service, not the subscription address.

When a proposal starts waiting on the phone, the daemon sends one push straight to the subscription's push service. Each push carries only the text `Stendar: a proposal is waiting`, encrypted for the page as [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291) describes, and the page shows `A proposal is waiting for your decision.` whatever the push carries. Open the page to see which proposal waits. A push never goes through the relay or through Stendar Corp. The daemon signs each push with a key it creates for this install and holds in its protected secret custody, as [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292) describes.

The push service sees when the daemon sends a push, the address of the computer that sends it, and the encrypted push, which it cannot read. Each push also names the origin of your relay's phone page, such as `https://relay.example.com`, as its contact, as RFC 8292 asks, so the push service learns which relay you use. The daemon sends only to the push services of Apple, Google and Mozilla, at `web.push.apple.com`, `fcm.googleapis.com` and `updates.push.services.mozilla.com`, and the page sends the daemon no subscription from another one. Safari on iOS and iPadOS 16.4 and later, and current Chrome on Android, use those services. On iPhone and iPad, notifications work only on a page opened from the Home Screen.

The page's Stop notifications button tells the daemon to delete the subscription, then drops it on the phone. When the browser replaces its subscription while the daemon still holds the old one, the page sends the daemon the new one the next time it opens. When the push service refused the old one first, the page shows notifications as off, and Notify me turns them on again. Revoking the phone deletes it too, and so does a push service that answers `404` or `410`, which means the subscription is gone. After any of these, the daemon sends that phone no push. While the relay is off, the daemon sends no push either, and it keeps the subscription for when you turn the relay on again. A push that fails for another reason, including a push service that refuses the daemon's signature, is tried again after 30 seconds, with the wait doubling after each failure up to 15 minutes. After the daemon starts again, it sends one push for any proposal that still waits, so a push it had not sent yet is not lost, though one you already got may come again. A push the push service could not deliver within an hour is dropped.

## Set what a phone may decide

```text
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

Read the warning in your terminal before you confirm. A changed page can show different terms or misuse a [passkey registration](#register-a-passkey-on-the-phone). Someone with your unlocked phone can stop trading and, if you allow rejections, reject proposals without a passkey.

[What the relay sees](#what-the-relay-sees) describes the relay host's position in full. Your agent cannot see or change these settings.

## Decide from the phone

A proposal you open on the phone carries the buttons its decision settings allow: notify carries none and says to decide at the terminal, reject carries Reject, and approve-and-reject carries Approve and Reject, with Approve only up to its per-action cap on worst-case notional. The daemon sends the phone that list with the terms, and checks the settings again when the phone asks to decide, so a page that draws a button anyway is refused. The first valid decision in any place to decide wins, so a proposal you decide at the terminal is settled on the phone too.

An approval needs the phone's passkey. A rejection does not, because it only reduces what Stendar may do: a phone with no passkey can reject and stop, never approve.

Each decision is bound to the proposal it names:

1. The page asks the daemon for a decision challenge for that action and that outcome. The daemon binds the challenge to the action, its version and plan digest, the digest of the terms the phone was shown, the assignment version, the decision epoch, your human authority epoch and the outcome. The challenge lasts 2 minutes and the daemon accepts it once.
2. For an approval, the phone signs the challenge with the passkey, checking that it is you. For a rejection, the page sends the challenge back with no signature.
3. The daemon verifies any assertion against the stored public key, with the registration's checks and a signature counter that must pass the stored one, unless both are zero, which is how an authenticator says it counts nothing. It checks that counter again in the transaction that records the decision, so two assertions in flight cannot both decide. It derives the binding again, and records the decision in the same transaction that consumes the challenge.

So one challenge decides one outcome of one proposal once, and a challenge or an assertion for another action, outcome, digest, assignment or epoch decides nothing. That holds for a rejection too: a rejection answers one proposal as its terms stood when the phone asked.

The daemon refuses with `stale` when the proposal, its terms, its assignment or your authority moved on since the challenge, `challenge-rejected` for a challenge that expired or was already used, `not-allowed` when the settings or the cap rule out the outcome, `emergency-stop` when an emergency stop holds the proposal, `passkey-missing` for an approval from a phone with no passkey or with no signature, `not-found` for a revoked phone or a proposal that no longer waits on you, `clock-uncertain` for an approval while Stendar's clock is uncertain, where a rejection still decides, and `assertion-rejected` with the check that failed.

A decision from the phone records the method `paired-device` in the audit log, with the phone's name, and with the credential ID of the passkey that confirmed it where one did.

## Stop everything from the phone

Choose **Emergency stop** and confirm to stop trading globally. Even in notify mode, the paired phone can stop trading with its own key. It needs no passkey or separate stop grant. The page reports how many actions Stendar cancelled. If Stendar can't confirm yet that it cancelled every waiting action, the page says so. None of them can start. An order with a recorded attempt can still settle.

If Stendar could not record the stop, the page says that this stop stopped nothing. If the page does not know whether Stendar recorded it, the page says that the stop may be in force. Send the stop again, or check at the terminal with `stendar emergency list`. Approved work can start before that.

**Try again** asks you to confirm, and **Stop everything** then sends a new stop. If Stendar records it, trading is stopped, also when someone resumed in the meantime. If it fails too, the page says so again. Check the audit log for cancellations. A revoked phone cannot stop trading, and no phone can while the relay is off.

To [resume from the terminal](/guides/financial-controls/#resume-trading), log in as the installation owner. You also need global resume authority.

## Rename and revoke a paired phone

```bash
stendar relay devices list
```

`stendar relay devices list` prints `{"kind":"devices","devices":[...]}` with each paired phone, its state, its name, its decision settings, and whether it registered a passkey. Rename and revoke print `{"kind":"changed","channelId","version"}`, or exit `2` with `not_active` for a revoked phone and `unknown` for a channel that is not one of your phones.

To rename a phone, use `stendar relay devices rename <channelId> "Work phone"` with the ID from the list. To [revoke the phone](#if-you-lose-the-phone), check the ID first.

Revoking takes effect at once. The daemon closes the phone's relay connection and deletes its relay token from custody. Stendar keeps the phone's record, marked revoked. A revoked phone reads nothing, registers no passkey, decides nothing and cannot stop.

## If you lose the phone

Run `stendar relay devices list` on your computer. Enter the lost phone's channel ID after `channel=` to revoke it.

```bash
channel=
stendar relay devices revoke "${channel:?}"
```

Until you revoke it, whoever holds the phone needs its screen lock to open it. An approval also needs the passkey, which asks for Face ID, Touch ID, a fingerprint or the screen lock, and only up to the phone's cap. A rejection and an emergency stop need only the open page, so someone holding the unlocked phone can reject proposals or stop everything. The phone cannot unlock the daemon or change what it may decide.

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
