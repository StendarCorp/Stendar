---
title: CLI
description: The stendar command that the release tarball installs, from setup through financial controls and audit.
sidebar:
  order: 1
---

The release tarball installs the `stendar` command into `~/.local/bin`. It manages first enrollment, human login, scoped credentials, approval requests, provider connections, proposal decisions and financial controls, recovery codes, audit evidence, and the composed daemon.

It is not a public npm package or a stable public command API. [Quick start](/getting-started/) installs it.

```bash
stendar --help
stendar --version
```

## Enroll the first human

```bash
stendar setup
```

Setup starts the composed daemon and enrolls you through the descriptor it hands that daemon. No other path admits the first enrollment.

While a daemon already runs, setup reads no passphrase. It reports `Already initialized.` for an installation that is set up. Otherwise it refuses with `daemon_running` and exit `2` and tells you to run `stendar daemon stop`, then `stendar setup`.

Each time setup starts the daemon, it asks for an unlock passphrase twice, or, with `--automation`, reads it from `--unlock-secret-fd <fd>`, and records encrypted-file custody in the installation's configuration. The unlock passphrase decrypts the stored secrets each time the daemon starts. It is not your login passphrase and proves nothing about you.

Setup warns about a weak passphrase and refuses a login passphrase equal to the unlock passphrase:

- An unlock passphrase shorter than fifteen characters or on the common-password list produces an unlock passphrase strength warning. On a terminal, setup asks whether to use it anyway. Non-interactive setup keeps it only with `--accept-unlock-passphrase` and `--automation`.
- A login passphrase shorter than fifteen characters or on the common-password list produces a login passphrase strength warning. On a terminal, setup asks whether to use it anyway. Non-interactive setup keeps it only with `--accept-login-passphrase`.
- Setup refuses a login passphrase equal to the unlock passphrase before it sends the login passphrase. On a first setup it asks for the login passphrase before it starts the daemon, so that refusal leaves nothing behind.

For these answers and every other choice setup asks you to type, only what you type after the prompt appears counts.

Non-interactive setup needs `--unlock-secret-fd` and `--automation`. It verifies the installation trust record before sending the login passphrase. The ceremony can create eight single-use recovery codes and a global approval route. Recovery codes appear once.

Setup does this when it stops early or gets a signal:

- When setup stops after admission without enrolling, including after Ctrl-C, it cancels its enrollment attempt and stops the daemon it started, so the next run can start at once. It leaves that daemon running only when the daemon reports an enrollment that is pending, complete, or in recovery, and says so when a stop fails.
- A SIGINT, SIGTERM, or SIGHUP at any point from the start of the daemon setup started until enrollment completes also stops that daemon, including while setup waits for admission or reads the enrollment state after it.
- Once setup has sent the enrollment, a signal lets the enrollment finish and report, as [Answer a prompt at the terminal](#answer-a-prompt-at-the-terminal) describes.
- A setup process killed with SIGKILL leaves its attempt pending and its daemon running for up to ten minutes.

`stendar status` reports whether the daemon is reachable. Before enrollment it prints the enrollment state, writes `not enrolled` on stderr, and asks for no passphrase. After enrollment it asks for the login passphrase and also reports the clock state.

A command that needs a human session asks for your login passphrase, or reads it from `--secret-fd <fd>`, and logs in for that command. Sessions are bound to an in-memory client key and expire after ten minutes by default. A daemon restart invalidates them.

## Issue and revoke a credential

```bash
stendar credential issue --kind agent --name audit-reader --scope audit:read
stendar credential issue --kind agent --name audit-reader --scope audit:read --expires-in 30d
stendar credential list
stendar credential revoke <credential-id>
```

`--expires-in <duration>` is optional. The duration is a positive whole number followed by `m` for minutes, `h` for hours, or `d` for days. The CLI turns it into an expiry date when it sends the request. For any other value, the CLI exits `2` with `INVALID_DURATION` and creates no request. Without `--expires-in`, the runtime sets the expiry to the time it creates the request plus 90 days. The request stores that date, the approver sees it in the decision prompt, and the issued credential expires on exactly that date. The 90 days count from the request, not from approval. A credential approved a day after its request expires 89 days after issue. A request that no one decides within 24 hours expires. The runtime refuses to issue a credential that expires more than 365 days after issue.

Credential issuance creates a control-change request and asks the assigned human to decide it. If no route exists, the command reports the pending request. Configure the route and decide the request:

```bash
stendar routes set global --primary self
stendar requests list
stendar requests show <request-id>
stendar requests receipt <request-id>
stendar requests decide <request-id> --accept
```

`stendar requests receipt <request-id>` prints the exact credential that an accepted credential request issued, as `{"kind": "issued", "credentialId"}`. It prints `{"kind": "pending"}` while the request can still be decided, and `{"kind": "not-issued", "state"}` for a decided request that issued no credential: one that was rejected, withdrawn or expired, or an accepted request of another kind. Only the human who made the request or the human it is assigned to gets an answer. Anyone else gets `{"kind": "unknown"}`, and the command exits `2`.

An agent can also create credential, scope, route management, and policy requests, so `requests decide --accept` prints the proposed terms on stderr before it accepts. The terms depend on the kind of request:

- A credential issuance shows the principal kind, the name, each scope, and the expiry.
- A credential scope change shows the credential ID and every scope the credential keeps.
- A route management change shows whether it grants or revokes route management, and for which human.
- A policy change shows each rule with its result or limit and its match.
- A request from another human for emergency authority shows the capability, the scope, and the human the grant goes to. It shows the scope ID and the human's ID in full, never shortened. It breaks each row of these terms that is wider than the terminal into rows narrower than it. When the terminal is too small to show these terms with the prompt on one screen, the command says so, exits `2` with `requests-decide-declined`, and leaves the request undecided.

Names and IDs from the request appear in quotes, with every character outside printable ASCII escaped, and each of those rows fits in 80 columns. A long account, instrument, or effect type list shows its first eight values and a count of the rest. When a list is shortened, it names the `stendar requests show` command that prints every value.

For a policy change, the command shows more. Next to the prompt come a summary of every rule, with its result or limit, how many effect types, accounts, and instruments it matches, and its sides and execution postures. Then the command lists the rules that allow and names the largest per-action limit among them. The default decision and the rule count come last. The command says that the policy replaces the current policy and all of its rules.

When the summary and the rows after it do not fit on one screen, the command shows the summary one screen at a time and names the rules each screen shows. Press Enter to see the next rules. Anything else, including `yes`, leaves the request undecided. The last screen ends with the rules that allow, the largest limit, the default decision, and the rule count, above the prompt. A screen is the terminal's size, up to 80 columns and 24 rows. When the terminal reports no usable size, the command uses 80 columns and 24 rows. It chooses the screens for the terminal's size when it shows the first one.

At a terminal, the command then asks you to type `yes`, and anything else leaves the request undecided. Only what you type after the prompt appears counts. `--reject` needs no terminal. `stendar requests show <request-id>` prints the full request as JSON.

The command leaves the request undecided in these cases:

- When a terminal is too small to show one rule's summary with the prompt, or the last rule with the rows that end the summary, the command says that the terminal is too small. It exits `2` with `requests-decide-declined` and leaves the request undecided. It does the same when a policy with no rules cannot show its default decision, rule count, and replacement notice above the prompt.
- When a later screen no longer fits the terminal when it is shown, the command says that the terminal is too small, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- For every kind of request, the terms, the prompt, and the phrase you type must fit on one screen together. When they do not, the command shows no terms, says that the terminal is too small, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- The command uses the terminal's size when it shows the terms or a screen of a policy change, watches for resizes until you answer, and checks the size once more after you answer. For a policy change, the rows it checks are the rule summary, the rows that end it, and the prompt. When a resize that the command sees leaves any of those rows unable to fit, it does not accept the `yes` or the Enter, even when the terminal is later resized back, and it shows no later screen. It says that the terminal is too small, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- When typed input keeps arriving for a full second, with no pause of 50 milliseconds, while the command gets ready to show a screen of terms or the prompt, it shows neither, says that typed input kept arriving, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- Without a terminal, the command shows no terms, exits `2` with `requests-decide-declined`, and leaves the request undecided, as it does for a capability controls change. A standing authorization declines the same way but prints `command-failed` with `STANDING_AUTHORIZATION_DECLINED`.
- Stderr must be a terminal too. When it is piped or redirected, as with `2>&1 | tee accept.log` or `2>/dev/null`, the command shows no terms, as it does for a capability controls change. It says that the terms are shown only on a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- When you are not the human it is assigned to, the command shows no terms, exits `2` with `requests-decide-declined`, and leaves the request undecided.
- The command never accepts a request of a kind whose terms it cannot show. It says so, exits `2` with `requests-decide-declined`, and leaves the request undecided.

A create request that the runtime refuses prints the rejection as the `result` of the JSON envelope `{"requestId", "result"}` and exits `2`. Every curated command that exits non-zero prints that envelope. A successful command prints its result alone. When a name, scope, or document field looks like a credential, key, or recovery code, the rejection lists each flagged field in `fieldIssues` with the code `SECRET_MATERIAL_SHAPED`, and stderr names the field, such as `proposal.displayName`, without repeating its value.

When the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT` to a change it may already have started, the command prints `outcome-unknown` with the code, the operation ID and its idempotency key, or `null` when it has none, and exits `6`. When the connection to the daemon is lost after Stendar sent the change, the command reports it the same way with the code `CONNECTION_LOST`. The change may still complete. When the connection fails before Stendar sent the request, the command exits `4` and stderr says that the request was not sent, so it changed nothing. When Stendar cannot look up the operation before it sends the request, stderr says the same, and the command exits `4` when the connection failed and `3` otherwise. `stendar invoke` reports this way for any operation whose description does not name a read state effect.

Check the change with the command's own list or show command that stderr names, such as `stendar emergency list`. Do not run the command again while the change may still complete: a second run can make the change twice. When the operation keeps an idempotency record, stderr also names `stendar operation-recover` with its key. An answer of `record-unknown` there does not show that the change failed.

Some commands name their own check or carry an ID:

- When the lost answer belongs to a change that creates a request, as in `stendar policy request`, stderr names `stendar requests list`, and you accept or reject the request it shows there with `stendar requests decide`. A list without the request does not show that the change failed, because Stendar cannot yet show that a lost request never arrived.
- `stendar exchange propose` names `stendar actions list` the same way, and `stendar connections add coinbase` names `stendar connections requests`. A plan makes at most one action, so for `stendar exchange propose` stderr warns instead against storing a new plan for the same trade while the proposal may still complete.
- `stendar requests decide`, `stendar connections fulfill` and `stendar connections decline` carry the request ID they acted on in `requestId`, and stderr names it.
- `stendar recover` carries its attempt ID and names `stendar recover --receipt` as the check when it kept the client key.
- `stendar connections add coinbase` carries the enrollment request ID it created in `requestId` when a later step loses its answer, and stderr names `stendar connections fulfill <request-id>` to finish it.

Stderr says to run the command again only when a second run cannot make the change twice: `stendar audit export`, `stendar recovery-codes replace` and `invalidate`, `stendar emergency self-stop`, `stendar recover` with the same recovery code, and `stendar setup`, which answers `Already initialized` when the enrollment completed. `stendar exchange plan` is not run again: a stored plan stays inert and moves no money, and running the command again stores another plan, so propose only a plan ID and digest that a command printed.

When the lost answer belongs to accepting a request the command created itself, as in `stendar credential issue`, `stendar emergency authority` or `stendar standing-authorizations request`, the result also carries `requestId`. Do not run that command again: it would create a second request, and accepting both makes the change twice.

Check the request with `stendar requests show <request-id>`, and if it is still pending, accept it with `stendar requests decide <request-id> --accept`. The first accept can still complete for up to 2 minutes, while the request's decision challenge lives, and a request is accepted at most once.

When the lost answer belonged to the accept of a credential request, in `stendar credential issue` or `stendar requests decide --accept`, the credential's secret was not printed. Stderr names `stendar requests receipt <request-id>`, which prints the exact credential ID to revoke with `stendar credential revoke <credential-id>`. While the receipt says `pending`, revoke nothing. A lost answer from an earlier step, such as the routing retry in `stendar requests decide --accept`, or from the accept of a request that issues no credential, names only the request check.

`stendar mcp setup`, `stendar messaging telegram connect`, `stendar messaging telegram decisions`, `stendar messaging telegram token replace` and `stendar messaging telegram disconnect` report a lost answer the same way, and the last two keep their `replace-unconfirmed` and `disconnect-unconfirmed` results; the [MCP](/guides/mcp/) and [Telegram decisions](/guides/telegram-decisions/) guides give their checks.

`stendar relay enable`, `stendar relay disable`, `stendar relay pair`, `stendar relay devices rename`, `stendar relay devices revoke` and `stendar relay devices decisions` report a lost answer the same way and name `stendar relay status` as the check, as [Approve from your phone](/guides/paired-phones/) describes.

A command can fail at a later step after an earlier step changed state. Then a failed lookup or an unsent request says that this step changed nothing, not the whole command. When the earlier step made a request or a credential, as when `stendar credential issue` created its request and then could not accept it, stderr says that the change stays in place and names its check, and `command-failed` carries the request's `requestId`. Do not run that command again, because the earlier change is already made.

The issued secret appears once, on stderr when stderr is a terminal or on the descriptor that `--output-fd <fd>` names. `credential issue` and `requests decide --accept` both accept `--output-fd`. When stderr is not a terminal and no `--output-fd` is given, both commands exit `2` before the request is created or decided. An `--output-fd` that is not open for writing also exits `2` before anything changes. `requests decide --accept` also needs stderr on a terminal to show the terms, so `--output-fd` does not let it accept with stderr redirected. If the secret cannot be shown after acceptance, the command exits `3` and prints the credential ID and `stendar credential revoke <credential-id>`. Revoke it and issue a new credential. JSON output and audit records contain the credential ID, not the secret.

## Connect an AI client

```bash
stendar mcp setup <client>
stendar mcp remote add <name>
stendar mcp remote list
stendar mcp remote rotate <name>
stendar mcp remote revoke <name>
```

`stendar mcp setup` connects an AI client that starts `stendar-mcp-stdio` on this machine. `stendar mcp remote` gives an agent that runs elsewhere a credential and a token for `stendar-mcp-http`, and `--service` writes a service file that runs the server. On a system install, run it with `sudo` and `--for-user <account>`. The [MCP guide](/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere) describes both, and the [remote agents guide](/guides/remote-agents/) walks through the tunnel.

## Connect a provider account

```bash
stendar connections add coinbase --label "Coinbase main"
stendar connections requests
stendar connections fulfill <requestId>
stendar connections decline <requestId>
stendar connections list
stendar connections show <connectionId>
stendar connections refresh <connectionId>
stendar connections disconnect <connectionId>
stendar books balances --connection <connectionId>
```

`stendar connections add coinbase` connects a Coinbase account in one interaction. `requests`, `fulfill`, and `decline` answer an agent's enrollment request. `list`, `show`, `refresh`, and `disconnect` manage the connections you have. `stendar books balances` lists the balances that observations publish. Each command needs a human login and accepts `--secret-fd <fd>` for the login passphrase. The key comes from the terminal prompt, stdin, or `--key-fd <fd>`, never from a flag or an environment variable.

[Connections](/guides/connections/) explains requests, claims, observation, health, and disconnection. [Connect Coinbase](/guides/coinbase/) explains the key Stendar accepts, the warnings, and the settlement asset.

The retired local connector and setup commands exit `2`. The connector commands and the setup credential-requests command point at `stendar connections`, the setup status command points at `stendar status`, and the setup secret-store commands report only that they were retired.

## Financial controls

Eight command groups decide agent proposals and manage the controls around them. Each group lists its commands with `--help`.

```bash
stendar proposals --help
stendar actions --help
stendar restart-hold --help
stendar standing-authorizations --help
stendar policy --help
stendar emergency --help
stendar approval-settings --help
stendar books --help
```

See [Financial controls](/guides/financial-controls/) for each command and what it does. To decide several waiting proposals after one login, run `stendar proposals review`, which [Decide several proposals at once](/guides/financial-controls/#decide-several-proposals-at-once) describes.

## Manage recovery codes

```bash
stendar recovery-codes replace
stendar recovery-codes invalidate
stendar recover
```

Replacing the set invalidates every prior recovery code. Authenticator recovery consumes one valid code, replaces the named login passphrase authenticator, and invalidates outstanding sessions. `stendar recover` asks for the replacement login passphrase twice at the terminal, or, with `--automation`, reads it once from `--replacement-fd <fd>`.

## Read and export audit evidence

```bash
stendar audit read --limit 10 --cursor <cursor>
stendar audit verify
stendar audit export
```

`stendar audit read` reads one page of audit records. `--limit` accepts 1 to 50 and defaults to 50. Any other limit exits `2` before the command connects. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the caller that received it and expires after ten minutes.

The export command writes a derived JSONL file and a signed evidence manifest. The local audit chain remains authoritative.

## Look up a disclosure failure

When the runtime refuses to return an operation's output, `stendar invoke` and `stendar query` print `Disclosure failed. Run: stendar diagnostics show <reference>` on stderr and exit `2`. The stdout envelope holds the `DISCLOSURE_FAILED` result and its `diagnosticReference`, without the refused record.

```bash
stendar diagnostics show <reference>
stendar diagnostics clear
```

`stendar diagnostics show` reads the local diagnostics file and prints the entry for that reference: the operation, its contract version, the disclosure profile, the output schema digest, the failure phase, and the output field paths that held secret material. An entry never contains the refused value. A path keeps only field names that the operation's output contract declares. Any other key, such as an account ID or a file path used as a key, appears as `[redacted]`, and so does a declared name that looks like a secret or exceeds 128 characters. An unknown reference exits `2`. When no readable entry has the reference and some entry in the file cannot be read, the command says so and exits `3`, because the entry may be the unreadable one. The file keeps the newest 1,000 entries. `stendar diagnostics clear` deletes it.

The daemon writes these entries to `diagnostics.v1.jsonl` in the state directory, readable only by your OS account, and also writes each entry to its stderr log. A failed write to the file does not change the result the client receives.

## Operate the daemon

```bash
stendar daemon start
stendar daemon status
stendar doctor
stendar daemon stop
```

`stendar daemon start` refuses an installation that setup has not enrolled. It exits `2` with `not_set_up`, tells you to run `stendar setup`, and reads no passphrase. It refuses the same way when the enrollment record `enrollment-receipt.json` in the config directory cannot be read or holds no completed enrollment receipt. For a record that cannot be read, it names the file's path and tells you to repair or remove it first.

Otherwise it asks for the unlock passphrase without echo at the `Unlock passphrase: ` prompt, or, with `--automation`, reads it from `--unlock-secret-fd <fd>`. Without a terminal and without that descriptor, it exits `2` with `terminal-required` and starts nothing. The CLI hands the unlock passphrase to the daemon on an inherited file descriptor. No argument, environment variable, or log line carries it.

The command watches the daemon it starts. A daemon that exits before it becomes reachable is reported at once. A wrong unlock passphrase reports `unlock passphrase rejected` and exits `2`. Any other failed start exits `3` and names a typed reason, such as `custody_unavailable`, `installation_occupied`, or `readiness_timeout`. Run `stendar doctor` to see the reason's next step.

When the start lock in the state directory cannot be taken, `stendar daemon start` and `stendar daemon stop` exit `3` with `start_lock_unavailable`, start nothing, and send no signal. The message names the lock file or the error code, such as `(EPERM)`. Doctor records nothing for it. Keep the state directory on a Linux file system that supports hard links, and remove a lock file that holds no valid process ID only after you confirm that no daemon start is running.

When the start lock cannot be removed after the command's work, `stendar daemon start` and `stendar daemon stop` exit `3` with `start_lock_release_failed`, and `stendar setup` exits `4`. The message names the error code, such as `(EIO)`, and tells you to run `stendar daemon status`, because this result replaces the command's own result and a daemon may have started or stopped. The next setup, start, or stop reclaims the lock after this command exits.

When setup finds the installation already enrolled, it rewrites a record that is missing, cannot be read, or holds no completed receipt or human ID before it reports `Already initialized.`. When setup starts the daemon, the daemon reports the human ID before it confirms its clock. The rewrite keeps every field that still parses, except a receipt that names a different human than the daemon reports, which it replaces. After that, `stendar daemon start` and the commands that log in work again.

When the daemon was already running, setup cannot learn the human ID. It keeps the human ID the record holds. When it rewrites the record with that ID, it says the human ID is unverified, and when the record holds none, it says so. Either way it says to run `stendar daemon stop`, then `stendar setup` again, so that setup takes the human ID from the daemon it starts. A human ID longer than 128 characters or with a control character counts as none, because the daemon refuses it, and setup drops it from the record.

Until setup takes the human ID from a daemon it starts, with no human ID, `stendar status`, the curated commands that log in, and every client-protocol command run with `--login` exit `2` with `enrolled human unavailable` before they read a passphrase, and `stendar doctor` exits `5` with its `login_refused` part. An unverified human ID that names another human makes those logins fail as rejected authentication. A record rebuilt after it was missing holds no attempt ID, so `stendar setup --receipt` reports that an enrollment attempt identifier is required. When setup cannot write the record, for example because it is a directory, setup exits `2` with `enrollment_record_unwritable`, names the path and, when there is one, the error code, and leaves the enrolled daemon running.

The launcher records the process ID, the Linux `/proc` start ticks, the host boot ID, and how the daemon last ended. `stendar daemon status` reports the run state from that record and a liveness check, such as `stopped`, `exited_unexpectedly`, or `not_started_since_restart` after a reboot. No command deletes the record. Detached start and enrollment refuse platforms other than Linux or WSL before spawn. They also fail closed when those ticks are missing. Stop sends no signal when the recorded process is gone or its process ID now has different start ticks. It then reports `not-running`, exits `0`, and keeps the record, so status still shows the crash. The daemon uses owner-restricted local IPC and installation-authenticated TLS. These controls do not protect against malicious code running as the installation owner.

On the [system service](/getting-started/installation/#a-headless-linux-server), run these commands with `sudo`. `sudo stendar daemon start` starts `stendar.service` and reads no secret, and it refuses `--unlock-secret-fd`. A service set up for a passphrase at each start then waits locked. `sudo stendar daemon unlock` reads the unlock passphrase from the terminal only, restarts the service with it, and reports `system-unlocked`, or `system-unlock-failed` when the service did not become ready, in which case the service is locked again. It refuses on a service that starts unattended. `stendar daemon status` reports the unit state and `locked`.

## Answer a prompt at the terminal

These rules hold for every prompt that asks you to accept terms, confirm an account or the AI client marker, make a setup choice, or choose the Coinbase settlement asset.

- Before it shows the terms and the prompt, the command discards anything typed ahead and waits until typing stops for 50 milliseconds. When the terminal showed that input on the row where the prompt starts, the command clears the row first. When typed input keeps arriving for a full second without that pause, it shows neither, says `Typed input kept arriving at the prompt, so none of it was taken as the answer.`, and exits `2`. Each command's own section names the result it prints.
- The command also discards anything that reaches the terminal as the prompt appears. Only what you type after the prompt appears counts. A key pressed at the very instant the prompt appears may be discarded, or may still count. When the command pauses right after it writes the prompt, it also discards what you type during the pause. The prompt shows none of it and keeps waiting, so type the answer again.
- Your typing shows on the prompt line up to the length of the longest expected answer, such as `yes`, `enable` or `decline`. Backspace erases the last character. The command declines an answer that holds a character it did not show, such as a tab or a character past that length. It also declines once Backspace cannot be redrawn, which happens after the terminal width changed while you typed, or when the prompt row and the longest answer would reach the last column. Either way it says `Stendar did not show every character you typed, so it did not take the answer. Type only the answer shown in the prompt.`, and it discards the typing that follows under the last rule in this list. Passphrases and keys never show. After your answer or a decline, the next output starts on its own line. At every one of these prompts, Ctrl-C or Ctrl-D declines, the command discards the typing that follows in the same way as a refused answer, and it exits `2`.
- The terms, the prompt, and the row your answer is typed onto must fit on the terminal. When you answer, the command reads the terminal size again. It declines when the terms no longer fit, or when the terminal sent a resize signal while the prompt waited, even when the size looks the same, because a shrink and a restore can arrive as one signal.
- A paged prompt shows the next page when you press Enter and stops when you type `no`.
- Ctrl-C declines even when it reaches the terminal as the prompt appears, and the command then exits by itself. When a command receives `SIGINT`, `SIGTERM` or `SIGHUP`, including while a prompt waits, it puts the terminal back in the mode it had before the prompt, releases the locks it holds, and then exits with status `130`, `143` or `129`. A second signal while it cleans up does not cut the cleanup short. A cleanup that is still running five seconds after the first signal ends there: the command exits with the same status without finishing it, so a daemon that setup started can keep running. `SIGKILL` still ends it at once.
- Once a command has sent a change to the daemon, such as a create, an accept, or setup's enrollment, a signal does not cut it off from the answer. The command says that it is waiting for the daemon's answer and that a second signal stops it now. It then waits for the answer, prints its result, and exits with `130`, `143` or `129`. It sends no further change after the signal. A prompt that is open or opens after the signal declines, and a wait for something outside the command, such as a Telegram start or a phone pairing, ends. When no answer arrives within five seconds of the signal, or a second signal arrives before the answer, the command prints that the change may still complete and how to check it, then exits with the same status. When the answer arrived but the command has not finished five seconds after the signal, it prints the results it already has, says that the change may have taken effect and how to check it, and exits with the same status. Either report names the last change the command sent, one time, with the check for the step it was at, such as the request the command created or the credential it was issued and how to revoke it.
- When an answer passes the prompt's byte limit, the command keeps reading until you press Enter and typing then stops for 50 milliseconds, for at most one second after Enter. It discards all of that input and then declines, so none of it reaches your shell. When typing keeps arriving for that whole second, it says `Typed input kept arriving at the prompt, so none of it was taken as the answer.`, and what arrives after that second goes to your shell.
- A prompt that read your answer and then refused it does the same. It discards typing until it stops for 50 milliseconds, for at most one second, before it says why, so none of it reaches your shell. It says `Typed input kept arriving at the prompt, so none of it was taken as the answer.` when typing keeps arriving for that whole second. When that input holds Ctrl-C, a prompt that asks you to accept terms or confirm an account declines with its own message. The private key prompt and a new passphrase that is not valid UTF-8 say `The secret input was cancelled.`. Every other prompt says `The answer was cancelled, so nothing was taken.`, including the step that finds two passphrase entries do not match. After a decline at any other prompt, input that keeps arriving goes to your shell once the command exits.
- The refusals that work that way include an answer a terms prompt does not accept, an answer the prompt did not show in full, a terms screen that no longer fits once you answer, a setup choice it does not offer, an install profile change you decline or that setup cannot record, a passphrase strength warning you decline, a login confirmation phrase that does not match, two passphrase entries that do not match, a new passphrase that is not valid UTF-8, an unlock passphrase that matches the login passphrase, a private key longer than 8,192 bytes or whose first line is not its BEGIN line, a key name left blank, a settlement asset that is not `USD`, `USDC`, or `detect`, and the three blank answers that end the settlement prompt.
- The Coinbase key name prompt is not one of these prompts. It reads a line with the terminal's own line editing, so the terminal echoes what you type however long it is, input typed before the prompt appeared counts as the answer, and Ctrl-C ends the command on `SIGINT` with status `130` and no message. The command still discards the typing that follows when it refuses three blank answers, and it still takes only a line you ended with Enter.

[Security](/guides/security/) and the repository's `SECURITY.md` list the terminal limits Stendar accepts for the alpha.

## Automation

Every command that logs you in reads the login passphrase at the terminal you opened. A login passphrase piped on standard input or passed with `--secret-fd <fd>` is refused with `terminal-required` and exit `2`, unless the command also carries `--automation`. `stendar doctor` reports that refusal as its `login_refused` part instead. Use `--automation` only for a script you wrote and run yourself. The flag is hidden from `--help`, and no refusal names it.

Every flag that reads a secret from a descriptor, such as `--secret-fd`, `--unlock-secret-fd`, or `--key-fd`, reads only a file, pipe, or socket. On Linux and macOS, that descriptor must also have been open when the command started. The flag refuses a terminal, a pipe the command can also write, and a descriptor other than standard input that names the command's own standard output or standard error. A mistaken descriptor fails at once instead of waiting for input that never comes.

When an environment variable shows that an AI agent such as Claude Code, Codex, Copilot, Gemini CLI, or Cline started the command, Stendar writes a notice line or asks for a typed confirmation before it reads the login passphrase or the unlock passphrase. Before you type a passphrase at the terminal, Stendar writes the notice line `An AI agent may have started this command. Type your passphrase only if you started it yourself.` above the passphrase prompt. A command writes the notice line once, before the first passphrase that you type at the terminal. Stendar then discards anything typed before the passphrase prompt appeared. It does the same before every later passphrase prompt at a marked terminal, including `Confirm login passphrase: ` and `Confirm unlock passphrase: `.

When `--automation` reads a passphrase from standard input or a descriptor, Stendar instead asks you to type `confirm` at the controlling terminal first. `--automation` does not skip that confirmation. A command that reads both passphrases from descriptors asks once. The notice line does not count as that confirmation, so a command that wrote it still asks before it reads a later passphrase from a descriptor. A command with no terminal that can confirm it is refused with `confirmation-required`, and a wrong confirmation is refused with `confirmation-mismatch`. An answer that the confirmation did not fully show is refused with the message that Stendar did not show every character you typed, and Ctrl-C or Ctrl-D cancels the confirmation. Neither refusal carries a code.

On native Windows, the console is the command's own standard input, so a command whose standard input is not the console refuses at once instead of waiting. The login and unlock passphrase prompts, the confirmation, and setup's choice prompts each give up with `terminal-timeout` when no answer ends with Enter within 120 seconds. Before they say so, they discard typing until it stops for 50 milliseconds, for at most one second, so an answer typed as the prompt gives up does not reach your shell. On a terminal that cannot switch to raw mode, which lets Stendar read each key as you press it, the login and unlock passphrase prompts and setup's choice prompts refuse with `terminal-required`. When the terminal itself cannot be read, they refuse with `terminal-unreadable`. Both exit `2`.

The confirmation and setup's choice prompts also need the prompt and the longest answer to fit on the terminal, and setup's choice prompts and the notice line need stderr on the terminal. When they do not fit, or a resize before you answer leaves them unable to fit, the command says that the terminal is too small and exits `2`. When stderr is piped or redirected, setup's choice prompts and the confirmation say that the prompt is shown only on a terminal and exit `2`. A command that would write the notice line says that the terms are shown only on a terminal and exits `2` before it asks for the passphrase. When typed input keeps arriving for a full second, with no pause of 50 milliseconds, before the terms, a choice prompt, the confirmation, or a passphrase prompt at a marked terminal appears, Stendar shows none of them, says that typed input kept arriving, and exits `2`.

Setup and `stendar daemon start` read the unlock passphrase under the same rule. `sudo stendar daemon unlock` has no descriptor option and refuses a piped passphrase. `--unlock-secret-fd <fd>` and setup's `--accept-unlock-passphrase` work only with `--automation`. Without it, either one is refused with `terminal-required` and exit `2`, and so is a start with neither a terminal nor `--unlock-secret-fd`. On native Windows, `--unlock-secret-fd 0` with standard input redirected from a file also needs `--automation`.

Never give the login passphrase, the unlock passphrase, or a key to an agent. When an agent asks for one, run the command yourself in a terminal you opened.

## Check the installation with doctor

```bash
stendar doctor
stendar doctor --secret-fd <fd>
```

`stendar doctor` reports each part of the installation that can stop work. It runs host checks that need no daemon, including the daemon's run state. When the daemon answers, it logs in as the enrolled human and adds the daemon's parts. The login passphrase comes from the terminal prompt. A login passphrase on `--secret-fd <fd>` or standard input needs `--automation`, as [Automation](#automation) describes. Doctor sends nothing anywhere, changes no product state apart from what every login writes, and never applies a fix.

Stdout carries the report as one JSON line, `{"kind":"doctor","parts":[...]}`. Each part has its `kind`, `state`, typed `cause`, and `needsAction`, and a part with a next step carries one `step`. A part can also carry `subjectId`, `subjectLabel`, `count`, and `ageSeconds`. Stderr carries one `<kind> <cause>: <step>` line for each part that needs action, without the step when the part has none, then `Review this report before you send it to anyone.` A report longer than 4,000 characters adds a line that suggests email to support@stendar.com instead of the contact form.

Doctor exits `0` only when it read the daemon's parts and no part needs action. Otherwise it exits `5` and prints the report as the `result` of the `{"requestId", "result"}` envelope. A daemon that is down always gives `5`, because doctor cannot read its parts.

[Troubleshooting](/guides/troubleshooting/) lists every cause with its next step, explains the run states, and describes how to share the report with support.

## Write a support bundle

```bash
stendar support-bundle <file>
stendar support-bundle <file> --secret-fd <fd>
```

`stendar support-bundle` writes one new owner-only file with the Stendar version, the platform, the doctor report without its remote token rows, the newest 200 daemon log lines after redaction, and the event types and times of the newest 50 audit records. It reads at most the oldest 5,000 audit records, so in a larger audit log those 50 are the last of the first 5,000, and stderr says so. It logs in the way doctor does, and it sends nothing.

A file that already exists is refused with exit `2` and left unchanged, and a file that cannot be created exits `3` with its error code. Stdout carries `{"kind":"support-bundle-written","file":...,"sentToStendar":false,"logLines":...,"auditRecords":...}`, where `logLines` is `null` when the daemon log could not be read and `auditRecords` is `null` when the command read no audit records. When Stendar cannot locate the installation, for example because a state directory override is relative or the recorded install profile cannot be read, the bundle reads neither the daemon log nor the audit records, and the file and stderr name the reason. On a system service install, only `sudo` can read the daemon log, and a file written under `sudo` belongs to root. Stderr says what the file holds and that Stendar sent nothing. You choose whether to email the file to support@stendar.com.
