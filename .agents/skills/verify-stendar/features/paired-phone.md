# Paired phone through a relay

The enrolled human turns the relay on at the address of a relay they run, pairs one phone with it, and keeps control of that phone afterwards. `stendar relay pair` shows a one-time link as a QR code and as text, waits for the phone to join, then shows six digits and asks whether the phone shows the same six. Only after the person answers yes does the phone become a paired-phone messaging channel in mode notify, served on its own encrypted mailbox. The person can rename the phone, revoke it so that it can no longer connect, decline a pairing instead of confirming it, and turn the relay off again.

## Sub-features

- `stendar relay status` before enable, showing the relay off and no phones
- `stendar relay enable --url <ws or wss address>` against a relay the person runs, reported as `user-operated` at that address with admission `none` and no refusal
- `stendar relay pair --name <name>` refusing with `CONFIRMATION_REQUIRED` when it has no terminal
- `stendar relay pair --name <name>` at a terminal, showing the one-time link, the QR code, and the sentence saying the link works once
- The phone's side of the pairing: joining the one-time pairing mailbox at the relay as `device`, then the Noise XX pairing handshake as initiator with the one-time pairing secret from the link
- The six digits the terminal shows being the short authentication string both sides derived
- Confirmation at the terminal, after which the runtime sends the phone its permanent mailbox token over the encrypted pairing channel and answers `paired` only once the phone has opened that permanent mailbox with the pinned handshake
- The paired phone served on its own mailbox: a `list-recent-decisions` request answered with `recent-decisions`
- `stendar relay status` listing that phone by channel ID and name, connected, with a last contact time, and `stendar relay devices list` showing it as one active `paired-phone` channel
- `stendar relay devices rename <channel id> <name>`, after which status shows the new name
- `stendar relay devices revoke <channel id>`, after which the phone's open socket is told its peer went offline, a fresh connection with the same mailbox tokens is refused, and no phone is left in status or in the device list
- Declining the six digits, which cancels the pairing, stores no phone, and makes that pairing code stop working
- `stendar relay disable`, after which status shows the relay off, and a second disable reporting the relay already off

## How to get to it (user POV)

After setup, run a relay of your own (`stendar-relay`, from `apps/relay`), then:

```bash
stendar relay status
stendar relay enable --url wss://relay.example.com/relay
stendar relay pair --name "My phone"
stendar relay devices list
stendar relay devices rename <channel id> "My phone"
stendar relay devices revoke <channel id>
stendar relay disable
```

`stendar relay pair` needs a terminal, because only a person can compare the six digits that the phone and the terminal both show. Open the link on the phone, or scan the QR code the terminal draws. `stendar relay enable --hosted` uses the Stendar-operated relay instead of one you run.

## Driving it with the verification helper

This scenario runs on the production entry, `apps/local-runtime/dist/composition/executable-entry.js`, because the relay needs no verification venue and no fixture inside the entry. The relay operations are registered on the production daemon, and the only outside party is the relay itself, which is a separate program. The scenario starts `stendar-relay` in the verifier process through `@stendar/relay`'s `startRelay`, on port 0 bound to `127.0.0.1`, so the daemon's own WebSocket transport opens a real outbound connection to a real relay on a loopback port. The scenario acts as the phone in Node, with `@stendar/relay-protocol` for mailbox registration, `@stendar/relay-channel` for the Noise XX handshakes as initiator, and `@stendar/paired-phone-protocol` for the pairing code and the phone messages, which is the same approach the branch's own redesign tests take.

The helper reads `stendar relay status`, enables the relay at that loopback address, and reads status again until it reports the relay on. It then runs `stendar relay pair --automation` with no terminal and checks the refusal. It then runs `stendar relay pair --name "Verifier phone"` at a util-linux `script` pseudo-terminal, types the login passphrase at its prompt, and watches the terminal output while the command runs. As soon as the whole pairing-link line appears, the helper registers the link as a run secret and starts the phone: the phone joins the pairing mailbox, completes the Noise XX pairing handshake, and waits for its mailbox assignment. The terminal driver answers `y` at the six-digit prompt, which lets `relay.pairing.confirm` begin. The phone then holds back for three seconds before it opens its permanent mailbox, and the helper checks that `relay pair` had not exited during that hold. The helper then sends one `list-recent-decisions` request from the phone, reads status and the device list, renames the phone, revokes it, and watches the phone's socket and a fresh connection attempt. Last it runs a second `stendar relay pair` at a terminal, answers `n`, checks the cancelled pairing, and turns the relay off twice.

The feature passes when:

- Before enable, `stendar relay status` exits 0 and reports the relay `disabled` with no phones.
- `stendar relay enable --url <loopback address>` exits 0 and reports `kind: "enabled"` with the `user-operated` relay at that address, and status then reports `state: "enabled"` at that address with `admission: "none"` and `lastRefusal: null`.
- `stendar relay pair --automation`, which has no terminal, exits 2 and its last printed line is `kind: "command-failed"` with code `CONFIRMATION_REQUIRED`.
- `stendar relay pair` at a terminal exits 0, its terminal holds the one-time link and the sentence saying the link works once, the six digits it showed are exactly the digits the phone derived from the handshake, and its last printed line is `kind: "paired"` with a channel ID.
- `stendar relay pair` had not exited while the phone held back its pinned handshake for three seconds after the person confirmed the digits, so it answers `paired` only once the phone has opened its permanent mailbox.
- The phone's `list-recent-decisions` request over its permanent mailbox is answered `recent-decisions`.
- `stendar relay status` lists exactly that one phone, by channel ID, under the name that paired, connected, with a last contact time, and `stendar relay devices list` shows exactly one `paired-phone` channel in state `active`.
- `stendar relay devices rename` exits 0 with `kind: "changed"` for that channel, and status then shows the new name.
- `stendar relay devices revoke` exits 0 with `kind: "changed"`, the phone's open socket is told its peer went offline, a fresh connection with the same mailbox tokens is refused with close code 4003 rather than served, status showed the relay serving the daemon's mailbox while that phone was still paired and shows the daemon holding no relay link and no refusal afterwards, and neither status nor the device list holds a phone any more.
- The second `stendar relay pair` exits 2 with `kind: "declined"` and `cancelled: true`, its six digits also match the phone's, that phone is told its peer went offline, rejoining the cancelled pairing mailbox is refused with close code 4003 rather than served, status shows the daemon holding no relay link and no refusal afterwards, and the device list stays empty.
- `stendar relay disable` exits 0 with `kind: "disabled"`, status then reports the relay off, and a second `stendar relay disable` reports `already_disabled`.

Evidence:

- `paired-phone-01-status-before-enable.json`
- `paired-phone-02-enable.json`
- `paired-phone-03-status-after-enable.json`
- `paired-phone-04-pair-without-terminal.json`
- `paired-phone-05-pair-at-terminal.json`
- `paired-phone-06-phone-request.json`
- `paired-phone-07-status-after-pairing.json`
- `paired-phone-08-devices.json`
- `paired-phone-09-rename.json`
- `paired-phone-10-status-after-rename.json`
- `paired-phone-11-revoke.json`
- `paired-phone-12-after-revoke.json`
- `paired-phone-13-declined-pairing.json`
- `paired-phone-14-disable.json`
- `paired-phone-15-status-after-disable.json`

## Gotchas

The pairing link carries one-time mailbox tokens, the daemon's public key, and the one-time pairing secret, so it is a secret. The scenario registers the link as a run secret the moment it reads a whole link line, and the terminal driver redacts its failures against the run's secret list as it stands at that moment, and the evidence it writes replaces the link with a placeholder and drops the QR rows, which are the same secret drawn as blocks. The runner then fails the run if any evidence file or the daemon log still holds the link.

The scenario turns the relay off at its end, so the later scenarios on the shared production daemon start from a relay that is off. Its cleanup turns the relay off again once enable has been attempted, so a failed invariant or a throw leaves the daemon pointed at no relay either. It runs before `terminal-rule` and `audit-evidence`, so the audit chain that `audit-evidence` verifies covers its relay records too.

The scenario declares `pseudo-terminal`, because pairing cannot be confirmed any other way, which is the refusal it drives first. It declares the workspace build, because the phone side and the relay come from workspace packages that an installed release does not carry.

Close code 4003 says only that the relay holds no such mailbox, which is also what a phone sees while the daemon holds no relay link at all. The scenario separates the two through `relay status`: it reads the relay serving the daemon's mailbox while the phone is still paired, and reads the daemon holding no relay link, with no refusal recorded, once the revoke or the cancel has taken effect. For the cancelled pairing, the phone's completed pairing handshake is itself the proof that the relay had served that mailbox.

The relay here is the real `stendar-relay` program, not a stand-in, but it runs on loopback with admission `open`. So this feature does not prove the Stendar-operated relay (`stendar relay enable --hosted`), the relay's shared-secret or admission-token admission and `stendar relay enable --shared-secret-fd`, a `wss:` address with real TLS, the relay's rate limits under load, the relay page that a phone's browser loads, the phone's passkey registration, or what a paired phone shows and decides for a waiting proposal. The branch's redesign tests cover those paths in process; a live smoke against a hosted relay and a real phone is what proves the rest.

The pairing expiry, the daemon restart during an open pairing, and a handshake with the wrong pairing secret are not driven here. They need a controlled clock or a restart in the middle of a pairing, which the redesign tests hold.
