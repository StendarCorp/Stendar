# Security

This page says how to report a vulnerability, what Stendar protects and from whom, and which risks the beta accepts.

## Report a vulnerability

Report a vulnerability privately on GitHub. Open [a private vulnerability report](https://github.com/StendarCorp/Stendar/security/advisories/new) from the repository's Security tab. Only you and the maintainers can read it. If the form is unavailable or you cannot use GitHub, email security@stendar.com instead. Do not open a public issue, pull request, or discussion about it.

You get a first reply within 3 business days.

Include the version that `stendar --version` prints, the steps that reproduce the problem, and what an attacker gains. Test only against your own installation and your own accounts. Do not send a real passphrase, recovery code, API key, bot token, or user data. Describe where such a secret appears instead.

Stendar develops each security fix privately and publishes it with the release that carries it. Until that release, keep the details private. Each new beta build is a fresh install, so a fix reaches you when you install the build that carries it.

If an exchange key or a bot token may be exposed, revoke it at Coinbase or with Telegram's `@BotFather` before you write the report.

## Threat model

### Why agents on your OS account are in scope

Stendar expects you to run a coding agent, such as Claude Code or Cursor, on the same machine and as the same OS account as the daemon. That agent often has a shell or file-write tools. Stendar treats such an agent as in scope and protects itself, instead of asking you to confine the agent. Asking you to confine it would make the normal setup worse and move Stendar's job onto you.

Two kinds of agent shape the defenses:

- An over-eager agent is not malicious. It routes around whatever blocks its task with whatever its shell reaches, such as a database row, another agent's credential file, or `stendar setup`.
- A hostile agent follows injected instructions, knows Stendar, and persists.

Stendar applies policy and limits to agents that use its interfaces. A hostile agent that shares your OS account can bypass local controls. Restrict the exchange key to a dedicated portfolio, leave transfer permission off, and fund it with only what you are willing to lose.

### What Stendar protects

- The exchange API key and the Telegram bot token. The daemon keeps them in an encrypted secret file that the unlock passphrase opens. On a system service that starts unattended, a random unlock key that `systemd-creds` seals takes the place of a typed unlock passphrase.
- The unlock passphrase, the login passphrase, the recovery codes, and the session keys that a login creates.
- Agent credentials. Each one names an agent, carries scopes, and can be revoked.
- Remote tokens. Each one lets an agent that runs elsewhere reach `stendar-mcp-http` for one credential. Stendar keeps only its SHA-256 digest and its expiry.
- `product.sqlite`, which holds the books, balances, audit records, policy, standing authorizations, messaging settings, and the rows that decide who you are and what is allowed.
- The audit chain, in which each record is hashed together with the record before it.

### Who Stendar defends against

- Agents on your OS account, both over-eager and hostile.
- Other OS accounts on the same machine.
- Anyone on the network who reaches the tunnel in front of `stendar-mcp-http`, when you run one for a remote agent.
- Instructions injected into what an agent reads, which try to make it propose a harmful order.
- Telegram, and anyone who holds the bot token.
- A Coinbase API that is down, slow, or returns wrong data.
- Attackers who target dependencies, the build, or the release.
- Anyone who gets hold of a pairing link and sends you a forged copy of it.
- Your own mistakes, such as a limit set too high or a live control turned on too early.

### What holds

- The MCP server's eight agent tools read, plan, propose, request, cancel, and stop. Planning places no order. A control-change request grants nothing until a human accepts it. An agent's app can return an approval card answer if the agent's credential holds `actions:approve-on-card` and card approvals are on for that credential. The accepted beta risks below describe what Stendar trusts when it accepts that answer.
- Stendar applies policy and live controls to each proposal. The default policy is `approval_required`. An eligible proposal can proceed without a separate decision when a policy rule allows it, or when approval is required and a standing authorization you accepted covers it. A policy denial takes precedence over a standing authorization.
- A human-only operation needs a human session. A session comes from the login passphrase, is bound to an in-memory client key, and expires after ten minutes by default. A daemon restart ends every session.
- Live trading is off until you turn it on. Every capability control is off until you turn it on, and an unset limit denies every live proposal.
- An agent can stop itself and can stop what its scopes allow. Only a human lifts a stop.
- Owner-restricted IPC and owner-only files keep other OS accounts out.
- A live connection's requests go only to the hosts that its connector definition declares.
- For a remote agent, `stendar-mcp-http` listens on `127.0.0.1:7341` by default. You run the server and provide its tunnel. Each request needs the agent's remote token. The agent's credential scopes govern what it can do. See [Remote agents over a tunnel](#remote-agents-over-a-tunnel).
- A phone pairs with the daemon only through a relay you turn on, and only with the link and the code that `stendar relay pair` shows at the terminal. The phone and the daemon prove the code to each other over the encrypted channel, so a forged pairing link cannot relay it. [Paired phone pairing](#paired-phone-pairing) says what that holds against. An approval card in the agent's app, a Telegram decision and a paired phone's decision are the only decisions made away from the terminal.

### The system service profile

On a headless Linux server, `sudo stendar install --system` installs Stendar as a systemd service that runs as its own `stendar` account, and each agent runs as its own OS account. The [headless server guide](./docs/src/content/docs/guides/headless-server.md) walks through it. This profile changes what holds:

- An agent's account cannot read the configuration, the secret file, the database or the audit log. They live in `/etc/stendar` and `/var/lib/stendar`, which only the `stendar` account can read.
- Root owns the release and the launchers, so an agent's account cannot replace the `stendar` launcher to capture a passphrase.
- The daemon checks which account opened each connection with `SO_PEERCRED`, and refuses a credential that another account presents. Agents on different accounts cannot borrow each other's credentials.
- An agent that nobody watches gets no `actions:approve-on-card` scope, so its card answers decide nothing.
- The CLI and the MCP server connect only to the socket in `/run/stendar`, and refuse it unless the `stendar` account owns it.

Never start the MCP server with `sudo -u stendar`. That process could read custody and every agent credential, and the agent would hold everything the service holds.

On this profile, the risks under [Accepted beta risks](#accepted-beta-risks) that come from sharing your OS account apply in full only to an agent that runs as root or as an account that can become root. An agent on your own account can still capture what you type into `stendar` and type confirmations, but it cannot read `/var/lib/stendar`. These risks remain, and Stendar accepts them:

- Root, and any account that can use `sudo`, can read and change everything Stendar holds.
- The hosting company can read everything Stendar holds while the server runs, including memory, disk, console and any virtual TPM it provides. Neither unlock source protects against it. On a VPS you trust the hosting company with the exchange key and the Telegram bot token. A key that can trade but not transfer, restricted to a portfolio of its own, bounds that trust.
- A service that starts unattended opens custody with an unlock key sealed by `systemd-creds`. Root on the host can unseal it. A copy of the disk of a host without a TPM2 holds the host key that seals it, so the copy can open custody. With a TPM2, that depends on whether the provider's virtual TPM state travels with the copy. `sudo stendar doctor` reports which sealing the host uses. To keep the unlock secret off the host, choose the passphrase source at setup, so the service waits locked after each restart until you type it. A copy of that disk holds the secret file sealed by the unlock passphrase, and the database, which the beta does not encrypt.
- The daemon's `SO_PEERCRED` check proves the account, not the program. Any program that runs as an agent's account can use that agent's credential, and root can act as any account. An agent's account in `sudo`, `wheel`, `adm`, `docker` or `lxd` can become root and read custody, so `stendar mcp setup --for-user` refuses one unless you override it, and `stendar doctor` warns about it.

### The agent's own computer profile

Some agents work on a computer of their own, such as Grok Bot's cloud computer. `stendar setup --profile agent-computer` installs Stendar there, as the [agent's own computer guide](./docs/src/content/docs/guides/agent-computer.md) walks through. The agent shares Stendar's OS account and may have sudo, so none of the protections in [Agents on your OS account](#agents-on-your-os-account) stop a hostile agent there. The profile keeps what still helps: `stendar mcp setup` gives no client `actions:approve-on-card`, `stendar credential issue` and `stendar mcp remote add` warn when they grant it, the unlock passphrase is typed at each start or unlock and never stored, and `stendar proposals decide --approve` and `stendar proposals review` warn before they read the login passphrase.

Outside the system service profile, `stendar daemon start --locked` starts the daemon without the unlock passphrase, such as after a reboot or an update. It takes no passphrase, descriptor or `--automation`. The locked daemon opens no secret, starts no client socket and sends nothing. Its only mark is a lock file in the IPC directory that only its account can write. AI clients get `runtime_locked`. `stendar daemon unlock` then reads the unlock passphrase at a terminal, stops the locked daemon and starts it unlocked. It refuses a piped passphrase and has no `--automation`. If the passphrase does not unlock, it starts the daemon locked again. An agent can run `stendar daemon start --locked`, as it can already run `stendar daemon stop`. Neither command gives the agent a secret.

Stendar accepts these risks on this profile:

- The agent can read and rewrite everything Stendar holds on that computer: `product.sqlite`, the config directory, every agent credential, the profile record and the launchers. With sudo, it can also read the daemon's memory, which holds the exchange key and the Telegram bot token while the daemon runs.
- The provider that runs the computer can read everything on it, including memory and disk.
- The agent can capture either passphrase. Take control keeps the agent from receiving keystrokes, but nothing technical stops a screenshot during it, and the agent can replace the launcher before you type.
- An update restores the home directory from a saved copy that is minutes old, which rolls back `product.sqlite`. Stendar does not detect the rollback. A rolled-back database can forget an order placed at Coinbase and the standing authorization use that came with it, so an agent can spend that use again.
- The only hard limit is at the venue. A Coinbase key that can trade but not transfer, restricted to a portfolio that holds only what you accept losing, caps the loss.

## Remote agents over a tunnel

An agent that runs elsewhere, such as a hosted bot, reaches Stendar's MCP tools through `stendar-mcp-http`, which you start and put behind your own tunnel, such as Cloudflare Tunnel or Tailscale Serve. The [remote agents guide](./docs/src/content/docs/guides/remote-agents.md) covers setup.

The agent's host holds the remote token, and with it any staff or code that can read that host's configuration. Whoever holds the token and reaches the tunnel acts as that agent:

- It can read, plan, propose, request, cancel, and stop like a local agent with the same credential. An eligible proposal can proceed automatically when policy allows it or when a standing authorization covers the approval it needs.
- The remote token grants agent access only. `stendar mcp remote add` leaves card approvals off for a new name unless you pass `--allow-card-approvals`. When it runs again for the same name without that flag, it gives the new credential the strictest card setting among the credentials it replaces. It finds those credentials and reads their settings from the daemon before it revokes them, so an agent that deletes or rewrites its credential file cannot loosen the setting. It asks the daemon for the credentials under that name and account, so the credentials of your other agents never crowd that answer out. When Stendar cannot read those credentials or their settings, card approvals stay off and the command exits `3`. The request names the version of each setting it read, and the daemon refuses it when one has moved since, so a setting you tightened while the command ran is not carried over. It issues `actions:approve-on-card` so that you can turn them on later without a new token, except on an agent's own computer, where it leaves the scope off. While card approvals are on, the token holder can answer its own approval card. See [Accepted beta risks](#accepted-beta-risks).
- The exchange key is the hard limit. A key that can trade but not transfer, restricted to a portfolio of its own that holds only what you are willing to lose, bounds what a stolen token can cost.

The server stops a token in these ways:

- It refuses a missing, wrong or expired token, reads the token file on every request, and throttles every request for a minute after 10 refusals in a minute.
- A second lock, the Cloudflare Access token or the Tailscale login of the request, makes a request need a second secret that the tunnel adds.
- `stendar mcp remote rotate` replaces the token, `stendar mcp remote revoke` deletes it before it revokes the credential, and stopping the server or the tunnel closes the endpoint. `stendar doctor` warns about a token that expires within 7 days.

On a system service, the server runs as the agent's own OS account, never as `stendar`, and `sudo stendar mcp remote add --for-user <account>` writes the credential and the token into that account's home. The credential is bound to that account, as for a local agent.

Stendar accepts these limits:

- A token and the credential behind it work until they expire or you revoke them. Anyone who copies the token from the agent's host can use it from anywhere the tunnel reaches, until you rotate it.
- Without a second lock, the token is the only secret in a request. Tailscale Funnel or a public Cloudflare hostname without an Access policy puts the endpoint on the internet with only the token in front of it.
- Through Cloudflare Tunnel, Cloudflare sees every request, including the token, because TLS ends at Cloudflare's edge. Tailscale Serve and Funnel end TLS on this machine.
- The Tailscale login lock holds only while Serve's HTTP proxy is the one thing that forwards to the port, because any program on this machine can connect to the loopback port and set the header itself.

## What reaches Stendar Corp.

The Stendar-operated phone relay is the app's only built-in Stendar Corp. service. It stays off until you enable it with `stendar relay enable --hosted`. The relay forwards end-to-end encrypted frames and sees connection metadata such as IP addresses and connection times. The host also serves the phone page, which reads what the daemon sends the phone. A hostile page from that host could read it. See [Approve from your phone](./docs/src/content/docs/guides/paired-phones.md#what-the-relay-sees).

If a relay is on, `stendar doctor` and `stendar relay check-page` fetch the phone page files from its host. The daemon log, disclosure diagnostics, audit log, and doctor report stay on your machine until you choose to share them. Stendar has no telemetry, crash reporting, update check, analytics, or upload.

`stendar support-bundle <file>` collects what a bug report needs into one owner-only local file: the version, the platform, the doctor report, the newest daemon log lines after the shared log redaction, and the event types and times of the newest audit records among the oldest 5,000, without amounts, addresses, or account identifiers. It never replaces an existing file. It prints what the file holds, says that nothing was sent, and leaves sending to the user. When the daemon answers, it logs in the way `stendar doctor` does, so the login passphrase terminal rule applies: the passphrase comes from the terminal the user opened unless the command carries `--automation`. The terminal-rule inventory in `interfaces/cli/tests/login-passphrase-commands.test.ts` lists the command. Audit reads disclose no outcome field, so the bundle carries each record's event type and time, not a separate outcome.

Checks enforce the rule:

- `interfaces/cli/tests/support-bundle.test.ts` runs the built CLI's support bundle under a guard that records every TCP connection, UDP send, DNS lookup, and child process, both with the daemon down and while it logs in to a live daemon. It allows only the local IPC socket. A guard self-test proves that the guard records each kind of attempt.
- The same file plants a secret, a private key, an account number, and credential identifiers in the daemon log and audit records, and proves that none of them reaches the bundle file, stdout, or stderr.
- `tests/integration/no-telemetry-dependencies.test.ts` fails when the production dependency tree of the CLI or the MCP server that the release bundles into its program holds a known telemetry, crash-reporting, analytics, feature-flag, or update-check package.

These checks cover the CLI process and the shipped dependency trees. They do not watch the daemon process. The daemon connects only to the services the user configures, such as Coinbase, a Telegram bot the user owns, a relay the user turns on, or the push service of a paired phone whose notifications the user turns on. A push carries no proposal data. The push service sees when the daemon sends one and the origin of the relay's phone page, which each push names as its contact. It connects to Stendar Corp. only when the user turns on the Stendar-operated relay. A feature that would send data to Stendar Corp. changes this rule. It needs a maintainer's decision first and stays off until the user turns it on.

## Messaging activation limits

A Telegram channel connects the daemon to a bot that you create and own. You enable decisions by choosing a mode with a fresh signed challenge. In `approve-and-reject` mode, choose a per-action cap in USD worst-case notional or explicitly choose `no-limit`. Telegram handles trade proposals only. See [Telegram decisions](./docs/src/content/docs/guides/telegram-decisions.md) for setup.

A decision from a messaging channel is weaker than a CLI decision. A CLI decision needs a human session from the login passphrase and a challenge signed with the session key. A tap proves only that someone holding the enrolled Telegram account tapped. Audit records such a decision with the method class `messaging-activation`, the channel kind, and the messaging channel ID, so it never looks like a CLI decision. Audit never holds a decision reference, its hash, a Telegram user ID, a chat ID, or the bot token.

Before it turns a decision on, the CLI prints revision 2 of the weakness statement, which control exports. The statement says that Telegram can read the messages, that anyone who holds the bot token can read and block them, send messages as the bot, and may be able to change what a sent message says, and that Telegram adds no protection when it is signed in on the host where local-runtime runs.

Stendar accepts these limits:

- Someone who controls both the agent and the enrolled Telegram account can approve many proposals, each under the cap. A rolling cap would bound that case, and none exists.
- With `--cap no-limit`, someone who controls the enrolled Telegram account can approve any proposal whose message shows all its terms, at any amount. Someone who holds the bot token can edit a sent message, and no cap then bounds what a misleading message can approve. The CLI asks for a typed confirmation, or `--confirm-no-per-action-limit` without a terminal, before it turns that on.
- Telegram can read every message.
- Anyone who holds the bot token can read and block messages and send messages as the bot. That person cannot approve, because a decision needs the enrolled user's tap, delivered to this runtime's own poll, on the message that carries the reference.
- Someone who holds the bot token may be able to edit the text of a sent message. The cap bounds what a misleading message can approve. A detected second poller or webhook pauses decisions for that reason, and only a token replace clears it.
- Telegram's `callback_query` carries no tap time, and Telegram keeps an unconfirmed update for up to 24 hours. A daemon restart, a trusted-time discontinuity such as a wake from sleep, or a polling gap longer than 120 seconds retires every earlier decision reference, so a late tap decides nothing.
- The Telegram Bot API page does not document what an edit with an empty inline keyboard does to a message's buttons. Stendar sends an explicit empty inline keyboard to remove buttons. Only a manual live check exercises real Telegram. Removing the buttons is a display step, because a retired reference decides nothing.

## Paired phone pairing

A paired phone reaches the daemon through a relay, and the relay host serves the phone page. [Approve from your phone](./docs/src/content/docs/guides/paired-phones.md) covers setup, what a phone may decide, and what the relay host sees. Pairing needs two things the terminal shows: a link, which carries the daemon's static key and a one-time pairing secret, and a six-digit code, which the person types on the phone.

The link alone can leak, from the clipboard, a chat it was pasted into or a swapped QR code. Whoever holds it can make a forged link that opens the real phone page with their own key and secret, so the phone runs its encrypted channel with them while they run one with the daemon. To keep them from relaying the code between the two channels, the phone never sends the code. The phone and the daemon prove it to each other with CPace, the `CPACE-X25519-SHA512` suite of draft-irtf-cfrg-cpace, inside the Noise channel:

- The session ID is the Noise handshake hash, and the channel identifier carries a fixed label and both static keys. A proof made on one channel fails on every other.
- Each share commits its sender to one guess of the code, so a party without the code gets one guess per attempt. The daemon counts the attempt when the phone's share arrives, before it answers, and ends the pairing on any message out of order.
- Each proof covers the sender's role and both shares of its attempt, so a proof sent back or carried into a later attempt fails.
- The phone stores a pairing only when the daemon's proof checks, and otherwise says the link may not have come from the terminal. It takes at most three codes for a pairing, whatever the other end says.

The [pairing model](./formal/Pairing.tla) treats CPace as a proof bound to a channel. Its [checked properties](./formal/configs/pairing.cfg) cover guesses, agreement between the phone and daemon, and successful pairing with an honest link.

Stendar accepts these limits:

- Anyone who can see the terminal while it shows the link and the code, as on a shared screen, can open the link first and pair their own phone. No protocol stops that while both are on one screen. Pair with the screen private, and check `stendar relay devices list` for phones you do not recognise.
- The other end of a forged link learns whether one guess was right for each code the person types, and a party at the daemon gets three tries per code. That is at most six guesses at a one-in-a-million code for a pairing.
- The map from the code to a curve point, Elligator2 from RFC 9380, runs in JavaScript BigInt arithmetic, and its time can depend on its input. It handles only a value derived from the code and public channel data. Static keys, secret scalars and the shared secret stay in WebCrypto's X25519. The daemon runs the map once for each pairing, when it creates the code, so no message an attacker sends makes it run again. An attacker gets at most a few timing samples for each code, through a relay, of a secret that is already on the person's screen and ends with the pairing.
- A relay host that serves a hostile phone page reads what the person types, including the code. Pair only through a relay host you trust to serve the Stendar phone page.

## Paired phone page

The phone page is the weak point of a paired phone. The relay forwards only end-to-end encrypted frames, but the relay host chooses the page code that runs on the phone, and that code reads what the daemon sends the phone and what the person types. A hostile page can show terms that differ from the ones Stendar sent, and it can register its own passkey on a phone that has none, then approve up to the phone's cap with nobody there. A rejection and an emergency stop only reduce what Stendar may do, so they need no passkey.

Two things narrow that trust. `stendar relay check-page` and the phone page part of `stendar doctor` read the page files from the relay and compare their SHA-256 with the hash the release records, which `stendar --version` prints. A match covers only what the relay served to that computer at that moment, because the relay host can answer the phone differently. A person who runs their own relay, built from the release's commit, is the relay host and serves the page that commit builds.

A stolen phone needs its screen lock to open the page. An approval also needs the phone's passkey, which the phone's own user verification guards, and stays within the cap. Someone holding the unlocked phone can reject proposals and stop everything until the person revokes the phone with `stendar relay devices revoke`. In the beta, a phone cannot unlock the daemon, change its decision settings, or change policy or grants. Those stay at the terminal.

## Agents on your OS account

Owner-restricted IPC and owner-only files keep other OS accounts out. They do not keep out code that runs as you. In the beta, an agent with a shell or file-write tools on your account can still act as you. The accepted beta risks below list what it can do.

The beta ships these protections against such an agent:

- Commands read either passphrase at a terminal. With `--automation`, a command also reads the login passphrase from standard input or `--secret-fd`, and the unlock passphrase from `--unlock-secret-fd`. Without it, both are refused.
- When an environment variable that an AI client sets is present, Stendar writes a notice line or asks for a typed confirmation before it reads either passphrase. Before a passphrase typed at the terminal, it writes the notice line above the prompt. It writes the same notice line before the Coinbase private key, the Telegram bot token, a relay secret, or a credential that you type at the terminal. Before every passphrase or secret prompt at a marked terminal, `Confirm login passphrase: ` and `Confirm unlock passphrase: ` included, it discards anything typed before the prompt appeared. Before a passphrase that `--automation` reads from standard input or a descriptor, it asks you to type `confirm` at the controlling terminal, and `--automation` does not skip that confirmation. The CLI knows the variables that Claude Code, Codex, Copilot, Gemini CLI, Cline, and several other clients set, and `CURSOR_AGENT` and `GROK_BOT_CLAIM_PRINCIPAL`, which Grok Bot reported in the shell of its own computer. The [CLI guide](./docs/src/content/docs/guides/cli.md) lists the prompts that refuse while typed input keeps arriving.
- Only `stendar setup` admits the first enrollment, through the descriptor it hands the daemon it starts. No daemon listens for enrollment admission on a socket, and `stendar daemon start` refuses an installation that setup has not enrolled.
- Stendar refuses a Coinbase key that can transfer funds unless a logged-in human passes `--accept-withdrawal-risk`.
- `stendar proposals decide --approve` shows the proposal's decision material and approves only after `yes` is typed at a terminal. Unless standard input and standard error are both a terminal, it declines and decides nothing. It refuses `--automation` and `--secret-fd`, so the login passphrase is typed at the same terminal. The typed `yes` records intent. It does not prove that a person typed it. The CLI makes these checks. The runtime's approve operation checks only the signed decision challenge. Requesting changes and rejecting need no terminal. `stendar proposals review` decides several proposals after one login under the same terminal rules. It shows each proposal's terms and signs its own challenge, and decides nothing without that proposal's own answer.
- A standing-authorization request must name each limit, and the CLI refuses one that leaves a limit out. The permission interrupt says that any agent with a shell on this OS account can use the grant.

The Coinbase key you connect and the portfolio it is restricted to bound the loss. Connect a key that can trade but not transfer, on a portfolio that holds only what you are willing to lose. Standing-authorization limits bound an agent that uses Stendar's commands. They do not bound an agent that rewrites `product.sqlite`.

Never give the login passphrase, the unlock passphrase, or a key to an agent. Use different login and unlock passphrases. When an agent asks for one, run the command yourself in a terminal you opened.

### Accepted beta risks

Stendar accepts these risks for the beta:

- An agent can read and rewrite `product.sqlite`, which the beta does not encrypt. That gives it the books, balances, audit records, and messaging settings. It also lets the agent change the rows that decide who you are and what is allowed, including standing-authorization limits.
- An agent can replace the `stendar` launcher and capture either passphrase when you type it.
- An agent with a terminal tool or computer use can type the confirmation, including the `yes` that `stendar proposals decide --approve` and `stendar proposals review` ask for. An agent can also clear the environment variables that trigger the notice line and the confirmation, or run a command under a client whose variables the CLI does not know.
- An agent can use any standing authorization within its limits. When it creates one with `stendar standing-authorizations request`, it can pass the `--confirm-no-*` flags that a no-limit grant needs without a terminal. Accepting a standing-authorization request with `stendar requests decide` needs a terminal.
- On WSL, any Windows process can become root in the distribution, so WSL adds no separation from Windows programs.
- Agents on one OS account can borrow each other's credentials. Agent credentials label agents and let you revoke them. They do not separate agents that share an account, and audit can record the wrong agent. To separate an agent you trust less, run it where it cannot reach your OS account's files.
- An agent whose credential holds `actions:approve-on-card` can answer its own approval card. The card's answer is trusted because it comes back through the agent's app, and the app's name is self-reported, so an agent with a shell can run its own MCP client, claim any app name, declare form elicitation or MCP Apps, and approve, and an app hook can answer a form card without showing it. Stendar records that answer as the human's. Standing-authorization limits, the lower of the optional shared card cap and the agent's own card cap, both off by default, an optional end time for the agent's card approvals, and the exchange key and the portfolio it is restricted to bound the loss. Turning card approvals off for the credential, or leaving the scope off it, removes the card route. Agents on one OS account can read each other's credential files, so an agent with a shell can answer cards as the agent with the loosest card setting. The shared card cap bounds every card whichever credential answers it.
- Stendar does not detect a rolled-back `product.sqlite`. Restoring an older copy, alone or together with the config directory, goes undetected.
- Recovery codes restore the login passphrase authenticator only. If you forget the unlock passphrase, you lose access to stored secrets. A fresh setup starts with a new audit log and books.
- A remote agent's token lives on the agent's host, which Stendar cannot see or protect. If you turn card approvals on for its credential, the holder can answer its own card. The exchange key bounds what the holder can trade. See [Remote agents over a tunnel](#remote-agents-over-a-tunnel).
- Each beta build requires a fresh installation, because `stendar install` refuses to install one build over another.

### Terminal prompt limits

Every prompt that asks you to accept terms, confirm an account, make a setup choice, or choose the Coinbase settlement asset checks that the terms, the prompt, and the row your answer is typed onto fit on the terminal before it shows them. While it waits, any resize signal counts as a change, whether or not the size looks different, since a shrink and a restore can arrive as one signal. When you answer, it reads the terminal size again. After a change, it discards what you typed, waits until typing stops for 50 milliseconds, shows the terms and the prompt again, and takes only an answer typed after that. It declines when typing keeps arriving for one second, or when a resize it sees leaves the terms unable to fit, even when the terminal is later resized back. A passphrase or private key prompt shows no terms and nothing you type, so it keeps your typing through a resize. Stendar accepts these limits for the beta:

- A resize in about the last 0.2 milliseconds before the command checks your answer can go unseen.
- A terminal that does not reflow its lines when it resizes can cut off the end of the prompt line. The check counts rows at the width they were written, but it cannot see what such a terminal clipped.
- With automatic line wrapping turned off, a terminal cuts long lines off at the right edge instead of wrapping them. The check counts them as wrapped.
- These prompts show what you type up to the length of the longest answer, and the row stays on the screen and in scrollback. A passphrase typed at one of them by mistake shows that many of its first characters, though the command does not take it.
- Typed-ahead input that the terminal showed on rows above the prompt, such as input ended with Enter, stays visible above the terms. The command clears only the row where the prompt starts, and it takes none of that input as the answer.
- When backspace erases a character, the command redraws only the row the cursor is on and assumes the prompt line began at the left edge. Output from another process on that row can leave the redrawn row shifted. The command still takes only the answer it showed.
- A prompt that refuses the answer it read takes the terminal back under its own control to discard the typing that follows. At a prompt that reads the answer and refuses it in one step, such as an answer it did not show in full, there is no gap. Where the refusal is a second step, such as a choice the prompt does not offer or two passphrase entries that do not match, a character that arrives in the instant between your answer and that step shows on the screen. The command still discards it, so your shell does not receive what arrives inside the one-second discard window. A Ctrl-C that arrives in that instant raises `SIGINT` instead: the command exits on the signal with status `130` and none of its own output.

Two more limits come from the terminal itself:

- The terminal does not record when each key arrived. Input typed before the prompt appeared and input typed while the command pauses between writing the prompt and checking its input wait in the same queue. The command cannot tell them apart, so it discards that queue after it writes the prompt rather than take an answer typed before the prompt appeared. An answer typed during such a pause never shows on the prompt line, and the prompt keeps waiting until you type the answer again. Ctrl-C in that input still declines. A key pressed at the very instant the prompt appears may be discarded, or may still count as the answer.
- After a prompt declines, input that keeps arriving goes to your shell once the command exits. Four kinds of decline are the exception, and each discards that input before it says why:
  - A Ctrl-C or Ctrl-D typed at the prompt discards typing until it stops for 50 milliseconds, for at most one second.
  - For an answer that passes the prompt's byte limit, the command keeps reading until you press Enter and typing then stops for 50 milliseconds, for at most one second after Enter.
  - For an answer the prompt read and then refused, the command discards typing until it stops for 50 milliseconds, for at most one second. Such answers include an answer a terms prompt does not accept, an answer it did not show in full, a choice it does not offer, a phrase or passphrase entry that does not match, and a private key it will not take. A setup choice, settlement asset, or AI client marker confirmation prompt that the terminal is too small to show, or whose stderr is not a terminal, discards typing in the same way.
  - When a prompt's 120-second wait runs out after you typed at it, the command keeps reading until you press Enter or typing pauses for one second, for at most 30 more seconds, and then discards typing until it stops for 50 milliseconds, for at most one second.
- When typing keeps arriving for that whole second, the command says that typed input kept arriving, and what arrives after that second goes to your shell. When that input holds Ctrl-C, a prompt that asks you to accept terms or confirm an account declines with its own message. A hidden passphrase prompt, the private key prompt, and a new passphrase that is not valid UTF-8 say that the secret input was cancelled. Every other prompt says the answer was cancelled, including the step that finds two passphrase entries do not match.

### Local installation limits

The CLI checks the daemon's installation-authenticated TLS identity against the installation trust record before it sends the login passphrase. Code running as you can rewrite that record, point the CLI at another config directory with `STENDAR_LOCAL_RUNTIME_CONFIG_DIR`, or replace the CLI, so the check does not keep the login passphrase from reaching an unexpected endpoint. It also does not protect against input capture in the client, a compromised client process, or a compromised local-runtime process.

Login passphrase verification proves knowledge of the login passphrase under the implemented profile. It is not a claim of user verification, NIST conformance, or resistance to a compromised host.

Stendar makes a best-effort attempt to zero the in-memory copies that its own code holds of these secrets: the login and unlock passphrases, recovery codes, one-time credential material, venue API keys such as the Coinbase private key, the Telegram bot token, and the agent credential. The attempt covers only buffers that Stendar's code allocates. A secret that Stendar's code turns into a JavaScript string cannot be zeroed, and the operating system, the terminal, the JavaScript runtime, and third-party and native libraries can keep copies of their own that Stendar does not zero. Stendar does not claim guaranteed memory erasure.

The installation lineage and trusted-time records detect the state transitions they explicitly cover. They do not guarantee detection after total state erasure or arbitrary rollback of every installation file.

## Installation owner decisions

Only the installation owner can grant authority, either themselves or through a credential they gave an unrestricted association, as described below. The dispatcher reads the owner decision before a grant runs, and the grant's own program reads it again inside the write that commits it, so a change to the owner or the owner's authority in between commits nothing. Connection fulfillment reads it again after the provider verifies the key, because that check runs outside any transaction. When a grant fails and the decision no longer holds, the dispatcher answers with the owner refusal. Each grant's program takes the decision the dispatcher admitted as a required input, and a test ties every production grant operation to a program whose input requires it. Each of those programs rechecks it in the write that commits. Pairing a phone keeps the decision that started it and reads it again when it stores the phone, so a change to the owner's authority while the phone pairs stores nothing.

The owner can associate an agent credential with themselves. The association lets that credential read the owner's view on the operations that declare one, within the association's scopes and the credential's own, until it expires or is revoked. Only the dispatcher sets the owner view, and it drops one that arrives with a request. If the association can't be checked, the read is refused rather than answered in the agent's own view. A credential with no unrevoked association reads in its own view without that check, so an uncertain clock never takes an unassociated agent's own reads away. An expired association still needs trusted time, or a revocation, before its agent reads in its own view again. A limited association never makes an owner decision, so it never grants. The association table keeps every row, lets an update only narrow the scopes or the expiry, refuses one that narrows neither, and keeps a revocation final, whoever writes to it.

The owner can also offer an agent credential an unrestricted association, which covers every owner-view operation the credential's own scopes reach. The owner's CLI shows every such operation, every protected read the association would let the credential make as the owner, and every owner decision it would let the credential make and whether it asks, and takes a typed confirmation on the same computer, and the audit log records that kind of confirmation, because an agent with the same operating-system account could also reach that terminal. The offer binds one credential and the digest of the exact terms, including the owner's authority epoch and the operations and decisions shown. It grants nothing until that credential accepts it, quoting the digest, within ten minutes. A wrong digest leaves the offer pending. A change to the owner or their authority, an ended credential, a change to the operations or decisions shown, or an association made in between voids the offer in the write that accepts it. The offer table keeps every row and lets an offer settle once. An unrestricted association can't be given scopes and can be revoked like any other.

Through an unrestricted association the linked credential can make the owner's decision in a few operations: clearing an action's restart hold, setting the approval settings, the card approval cap or a credential's card approvals, turning on a principal's self-stop, and resuming after an emergency stop. Each kind has its own scope, which both the credential and its request must hold, and the offer the credential accepted must have listed that decision and whether it asks. The reads that go with these decisions need the same live, unrestricted association, and the accepted offer must have listed them. Every other grant still needs the owner's own session.

The dispatcher checks the association, the credential, both sets of scopes and the accepted offer before the grant runs, and the grant's program checks them again, with the owner's authority, in the write that commits it.

That write also judges the one fact it changes, at its effective value at the decision's trusted time, before and after: the card approval cap, the approval validity at the level the setting governs together with whether an effect type follows its own setting or the installation-wide one, a credential's card approvals with their cap and end time, or a principal's self-stop. Each fact's order sits beside the code that owns the fact, and the compiler makes every decision a linked credential may make name its judgement.

Any change that gives any credential more authority asks the owner, whether or not that credential is linked yet, so no chain of direct decisions ends with more authority than the owner accepted. A change that widens rolls back and becomes an ask. A damaged record that only the judgement reads also becomes an ask. A damaged record that the change itself has to read fails with a cause that names it, changes nothing and makes no ask, for the owner's own change too. A database that can't be reached is not an unreadable fact: it stays a failure and makes no ask. The owner's answer comes from the outcome that the changing write recorded, never from reading the ask again, and a rejection after the change ran is an unknown outcome. Clearing the restart hold and resuming after an emergency stop always become an ask, because the hold exists so that work doesn't continue after a restart until the owner looks.

The audit log records each decision as `identity.owner.association.decided`, with the association as the actor and the decision's outcome, and the change's own record and stored setter name the association with the owner as the authority.

An ask changes nothing and waits ten minutes for the owner. It records the fact it was judged on, which the owner sees beside the input. The same request asked again returns the same ask while that fact is unchanged, and otherwise ends the old ask as outdated and makes a new one. It ends when the linked credential's association, or the credential itself, ends. An ask, an offer or an association stands while its end, a stored UTC time, is later than the trusted time, and an end in any other form counts as passed, because JavaScript and SQLite read other forms differently. The code and the queries apply this one rule.

The owner confirms an ask with the digest of the exact input they were shown. In one write the daemon checks that the ask still waits, reads the fact again, makes the change in the owner's own session and closes the ask with the change's outcome, so confirming and the change are recorded as one outcome. A failure anywhere in that write leaves the ask waiting and changes nothing, and two answers at the same moment run the change once. If the fact differs from the one the ask recorded, including a fact that couldn't be read then and can be now, nothing runs and the ask ends as outdated. Every ask is kept with its input, whatever its state. A linked credential can make as many different asks as it has different inputs, and each is kept: the owner's list shows which principal and credential each ask is from, a page at a time and cut to fit the output limit, and ending the association ends all of them.

While ownership is unresolved, the approvals administrator selects themselves with a login from the last two minutes and either an unused recovery code or, when they have none left, the daemon's one-time selection proof. The proof stands for control of the operating-system account that runs the installation: the daemon writes it to its state directory with owner-only permissions and keeps only its digest in memory. The daemon accepts the proof only from a member with no unused recovery codes, counts each try against the same hourly limit as recovery codes, removes it once it's used and once ownership resolves, never writes it again after that, and writes a new one at each start while ownership stays unresolved. If the proof can't be written when Doctor reads ownership, Doctor still answers, no proof is accepted until one is written, and the daemon logs the failure. The selection's session proof signs over the proof's digest, so a captured request can't carry another proof. The audit log records that the selection used the proof, never the proof, and neither the daemon nor the CLI logs or prints it.

## Execution posture separation

Every plan, attempt, books fact, and audit record produced through the deterministic venue carries the `verification_fixture` posture. A fixture result cannot satisfy a live or paper dependency. The shipped beta accepts `live_rail` connections and has no user-facing paper trading mode.

A verification lineage cannot compose a live or paper binding. The verification entrypoint refuses an ordinary lineage, and the production daemon entry refuses a verification lineage with `LineagePostureMismatch`. Either refusal leaves `product.sqlite` and the contents of its write-ahead log unchanged and writes no record. To read the lineage, SQLite may create or refresh its `-shm` index and create an empty `-wal`. Neither holds a record.

Connections and provider transports keep the same separation:

- Stendar accepts the verification transport map only on a verification lineage, and uses it only for `verification_fixture` connections. A non-empty map on any other lineage stops startup with `VerificationTransportNotAllowed`.
- The network transport refuses the `verification_fixture` rail and every `.invalid` host.
- A live connection's requests go only to the hosts that its connector definition declares for `live_rail`.

A verification lineage accepts only `verification_fixture` connections, so a verification transport cannot serve a live connection.

The venue and the verification entrypoint live in the tooling package `@stendar/verification-venue`, and release content excludes them. The separation assumes that the installation owner does not modify the workspace build to compose the venue into a production entry. It does not protect against malicious code running as the installation owner.

The venue is a verification fixture. Its results are not evidence that any provider or rail works.

## Secure coding

Review changes to network access, authorization, dependencies and sensitive data against this threat model.

- Enforce authorization where the server reads the protected data or performs the action. Middleware and UI checks cannot authorize a financial action by themselves.
- Validate outbound destinations against the allowed protocols, hosts and IP ranges before a server fetches a URL supplied by an untrusted party. Apply the same checks to destinations reached through redirects. Live provider requests must stay within the connector's declared hosts. [Provider transport tests](./apps/local-runtime/tests/redesign/provider-http-transport.test.ts)
- Bind unauthenticated local tools to loopback by default. A non-loopback listener requires authentication or a trusted reverse proxy. Set request body limits, timeouts and rate limits on HTTP, SSE and WebSocket endpoints that accept untrusted traffic.
- Render untrusted text through the framework's escaping. If a feature requires HTML insertion, including React's `dangerouslySetInnerHTML`, use a repository-approved sanitizer at the insertion boundary. Test both the markup the feature needs and the unsafe content the sanitizer must remove.
- Read environment-supplied runtime and provider configuration from named environment variables. Stendar programs never load a `.env` file. Pass child processes only the variables they need. Keep environment values out of logs and client responses.
- Keep credentials, keyed RPC URLs, database dumps and user data out of commits. Only documented placeholder templates may stand in for environment files. Inspect staged paths and contents, including nested `.npmrc` files. Use the [secret-path policy](./scripts/security/secret-path-policy.json) and the repository's content scan alongside that review.
- Before adding or upgrading a risky dependency, inspect current compromise reports, maintainer changes, install scripts, obfuscated code and unusual network or filesystem access. Keep `next`, `react` and `react-dom` patched wherever they are active dependencies. Advisory fixes for middleware, proxies, App Router, Server Actions, image optimization and WebSocket upgrades must reach affected shipped paths before release. Give build and test jobs only the credentials their work explicitly requires. [Supply-chain controls](#supply-chain-controls)

## Releases

The nightly and stable release workflows build each beta tarball from a full commit SHA on `main`. The shared build job installs dependencies from the committed lockfile with `--frozen-lockfile`, checks the tarball's contents, and boots the tarball in a fresh home with no `node` on PATH. After the build checks pass, the publishing job checks the tarball against its SHA-256.

The publishing job attests to the tarball's build provenance on GitHub. Before unpacking the tarball, run the `gh attestation verify` command in its release notes. The command checks the signer against `nightly.yml` for a nightly prerelease or `release.yml` for a stable release. The `.sha256` file beside the tarball lets you check its digest.

## Supply-chain controls

- Use frozen lockfile installs in CI and keep lockfile integrity fields committed.
- Node 25 and later do not ship Corepack, so CI jobs and the relay image install
  it from the npm registry outside the lockfile. `scripts/ci/install-corepack.ts`
  installs only the version that `scripts/security/node-artifacts.json` pins, and
  only after the tarball's SHA-512 matches the integrity pinned beside it.
- Use reviewed registry dependencies. Do not add git URL dependencies, tarball URLs,
  or install lifecycle scripts without a documented security review. That review
  does not waive current forbidden dependency sources or package constraints;
  use the conventional supported source or ask a maintainer and wait.
- Keep GitHub Actions `id-token: none` by default. OIDC publish permissions must
  be scoped to isolated release jobs only.
- GitHub Actions use least-privilege permissions and pin third-party actions by full commit SHA.
- Never use `pull_request_target`. Run contributor code only in unprivileged
  `pull_request` workflows or in unprivileged `merge_group` checks for the `main`
  queue. Run release and publish jobs only on trusted refs.
- Never use shared dependency caches in publish or release-signing pipelines. Publish
  jobs must install from the committed lockfile without restoring cross-run caches.
- Only CI runs on `main` save a cache. Pull request jobs, including ones from forks,
  and merge group jobs may only restore caches. Those jobs cannot plant content
  that a later run on `main` restores.
- Treat active npm compromise indicators in lockfiles, `.claude/`, `.vscode/`,
  generated tasks, or local package caches as incident-response blockers.
- Run the repository IOC guard before merge when supply-chain files change:
  `pnpm security:ioc`. CI runs the `Supply Chain IOC` workflow on a nightly
  schedule and explicit dispatch. The required PR secret scan remains active, and its job also runs dependency-free policy checks before any install.
- The IOC guard checks `pnpm-lock.yaml`, package manifests, committed
  `.vscode/tasks.json`, install lifecycle scripts, pnpm patches under `patches/` or named in `patchedDependencies`, and repo config/scripts for a
  small maintained list of active supply-chain indicators. This list is a guardrail,
  not exhaustive malware coverage.
- For a one-time developer-machine sweep, run:
  `node scripts/security/scan-supply-chain-ioc.ts --host`. The host sweep is
  read-only and checks Claude/Cursor settings, local MCP-style directories, and
  `gh-token-monitor` persistence units without printing secret values.
- Incident response order matters: remove rogue hooks, MCP servers, persistence
  daemons, or launch/systemd units before rotating npm, GitHub, cloud, or wallet
  credentials. Otherwise a dead-switch or token monitor can capture the replacement
  credentials immediately.

## Dependency reviews

Each review here is the documented security review that the supply-chain controls require for a dependency build script. It records the facts of the reviewed version. pnpm 11.27.0 and later put build work that a patch adds through `allowBuilds`, and the root `package.json` pins a version at or above it. A patch that adds or changes a lifecycle script, a `binding.gyp`, the `gypfile` field, or a file under `.hooks/` is a build-script change and needs this review.

For a reviewed `gypfile` change, the scanner reads the package name and exact version in the review heading entry here. Each package and exact version using the patch must have a matching entry in `patchedDependencies` and a review here. Start its Patch bullet with the backticked repository-relative patch path and explain the change and its build impact. In the same bullet, place the raw-byte SHA-256 on a separate indented paragraph as shown below. Only the named patch with that digest receives the exemption. Use one heading per package version. Keep the review section free of code fences, HTML and alternate headings. The scanner reports a refused approval on the patch finding and identifies the source line when available. Other lifecycle changes still produce a finding.

### better-sqlite3-multiple-ciphers 13.0.3

Reviewed on 30 October 2026. Local-runtime and the verification venue use it in place of `better-sqlite3` 12.10.0. Control's tests use it as a development dependency for their test database. Each of the three package manifests pins the exact version.

- **Maintainers.** The npm package has one maintainer, `m4heshd`, Mahesh Bandara Wijerathna. It is a fork of `better-sqlite3`, whose npm package also has one maintainer. SQLite3MultipleCiphers, the encryption extension it bundles, has one maintainer, Ulrich Telle, who publishes its releases as `utelle`.
- **Provenance.** GitHub Actions published 13.0.3 on 7 August 2026 through npm trusted publishing. Its SLSA v1 provenance attestation names the workflow `.github/workflows/build-and-publish.yml` in `m4heshd/better-sqlite3-multiple-ciphers` at tag `v13.0.3`, commit `227825029b1bbf80917d5a26a37ac9c00bf5e0d3`. The lockfile records the tarball integrity `sha512-UYabM82r1J84TLWc/SszoHs6XopWpl/2HCg3Nui1JUaFXg/VLswzkPowYiRhK/4CftI8dgtikwyZQecMldrGxQ==`. This review read the attestation from the npm registry. It did not verify the attestation signature, because `npm audit signatures` could not download the registry keys in the reviewing session.
- **Version.** 13.0.3 is the only stable 13.x release. 13.0.4-beta.0 is a prerelease.
- **Major version change.** `better-sqlite3` 12.10.0 ran `prebuild-install || node-gyp rebuild --release` at install, which downloaded a prebuilt binary from a GitHub release. 13.0.3 builds against Node-API through `node-addon-api`, ships its prebuilt binaries inside the tarball, and ships its own type declarations. It declares `engines.node` as `>=22`, which the Node floor in root `package.json` satisfies. The switch removes `better-sqlite3`, `@types/better-sqlite3`, `bindings`, and `file-uri-to-path` from the lockfile. It adds `node-addon-api` 8.9.2, a header-only package from the Node.js project with no install script. `prebuild-install` and its dependencies stay, now reached only through the optional `keytar`.
- **Install and build behavior.** The package has no install, preinstall, or postinstall script and sets `"gypfile": false`. pnpm 11.28.0 and later honor that field and do not run the `node-gyp rebuild` that they otherwise run for a package containing `binding.gyp`, so the patch sets `"gypfile": true`. `strictDepBuilds` therefore needs the `allowBuilds` entry `better-sqlite3-multiple-ciphers: true`. That entry replaces `better-sqlite3: true`. The build runs `node lib/binding.js` to look for a prebuilt binary and `node -p "require('node-addon-api').include"` to find headers. node-gyp downloads the Node headers from nodejs.org and compiles `deps/sqlite3/sqlite3.c` and `src/better_sqlite3.cpp`. It needs Python 3, make, and a C++20 compiler. A build without pnpm's side-effects cache took about 1 minute 45 seconds on the reviewing host. The build also writes `build/Release/test_extension.node`, the package's test extension, which Stendar never loads. The release build removes it and the other build leftovers from release contents.
- **Bundled binaries.** The tarball ships eight prebuilt `.node` files under `prebuilds/`, for darwin, linux, linuxmusl, and win32 on x64 and arm64. `lib/binding.js` loads the matching file before it looks for a local build, and `binding.gyp` skips compilation when that file exists. Stendar cannot verify those binaries against the source, so the patch deletes them.
- **Patch.** `patches/better-sqlite3-multiple-ciphers@13.0.3.patch` applies through `patchedDependencies` in `pnpm-workspace.yaml`. It has three parts:
  1. It deletes the eight files under `prebuilds/`, so pnpm compiles the binding from the locked source and `lib/binding.js` loads `build/Release/better_sqlite3.node`.
  2. It changes `exports["."]` from `"./lib/index.js"` to `{ "types": "./index.d.ts", "default": "./lib/index.js" }`, because TypeScript with `moduleResolution: "bundler"` cannot find the shipped `index.d.ts` without the `types` condition. Node ignores that condition, so runtime resolution does not change. Upstream made the same change in 13.0.4-beta.0.
  3. It changes `"gypfile": false` to `"gypfile": true`. Without it, pnpm 11.28.0 and later skip the build without an error, and the package has no binding because part 1 deleted the prebuilt ones. This part was added on 4 November 2026. It changes only the build trigger, and a clean frozen install on the pinned pnpm still compiles the binding from the locked source.

  Reviewed patch SHA-256: `0b54ee9e9d01a9dd1474ebef9e50ac0ee9c21c3d29c692a555f2dc73d67053b3`

- **Bundled SQLite.** 13.0.3 bundles SQLite3MultipleCiphers 2.4.0 and SQLite 3.53.4. The newest upstream release, published in October 2026, is SQLite3MultipleCiphers 2.6.1, based on SQLite 3.54.0. A newer bundle needs a package upgrade and a new review.
