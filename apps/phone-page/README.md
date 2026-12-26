# @stendar/phone-page

Private package that builds the static web page the relay serves to a paired phone. The page pairs the phone with Stendar through the relay, registers a passkey for the phone, lists the proposals that wait for the person's decision with their terms, decides the one it opens, and stops everything.

The page talks to Stendar inside the end-to-end channel of [`@stendar/relay-channel`](https://github.com/StendarCorp/Stendar/blob/main/harness/relay-channel/README.md), with the messages of [`@stendar/paired-phone-protocol`](https://github.com/StendarCorp/Stendar/blob/main/harness/paired-phone-protocol/README.md). The relay forwards sealed frames and sees connection metadata. Its host also serves the page, so the phone relies on that host to serve the expected code. See [what the relay sees](https://docs.stendar.com/guides/paired-phones/#what-the-relay-sees).

## Build

```bash
pnpm --filter @stendar/phone-page build
```

The build writes the page files to `dist/page` and the page SHA-256 to `dist/page.sha256`:

| File                   | Content                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `index.html`           | The document, with its own copy of the content security policy.                                          |
| `page.js`              | One minified ES module that holds the page code and every bundled package.                               |
| `page.css`             | The stylesheet, with light and dark colours.                                                             |
| `service-worker.js`    | The service worker, which shows a fixed notification for each push and opens the page when it is tapped. |
| `manifest.webmanifest` | The web app manifest, so the page can be added to the home screen.                                       |
| `licenses.txt`         | The page's licence and the licence of each third-party package it bundles.                               |

Two builds of one commit write the same bytes, whatever the clock, locale, time zone, or checkout path. The page SHA-256 is the SHA-256 of the `sha256sum` listing of the page files sorted by name. Check a page directory with:

```bash
cd dist/page && LC_ALL=C sha256sum ./* | sha256sum
```

The release build carries `dist/page.sha256` into the release program as its phone-page digest asset, so `stendar --version` of a release prints the page SHA-256 that the release expects a relay to serve. It also publishes the same bytes on the release page as `stendar-<version>-phone-page.sha256`. The [CLI README](https://github.com/StendarCorp/Stendar/blob/main/interfaces/cli/README.md) says how.

The bundle keeps only zod's English messages. The page needs no other locale, and the other locales would more than double the size of `page.js`. The build fails if zod's other locales reach the bundle.

`scripts/bundle.ts` owns the bundle, so the build and `tests/build.test.ts` read one configuration. Beside the page's own source the bundle holds zod, the relay and paired-phone protocol packages, and the three zod-only control contracts they and the terms need. The test lists them, so any other module that reaches the page fails it.

## Content security policy

The relay sends every page response with its page policy, `PAGE_CONTENT_SECURITY_POLICY` from `@stendar/relay`. The build derives the policy in `index.html` from it: a `meta` element carries every directive except `frame-ancestors`, which a `meta` element cannot carry:

```text
default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'
```

The page loads only its own files and connects only to its relay's WebSocket. Its code calls no `eval` and no `Function`, so it sets zod to its jitless mode before it builds any schema.

## Pairing

`stendar relay pair` shows a pairing link, the relay's page URL with the pairing code in its fragment. A browser never sends the fragment, so the relay host never receives the code. The page refuses a link made for another relay and names that relay's host.

When the person taps Pair, the page drops the code from the address bar and asks the browser for persistent storage. It makes the phone's X25519 key as a non-extractable `CryptoKey`, runs the pairing handshake on the pairing mailbox, and asks for the six-digit code that the terminal shows. It sends the code to Stendar sealed on the pairing channel. Stendar refuses a wrong code with the tries left, and the page asks again. When the code matches, Stendar sends the phone its permanent mailbox, and the page stores the pairing in IndexedDB:

- the relay URL and Stendar's static public key,
- the phone's permanent device token and the runtime token hash,
- the phone's private key, which the page can use and cannot export,
- the SHA-256 of up to 16 recent pairing links, each one once: each pairing's own link and, when the page tried the link it opened at and then paired from another, that link too, so a Home Screen app that opens at an older link resumes the current pairing,
- a random user ID for the phone's passkey, kept when the phone pairs again,
- the ID of the phone's passkey, once one is registered.

After pairing, and each time it opens, the page joins its permanent mailbox and runs a handshake pinned to that mailbox's prologue. While Stendar is offline, the page keeps its relay connection and shakes hands when Stendar comes back. When the relay connection drops, when Stendar does not answer a handshake within 20 seconds, or when it does not answer a request within 20 seconds, the page reconnects after a random wait of up to a minute, and at once when the page becomes visible again. A failure that a reconnect cannot fix, anything but a WebCrypto or socket `DOMException`, stops the link and shows the error.

When the page holds a pairing and opens at a link that it did not pair with, it keeps running that pairing. For a new link it offers to pair with the link instead. For a link made for another relay it names that relay.

When the browser cleared the page storage, or the page holds a record that it cannot use, the page says that the key is gone, whether or not it opens at a link. It tells the person to revoke the old phone with `stendar relay devices revoke <channel ID>` and pair again. When pairing fails after the page sent a code, Stendar may count the phone as paired, so the page gives the same advice.

A failed pairing offers the same paste box as an unpaired page. A Home Screen app reopens at the link it was added with, and a new link opened on iOS or iPadOS may go to Safari instead of that app. So when the saved link was already used or has expired, the paste box is how the app gets a new one. After the page tried the link it opened at and then paired from a pasted link, it remembers both, so the app resumes that pairing instead of offering the used link again.

## Passkey

The paired page offers to register a passkey while it is connected to Stendar. It asks Stendar for the registration challenge first, then asks for a platform authenticator with user verification required, prefers a discoverable credential, asks for no attestation, and takes ES256 only. It sends Stendar the passkey only when the authenticator data says the phone verified the person. The message carries the challenge ID, the credential ID, the client data and the attestation object, and Stendar reads the public key, the origin and the user-verification flag out of those signed bytes rather than from anything the page says about itself. Every attempt uses the stored user ID, so a retry replaces the phone's earlier passkey for this page instead of adding another.

Stendar keeps one passkey for each phone and refuses a second one with `passkey-already-registered`. On that refusal the page offers no retry, because another attempt would replace the phone's credential again and still be refused. It tells the person to revoke the phone and pair again instead. When Stendar does not answer within the request deadline, the page says Stendar may have stored the passkey anyway and that a retry will say so.

## Waiting proposals

The paired page lists the waiting proposals by title and expiry. Opening one reads its decision material and shows the rows that `stendar proposals decide` shows, in the same order and with the same escaping. Both renderers take the rows and the escaping from `@stendar/control/contracts/decision-material`, so neither can drift from the other. Each character outside printable ASCII shows as its `\u` code, so a look-alike or a direction override cannot pass for another character. The terminal shortens a long value to fit its columns; the page shows it in full.

When Stendar refuses the list, the page says that Stendar could not list the waiting proposals. Only a `not-found` answer means that a proposal no longer waits. Any other refusal says that Stendar could not read the proposal, and the person can try again.

## Decisions and the emergency stop

The daemon sends the decision outcomes allowed by the phone's mode and approval cap. The page shows only those buttons. In `notify` mode the page shows terms and directs the person to the terminal. Before either decision, the page asks for a challenge for that action and outcome. Approval signs the challenge with the phone's passkey and sends the assertion. An offered Approve button stays disabled until the phone holds a passkey. Rejection sends the challenge back without a passkey assertion. If Stendar refuses the decision, the page shows the reason and reads the proposal again. When the daemon withholds the approval, because an emergency stop holds the action or because it cannot read whether one does, the page shows that reason above the terms and no Approve button.

Emergency stop asks once and then stops everything, on the phone's key alone. The page says how many waiting actions Stendar cancelled, or that some may still be listed as waiting, and names `stendar emergency resume` as the way back. Each press sends a stop with a new ID. When no answer comes, or Stendar cannot confirm the stop, the page says that it does not know whether the stop holds.

## Browser support

The page needs a secure context, WebCrypto X25519, IndexedDB that stores a `CryptoKey`, and WebAuthn with a platform authenticator. Current Safari on iOS and iPadOS and current Chrome on Android have them.

On iOS and iPadOS, Safari and each Home Screen app keep separate storage, so the page tells the person in a Safari tab to add it to the Home Screen first and pair from there. The manifest names no start URL, so the Home Screen app opens at the link the person added. WebKit exempts a Home Screen app's own domain from the seven-day deletion of script-writable storage that applies to a Safari tab.

Notifications need a service worker, the Push API and the Notification API. On iPhone and iPad they work only on a page opened from the Home Screen, so a Safari tab says so instead of offering Notify me. The page sends the person's Stendar daemon, over the encrypted channel, only a subscription on the push service of Apple, Google or Mozilla. The service worker shows the same text for every push and never reads what the push carries.

The page footer links to the [privacy policy](https://stendar.com/legal/privacy) and the [terms](https://stendar.com/legal/terms). They open in a new tab. The page never fetches them.

## Tests

```bash
pnpm --filter @stendar/phone-page test
```

The build tests build the page twice under different time zones and locales and compare the bytes, the hash, the references, and the policy. The link tests run the paired link and the pairing in Node against the relay and a test Stendar, with short deadlines. The browser tests run the built page in headless Chrome against the relay and a test Stendar that speaks the paired phone protocol. They need `google-chrome`, `google-chrome-stable`, `chromium`, or `chromium-browser` on `PATH`. They declare the `ubuntu-latest` lane, so they fail there without a browser and skip with the reason elsewhere. Each browser test starts its own Chrome, so `vitest.config.ts` gives every test 30 seconds instead of Vitest's 5-second default. A cold browser start on a loaded runner can take longer than 5 seconds. The browser tests also run in a Vitest project of their own, after the package's other test files in the same Vitest run finish, so none of those load the runner while Chrome starts. Other packages' tests can still run at the same time when several packages test at once. That project starts Chrome once before its tests, because the first start on a fresh runner can take many seconds. It gives that start 60 seconds and goes on without it if Chrome does not listen by then. `pnpm check:browser-test-timeout` holds every package that launches a browser to these rules. The browser tests and the two building tests ask for more than 30 seconds each, and the waits inside a browser test keep their own deadlines.
