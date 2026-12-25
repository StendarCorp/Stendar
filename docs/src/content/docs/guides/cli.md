---
title: CLI commands
description: The stendar command that the release tarball installs, from setup through financial controls, audit, prompts, and lost answers.
sidebar:
  order: 1
---

This page lists what the `stendar` command does, from setup to the audit log, and how it behaves at a prompt or when an answer is lost. You need Stendar installed. Follow the [quick start](/getting-started/) to install it. A user install links the command into `~/.local/bin`. A system install links it into `/usr/local/bin`.

Use `--help` with any command to see its options. A mistyped option or command prints `error: unknown option.` or `error: unknown command.`, the closest name the command accepts when one is close, and the `--help` command that lists the rest. The error never repeats what you typed, so a value written after `=` stays off the screen. Replace values in angle brackets with your own values before running example commands.

```bash
stendar --help
stendar --version
```

## How results print

A command prints its result on stdout and its messages to you on stderr. When stdout is a terminal, the result shows one field per line, as `name: value`. A field that holds a list or an object shows its entries under its name, one level deeper, and each list entry starts with `-`. An empty list shows as `[]`, an empty object as `{}`, and empty text as `""`. Field names, codes, and values keep the spelling of the JSON form. A name or a text value made of printable ASCII with no space, quote, or backslash shows as it is, unless it is spelled like a JSON number, `true`, `false`, or `null`, or starts with `[` or `{`. Any other name or text value shows in double quotes, with JSON escapes for line breaks, quotes, backslashes, and every character outside printable ASCII. So a value cannot add a line, move the cursor, or change the terminal, and quotes show where a text value with spaces starts and ends. Past 32 levels of nesting, the entry says to run the command with `--json`.

```text
kind:         daemon-status
runState:     running
bootIdentity: known
```

When stdout is a pipe or a file, or when you pass `--json`, each result is one JSON line, as an agent or a script reads it. An agent or a script that parses a result passes `--json`, because some agent tools run commands in a terminal. The guides write results in that JSON form. At a terminal, `{"kind":"paired","channelId":"mch_..."}` shows as a `kind` line that says `paired` and a `channelId` line. `stendar evidence verify` prints its report as indented JSON in every case.

```bash
stendar daemon status --json
```

## Enroll the first human

```bash
stendar setup
```

Setup starts the composed daemon and enrolls you through the descriptor it hands that daemon. No other path admits the first enrollment.

While a daemon already runs, setup reads no passphrase. It reports `Already initialized.` for an installation that is set up. Otherwise it refuses with `daemon_running` and exit `2` and tells you to run `stendar daemon stop`, then `stendar setup`.

Each time setup starts the daemon, it asks for an unlock passphrase twice. With `--automation`, it reads the passphrase from `--unlock-secret-fd <fd>` instead. It records encrypted-file custody in the installation's configuration. The unlock passphrase decrypts the stored secrets each time the daemon starts. It is not your login passphrase and proves nothing about you.

Setup refuses a login passphrase equal to the unlock passphrase before it sends the login passphrase. On a first setup it asks for the login passphrase before it starts the daemon, so that refusal leaves nothing behind.

Every setup choice follows [Answer a prompt at the terminal](#answer-a-prompt-at-the-terminal).

Non-interactive setup needs `--unlock-secret-fd` and `--automation`. It verifies the installation trust record before sending the login passphrase. The ceremony can create eight single-use recovery codes and a global approval route. Recovery codes appear once.

When the enrollment completes but its answer is lost, setup reads the enrollment receipt and records the enrollment. If setup created recovery codes, they were only in the lost answer, so setup shows none and does not report success. It still finishes the steps that follow an enrollment, such as starting the system service after `sudo stendar setup --system`, then exits `2` with `recovery_codes_not_shown` and names `stendar recovery-codes replace`. That command logs in and shows a new set, which replaces the set nobody saw. When setup cannot write the enrollment record, it uses the failure code `enrollment_record_unwritable` instead and also names the record and how to repair it. If one of the steps after the enrollment fails, setup reports that failure instead, and stderr still says that the codes were never shown and names the replace command.

Setup does this when it stops early or gets a signal:

- When setup stops after admission without enrolling, including after Ctrl-C, it cancels its enrollment attempt and stops the daemon it started, so the next run can start at once. It leaves that daemon running only when the daemon reports an enrollment that is pending, complete, or in recovery, and says so when a stop fails.
- A SIGINT, SIGTERM, or SIGHUP at any point from the start of the daemon setup started until enrollment completes also stops that daemon. That includes while setup waits for admission or reads the enrollment state after it.
- Once setup has sent the enrollment, a signal lets the enrollment finish and report, as [Signals](#signals) describes.
- A setup process killed with SIGKILL leaves its attempt pending and its daemon running for up to ten minutes.

`stendar status` reports whether the daemon is reachable. Before enrollment it prints the enrollment state, writes `not enrolled` on stderr, and asks for no passphrase. After enrollment it asks for the login passphrase and also reports the clock state.

A command that needs a human session asks for your login passphrase, or reads it from `--secret-fd <fd>`, and logs in for that command. Sessions are bound to an in-memory client key and expire after ten minutes by default. A daemon restart invalidates them.

The member who finishes setup becomes the installation's owner, and only the owner can grant authority. When doctor reports `owner_unresolved`, the member who should own the installation runs:

```bash
stendar owner select --code-fd 3
```

Open descriptor 3 on a file that holds one of your unused recovery codes, for example with `3< recovery-code.txt` in a POSIX shell. The command logs in with that member's passphrase, uses up that recovery code, and records them as the owner. Add `--member <id>` when the installation has more than one member.

A member with no unused recovery codes runs `stendar owner select --state-proof` instead, as the operating-system account that runs Stendar. While ownership is unresolved, the daemon writes a one-time selection proof to `owner-selection-proof` in its state directory, readable only by that account, and the command reads it from there. It never prints the proof. The daemon writes the proof when it starts or when `stendar doctor` runs, removes it once it's used, and removes it again once ownership resolves.

A member who is inactive or has no login passphrase can't log in, so the command fails at login before it selects anyone. It refuses with `owner-already-recorded` once an owner exists, `not-eligible` for a member outside the default workspace, `wrong-code` for a code that isn't one of the member's unused codes, `no-recovery-codes` for a member who has none, `recovery-codes-exist` for a selection proof from a member who still has unused codes, `wrong-proof` for a proof that isn't the one the daemon wrote, `admission-limited` after too many attempts in the last hour, `not-approvals-administrator` for a member other than the one who manages approval routes, `approvals-administrator-not-eligible` when the member who manages approval routes can't be selected, `approvals-administrator-missing` when no active member holds the right to manage approval routes, `approvals-administrator-split` when that right and the active approval routes name different members, and `caller` when the request didn't come from the session that logged in.

After a selection, this client logs in as the new owner by default. If the client can't save that login, the owner is still recorded: the result's `clientLogin` says why it wasn't saved, and running `stendar daemon stop`, then `stendar setup` again, stores the owner as this client's login. [Installation owner](/guides/troubleshooting/#installation-owner) explains when an installation has no owner.

## Issue and revoke a credential

```bash
stendar credential issue --kind agent --name audit-reader --scope audit:read
stendar credential issue --kind agent --name audit-reader --scope audit:read --expires-in 30d
stendar credential list
stendar credential revoke <credential-id>
```

`--expires-in <duration>` is optional. The duration is a positive whole number followed by `m` for minutes, `h` for hours, or `d` for days. The CLI turns it into an expiry date when it sends the request. For any other value, the CLI exits `2` with `INVALID_DURATION` and creates no request.

Without `--expires-in`, the runtime sets the expiry to the time it creates the request plus 90 days:

- The request stores that date, the approver sees it in the decision prompt, and the issued credential expires on exactly that date.
- The 90 days count from the request, not from approval. A credential approved a day after its request expires 89 days after issue.
- A request that no one decides within 24 hours expires.
- The runtime refuses to issue a credential that expires more than 365 days after issue.

Stendar never refuses a second credential with the same terms, so it names the twins instead. When an active credential already has the kind, name, scopes and OS account asked for, or another pending request asks for one, `stendar credential issue` names each of them on stderr before it creates the request, says that accepting issues another credential with those terms, and then creates and accepts it. `stendar requests decide <id> --accept` names them above the prompt.

Credential issuance creates a control-change request and asks the assigned human to decide it. If no route exists, the command reports the pending request. Configure the route and decide the request:

```bash
stendar routes set global --primary self
stendar requests list
stendar requests show <request-id>
stendar requests receipt <request-id>
stendar requests decide <request-id> --accept
```

`stendar requests receipt <request-id>` prints the exact credential that an accepted credential request issued, as `{"kind": "issued", "credentialId"}`. It prints `{"kind": "pending"}` while the request can still be decided. It prints `{"kind": "not-issued", "state"}` for a decided request that issued no credential, such as one that was rejected, withdrawn or expired, or an accepted request of another kind. Only the human who made the request or the human it is assigned to gets an answer. Anyone else gets `{"kind": "unknown"}`, and the command exits `2`.

The issued secret appears once, on stderr when stderr is a terminal or on the descriptor that `--output-fd <fd>` names. `credential issue` and `requests decide --accept` both accept `--output-fd`. Stderr names the credential ID and says that Stendar shows the secret only this once and keeps only its SHA-256 digest. On a terminal that line comes just before the secret. With `--output-fd`, the descriptor receives the secret alone, and the line on stderr, written once the descriptor has it, names the descriptor.

- When stderr is not a terminal and no `--output-fd` is given, both commands exit `2` before the request is created or decided.
- An `--output-fd` that is not open for writing also exits `2` before anything changes.
- An `--output-fd` of `1` or `2`, or a descriptor open on the same file, pipe, or terminal as stdout or stderr, exits `2` before anything changes, because the command prints its result and messages there.
- `requests decide --accept` also needs stderr on a terminal to show the terms, so `--output-fd` does not let it accept with stderr redirected.
- If the secret cannot be shown after acceptance, or the daemon's answer names another credential, the command exits `3` and prints the credential ID and `stendar credential revoke <credential-id>`. Revoke it and issue a new credential.

Command results and audit records contain the credential ID, not the secret.

### Turn card approvals on or off

```bash
stendar credential card-approvals <credential-id> --on
stendar credential card-approvals <credential-id> --on --cap 100 --for 8h
stendar credential card-approvals <credential-id> --off
```

The command changes whether an approval card in the agent's app can decide for one agent credential. Give exactly one of `--on` and `--off`. `--cap <amount>` and `--for <duration>` go only with `--on`. `--for` takes the same durations as `--expires-in`, up to `365d`. Before the setting turns on, the command prints a warning that says what the credential's holder could approve and until when. It prints `{"kind": "set"}` with the new setting and exits `0`. `--off` works for any unrevoked, unexpired credential, with or without the card scope, and whatever the daemon's clock says. The command reads only that credential's setting from the daemon, so it works however many agent credentials the daemon lists. When card approvals are already off, `--off` prints the stored setting with no new version. `--on` for a credential without the card scope gets `not_eligible`. A revoked, expired, or unknown credential gets `unknown_credential`, and a change made by another command in between gets `version_conflict`. While the daemon's clock is not trusted, `--on` reads `clock_uncertain` and says when to run it again. Each of these exits `2` and changes nothing. [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) explains the setting.

`stendar credential list` adds `cardApprovals` to each unrevoked credential, except an expired credential that holds the card scope. Its `state` is `not_eligible` for a credential without the card scope. Otherwise `state` is `on`, `off`, `ended`, or `unknown`, and `approvals` and `version` hold the stored setting. `approvals` is either `{"kind": "off"}`, or `on` with the agent's `cap` and its `endsAt` time. The state is `unknown` when the setting is on and the daemon's clock is not trusted, because the daemon cannot tell whether the end time has passed. When the CLI cannot read the settings, the state is `not_checked` and stderr says so.

### Let an agent credential read the owner's view

```bash
stendar owner associations add --credential <credential-id> --scopes audit:read,actions:read --expires 2027-01-31T17:00:00Z
stendar owner associations list
stendar owner associations restrict --association <association-id> --scopes audit:read
stendar owner associations revoke --association <association-id>
```

The owner can associate one agent credential with themselves. The credential then reads the owner's view on the `audit.read`, `action.list` and `action.read` operations: the whole workspace instead of only its own records. It does so only within the scopes given, which must be scopes the credential holds, and only until the expiry or the credential's own, whichever comes first. Everything else, such as proposing or cancelling an action, still runs as the agent itself. An association never lets the credential make an owner decision, so it can't grant authority.

`add` needs a login from the last two minutes. `list`, `restrict` and `revoke` need only the owner's login. A credential has at most one live association, and `restrict` can only narrow the scopes or bring the expiry forward. `revoke` is final and takes effect on the credential's next request. `list` shows each association's effective scopes and expiry, its state, and `sharedAccess`, the operations it covers. It lists them oldest first, a page at a time: when a page has a `nextCursor`, `list --cursor <cursor>` reads the next page. A cursor works for ten minutes and only for the member who got it. `restrict` and `revoke` look up only the association they change. Each read made for the owner is recorded in the audit log as `identity.owner.association.used`, with the association as the actor and no person named. The owner sees those records. The associated credential's own audit reads leave them out, so paging through the log reaches its end.

`add` refuses with `presence-not-fresh`, `credential-unknown`, `credential-not-an-agent`, `credential-ended`, `scopes-not-held-by-credential`, `expiry-not-in-future` or `already-associated`. `restrict` and `revoke` refuse with `unknown`, `revoked` or `version-mismatch`, and `restrict` with `not-narrower` when the new scopes and expiry don't narrow the association at all. `list --cursor` refuses an expired or altered cursor with `invalid-cursor`. While the daemon's clock is not trusted, each refuses with `clock-uncertain`, and a read for the owner is refused rather than answered in the agent's own view. Each refusal exits `2` and changes nothing. Only the owner can run these commands; anyone else gets `OPERATION_UNAVAILABLE`.

### Offer an agent credential an unrestricted association

```bash
stendar owner associations add --credential <credential-id> --unrestricted
stendar owner associations add --credential <credential-id> --unrestricted --expires 2027-01-31T17:00:00Z
stendar owner associations add --credential <credential-id> --unrestricted --no-expiry
stendar owner associations offers list [--credential <credential-id>]
stendar owner associations offers show --offer <offer-id>
stendar owner associations offers withdraw --offer <offer-id>
```

An unrestricted association lets the credential read the owner's view in every operation that declares one and that its own scopes reach, rather than within scopes you list. It still never lets the credential make an owner decision, so it can't grant authority.

`add --unrestricted` needs a login from the last two minutes and a terminal. It shows the agent, the credential, its scopes, when the association ends and every operation the credential could read for you, a page at a time, then asks you to type `yes`. You confirm on the same computer that runs the agent, and the audit log records the offer as a `same-computer` confirmation. Without `--expires` the association ends after 30 days. `--no-expiry` makes it last until you revoke it, and first asks you to type `no expiry`. Answering anything else offers nothing and exits `2`.

The command makes an offer, not an association. It prints the offer with its `offerId` and `termsDigest` and exits `0`. The offer lasts ten minutes, and the agent accepts it with the `stendar_owner_association_accept` MCP tool, quoting that digest. The association exists only once the agent accepts, and then shows in `list` with `access` set to `unrestricted`. A credential has at most one pending offer, and a new offer replaces one whose ten minutes have passed. An acceptance with another digest is refused and leaves the offer pending. A change to the owner, an end to the credential, or a change to the operations the terms listed ends the offer instead, and you offer again. Adding a limited association for the same credential with `add` ends its pending offer for good, and the audit records that as the end of the offer. Once an accepted association is revoked or expires, the agent's acceptance of that offer no longer counts, and repeating it changes nothing.

`offers list` shows your offers that still wait for the agent to accept them, newest first, and `--credential` keeps the ones for one agent credential. When the answer to `add --unrestricted` is lost, check both places the offer can be: `offers list --credential <credential-id>` shows it while it waits, and `offers withdraw` ends it; once the agent has accepted it, `list` shows an unrestricted association for that credential, and `revoke` ends it. `offers show` reads an offer and its state: `pending`, `accepted`, `withdrawn`, `expired` or `void`. `offers withdraw` ends a pending offer. `restrict` can't give an unrestricted association scopes, and refuses with `not-narrower`, but can bring its expiry forward. `revoke` ends it as it ends any association.

`add --unrestricted` refuses with the same reasons as `add`, other than `scopes-not-held-by-credential`, and with `offer-pending` while another offer to the credential is pending, or `terms-changed` when the terms changed between what you read and your answer. `offers show` and `offers withdraw` refuse an offer that isn't yours with `unknown`, and `offers withdraw` refuses an offer that isn't pending with `not-pending`.

### Accept a request at the terminal

An agent can also create credential, scope, route management, and policy requests, so `requests decide --accept` prints the proposed terms on stderr before it accepts. Below the terms and above the prompt, a `Requested by:` row names who asked: `agent`, `human`, or `automation`, followed by the requester's registered name in quotes when it has one. A name too long for 80 columns is shortened in the middle. A `Requester ID:` row under it gives the requester's ID in full, without quotes, so that row can be wider than 80 columns. When the request's decision prompt names a different requester or request, the command reports a malformed runtime answer, exits `3`, and decides nothing. `stendar requests list` and `stendar requests show` carry the same requester as a `requester` object. The terms depend on the kind of request:

- A credential issuance shows the principal kind, the name, each scope, and the expiry. The request keeps the scopes in sorted order and the expiry as a UTC time to the millisecond, whatever order and zone the requester sent. When an active credential has the same principal kind, name, OS account, and scopes, or another pending request asks for the same credential, the command names each of them above the prompt and says that accepting issues another credential.
- A credential scope change shows the credential ID and every scope the credential keeps.
- A route management change shows whether it grants or revokes route management, and for which human.
- A policy change shows each rule with its result or limit and its match.
- A request from another human for emergency authority shows the capability, the scope, and the human the grant goes to. It shows the scope ID and the human's ID in full, never shortened. When the human the grant goes to is not the human who asked, the command reports a malformed runtime answer, exits `3`, and decides nothing. It breaks each row of these terms that is wider than the terminal into rows narrower than it. When the terminal is too small to show these terms with the prompt on one screen, the command says so, exits `2` with `requests-decide-declined`, and leaves the request undecided. When that human already holds an active grant with the same capability and scope, the command refuses before it shows the terms, as [Financial controls](/guides/financial-controls/#emergency-stop-and-resume) describes.

Names and IDs from the request appear in quotes, with every character outside printable ASCII escaped, and each of those rows fits in 80 columns. The `Requester ID:` row is the exception described above. A long account, instrument, or effect type list shows its first eight values and a count of the rest. When a list is shortened, it names the `stendar requests show` command that prints every value.

For a policy change, the command shows more:

1. Next to the prompt comes a summary of every rule, with its result or limit, how many effect types, accounts, and instruments it matches, and its sides and execution postures.
2. The command lists the rules that allow and names the largest per-action limit among them.
3. The default decision and the rule count come last. The command says that the policy replaces the current policy and all of its rules.

When the summary and the rows after it do not fit on one screen, the command shows the summary one screen at a time and names the rules each screen shows. Press Enter to see the next rules. Anything else, including `yes`, leaves the request undecided. The last screen ends with the rules that allow, the largest limit, the default decision, and the rule count, above the prompt.

A screen is the terminal's size, up to 80 columns and 24 rows. When the terminal reports no usable size, the command uses 80 columns and 24 rows. It chooses the screens for the terminal's size when it shows the first one.

At a terminal, the command then asks you to type `yes`, and anything else leaves the request undecided. The prompt follows [Answer a prompt at the terminal](#answer-a-prompt-at-the-terminal). `--reject` needs no terminal. `stendar requests show <request-id>` prints the full request.

In each of these cases, the command exits `2` with `requests-decide-declined` and leaves the request undecided:

- The terminal is too small to show one rule's summary with the prompt, or the last rule with the rows that end the summary. The command says that the terminal is too small. It does the same when a policy with no rules cannot show its default decision, rule count, and replacement notice above the prompt.
- A later screen no longer fits the terminal when it is shown. The command says that the terminal is too small.
- For any kind of request, the terms, the prompt, and the phrase you type do not fit on one screen together. The command shows no terms and says that the terminal is too small.
- A resize that the command sees leaves a row it checks unable to fit, even when the terminal is later resized back. For a policy change, the rows it checks are the rule summary, the rows that end it, and the prompt. The command does not accept the `yes` or the Enter, shows no later screen, and says that the terminal is too small.
- Typed input keeps arriving while the command gets ready to show a screen of terms or the prompt, as [Typed-ahead input](#typed-ahead-input) describes. The command shows neither and says that typed input kept arriving.
- There is no terminal. The command shows no terms, as it does for a capability controls change. A standing authorization declines the same way but prints `command-failed` with `STANDING_AUTHORIZATION_DECLINED`.
- Stderr is piped or redirected, as with `2>&1 | tee accept.log` or `2>/dev/null`. The command shows no terms, as it does for a capability controls change, and says that the terms are shown only on a terminal.
- You are not the human the request is assigned to. The command shows no terms.
- The request is of a kind whose terms the command cannot show. The command never accepts it, and says so.

## Connect an AI client

```bash
stendar mcp setup <client>
stendar mcp remote add <name>
stendar mcp remote list
stendar mcp remote rotate <name>
stendar mcp remote revoke <name>
```

`stendar mcp setup` connects an AI client that starts `stendar-mcp-stdio` on this machine. It issues the client's credential and adds the `stendar` entry to Claude Code, Codex, or Cursor, and `--print-only` prints the entry instead, as [What the setup command changes](/guides/mcp/#what-the-setup-command-changes) describes. `stendar mcp remote` gives an agent that runs elsewhere a credential and a token for `stendar-mcp-http`, and `--service` writes a service file that runs the server. When `setup` or `remote add` runs again for a name, it revokes every unrevoked credential that the daemon lists with that name for the same OS account. Its result lists the ones other than the credential file's in `replacedCredentials`. It revokes the credential file's credential only when the daemon lists it under that name and account, and it exits `3` when it cannot list them. On a system install, run it with `sudo` and `--for-user <account>`. [Connect an AI client](/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere) describes both, and the [remote agents guide](/guides/remote-agents/) walks through the tunnel.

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

These commands do the following:

- `stendar connections add coinbase` connects a Coinbase account in one interaction.
- `requests`, `fulfill`, and `decline` answer an agent's enrollment request.
- `list`, `show`, `refresh`, and `disconnect` manage the connections you have.
- `stendar books balances` lists the balances that observations publish.

Each command needs a human login and accepts `--secret-fd <fd>` for the login passphrase. The key comes from the terminal prompt, stdin, or `--key-fd <fd>`, never from a flag or an environment variable.

[Connections](/guides/connections/) explains requests, claims, observation, health, and disconnection. [Connect Coinbase](/guides/coinbase/) explains the key Stendar accepts, the warnings, and the settlement asset.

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
stendar recovery-codes show
stendar recovery-codes replace
stendar recovery-codes invalidate --set <set-id>
stendar recover
```

`stendar recovery-codes show` prints the active set's ID, version and remaining code count, and changes nothing. With no active set, it prints `active: null`. `stendar recovery-codes invalidate` invalidates whichever set is active when it runs. With `--set <set-id>`, it invalidates that set only if it is still the active set. When it is not, or no set is active, the command changes nothing, prints `not-active` with the active set's ID or `null`, says that the named set is already invalid, and exits `2`.

Replacing the set invalidates every prior recovery code. `replace` and `invalidate` each sign a fresh decision challenge, and only the login session that began it can present it. When the daemon refuses the change after it verifies that challenge, for example because the set changed in the meantime, the challenge is spent, and running the command again begins a new one. Authenticator recovery consumes one valid code, replaces the named login passphrase authenticator, and invalidates outstanding sessions. At the terminal, `stendar recover` asks for a recovery code and then for the replacement login passphrase twice. `--code-fd <fd>` reads the code from a descriptor instead. With `--automation`, it reads the replacement passphrase once from `--replacement-fd <fd>`.

## Read and export audit evidence

```bash
stendar audit read --limit 10 --cursor <cursor>
stendar audit verify
stendar audit export
```

`stendar audit read` reads one page of audit records. A control-change record's `actorId` names the human, agent or automation that created, routed, withdrew or decided the request, and is `null` when the request expired. `--limit` accepts 1 to 50 and defaults to 50. Any other limit exits `2` before the command connects. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the caller that received it and expires after ten minutes.

The local audit chain also holds records outside your workspace, such as the daemon's route changes and the authority copy of each control-change step. A page for a person carries `withheldRecords`, the number of those records it passed over. Across every page, the records shown plus each page's `withheldRecords` add up to the `checkedRecords` that `stendar audit verify` reports, unless new records arrived in between. A page for an agent credential shows only that agent's records and carries no count, because a count would tell the agent how much other callers did.

`stendar audit export` writes a derived JSONL file, a signed JSON manifest, and an Ed25519 public key in PEM format. The local audit chain remains authoritative.

### Verify an export offline

The export result names the folder it wrote to in `exportDirectory`, which is `audit-exports` under your [state directory](/getting-started/installation/#what-the-install-writes), and the files in `manifestReference`, `publicKeyReference`, and `exportFileReference`. `recordCount` is the number of records in the export file. `withheldRecords` is the number of chain records outside your workspace that the export left out. The two add up to the ordinal of the manifest's `auditHead`.

On a [system install](/getting-started/installation/#a-headless-linux-server), the `stendar` service account owns `/var/lib/stendar/audit-exports`. Ask the system administrator for copies of your three export files that you can read.

Run the command with paths to the three files from your own export.

```bash
stendar evidence verify ./example.manifest.json \
  --public-key ./example.public-key.pem \
  --export ./example.jsonl
```

The command verifies the manifest signature against the supplied public key and checks the JSONL file's SHA-256 digest and byte count against the manifest. It checks each exported record's hash and the links between exported records with consecutive ordinals. It also checks that the last record matches the manifest's `auditHead`.

On success, the command exits `0` and prints a JSON report with `"valid": true`. If the report says `"valid": false`, see `issues` for the verification failures.

The offline check covers the records in your workspace's export. To check the full local audit chain, run `stendar audit verify`.

## Look up a disclosure failure

When the runtime refuses to return an operation's output, `stendar invoke` and `stendar query` print `Disclosure failed. Run: stendar diagnostics show <reference>` on stderr and exit `2`. The stdout envelope holds the `DISCLOSURE_FAILED` result and its `diagnosticReference`, without the refused record.

```bash
stendar diagnostics show <reference>
stendar diagnostics clear
```

`stendar diagnostics show` reads the local diagnostics file and prints the entry for that reference. The entry holds the operation, its contract version, the disclosure profile, the output schema digest, the failure phase, and the output field paths that held secret material.

- An entry never contains the refused value.
- A path keeps only field names that the operation's output contract declares. Any other key, such as an account ID or a file path used as a key, appears as `[redacted]`, and so does a declared name that looks like a secret or exceeds 128 characters.
- An unknown reference exits `2`. When no readable entry has the reference and some entry in the file cannot be read, the command says so and exits `3`, because the entry may be the unreadable one.
- The file keeps the newest 1,000 entries. `stendar diagnostics clear` deletes it, empties the daemon log, and deletes the [call record](/guides/troubleshooting/#check-what-the-daemon-answered-an-agent).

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

### Start locked and unlock later

When no terminal is available, such as in a command that runs after a reboot, start the daemon locked:

```sh
stendar daemon start --locked
```

The command reads no passphrase and refuses `--unlock-secret-fd` and `--automation`. The locked daemon opens no secret, starts no socket, and sends nothing. The command reports `locked`, or `already-locked` when a locked daemon already runs. When the daemon already runs unlocked, it exits `2` with `running_unlocked`, reads no input and leaves the daemon as it is; run `stendar daemon stop` first to run it locked. `stendar daemon status` and `stendar doctor` report the run state `locked`, and AI clients get `runtime_locked`. While the daemon is locked, `stendar daemon start` without `--locked` exits `2` with `runtime_locked`.

To unlock it, run this command at a terminal and type the unlock passphrase:

```sh
stendar daemon unlock
```

The command reads the passphrase from the terminal only and has no `--automation`. It stops the locked daemon and starts it unlocked, and reports `unlocked`. When the daemon answers unlocked, it reports `already-unlocked` and reads no passphrase. That answer wins over the run record, and the result names no process ID, because the answer does not say which process gave it. When no daemon runs, it exits `2` with `not_running`. When the recorded daemon runs but neither answers nor waits locked, it exits `3` with `not_responding`, and when something else is or may be in the way, it exits `3` with `daemon_unconfirmed` and [says how to clear it](#when-a-process-is-in-the-way). In each case it reads no passphrase and changes nothing; run `stendar doctor` for the next step. If the locked daemon exits on its own after you type the passphrase, the command starts the daemon unlocked and reports `unlocked`. If something else gets in the way after the locked daemon has stopped, the command starts nothing, says that it sent the locked daemon the stop signal, and exits `3` with `daemon_unconfirmed`.

When the new daemon does not start, such as after a wrong passphrase, the command exits `2` with `unlock-failed` and starts the daemon locked again. The result gives the `reason` the daemon did not start and its `detail`, and `relocked` says whether the daemon is locked again. When it is not, `relockReason` and `relockDetail` say why, and `runState` gives the run state checked after that failure. When that check itself fails, `runState` is `unknown` and `runStateDetail` gives the error. `nothingRuns` is `true` only when the command holds the [daemon lock](#when-a-process-is-in-the-way) itself and nothing is on the daemon socket. Only then does the message say that nothing runs. Otherwise it says that no process could be confirmed gone and points to `stendar doctor`. A file or process error while starting it locked again is reported this way too, so the first failure is never lost. Read the reason from this result: the locked start replaces the run record, so `stendar doctor` may not show why the unlock failed.

### The start lock

When the start lock in the state directory cannot be taken, `stendar daemon start` and `stendar daemon stop` exit `3` with `start_lock_unavailable`, start nothing, and send no signal. The message names the lock file or the error code, such as `(EPERM)`. When your account may not look into the state directory, the message also names the directory that is closed and the step: switch to the account that owns that directory, or repair it when it is yours. Doctor records nothing for it. Keep the state directory on a Linux file system that supports hard links, and remove a lock file that holds no valid process ID only after you confirm that no daemon start is running.

When the start lock cannot be removed after the command's work, `stendar daemon start` and `stendar daemon stop` exit `3` with `start_lock_release_failed`, and `stendar setup` exits `4`. The message names the error code, such as `(EIO)`, and tells you to run `stendar daemon status`, because this result replaces the command's own result and a daemon may have started or stopped. The next setup, start, or stop reclaims the lock after this command exits.

### The enrollment record

When setup finds the installation already enrolled, it rewrites a record that is missing, cannot be read, or holds no completed receipt or human ID before it reports `Already initialized.`. When setup starts the daemon, the daemon reports the human ID before it confirms its clock. The rewrite keeps every field that still parses, except a receipt that names a different human than the daemon reports, which it replaces. After that, `stendar daemon start` and the commands that log in work again.

When the daemon was already running, setup cannot learn the human ID. It keeps the human ID the record holds. When it rewrites the record with that ID, it says the human ID is unverified, and when the record holds none, it says so. Either way it says to run `stendar daemon stop`, then `stendar setup` again, so that setup takes the human ID from the daemon it starts. A human ID longer than 128 characters or with a control character counts as none, because the daemon refuses it, and setup drops it from the record.

Until setup takes the human ID from a daemon it starts, these limits hold:

- With no human ID, `stendar status`, the curated commands that log in, and every client-protocol command run with `--login` exit `2` with `enrolled human unavailable` before they read a passphrase. `stendar doctor` exits `5` with its `login_refused` part.
- An unverified human ID that names another human makes those logins fail as rejected authentication.
- A record rebuilt after it was missing holds no attempt ID, so `stendar setup --receipt` reports that an enrollment attempt identifier is required.

When setup cannot write the record, for example because it is a directory, setup exits `2` with `enrollment_record_unwritable`, names the path and, when there is one, the error code, and leaves the enrolled daemon running.

### The run record

Each daemon records its own process ID, Linux `/proc` start ticks, the host boot ID, its state directory and the lock file it holds once it holds the [daemon lock](#when-a-process-is-in-the-way). Stop records that it stopped, and start and setup record why a start failed, but only while they hold that lock themselves. A daemon that cannot write its record starts all the same and logs that. When a command cannot record how a daemon ended, it warns that status may show an older run, and its result stays the same. `stendar daemon status` reports the run state from that record and a liveness check, such as `stopped`, `exited_unexpectedly`, or `not_started_since_restart` after a reboot. When the check cannot tell whether a daemon runs, status reports `unknown`, gives the reason in `runStateDetail`, says what to do about it, and exits `3`. No command deletes the record. The next start replaces it.

Detached start and enrollment refuse platforms other than Linux or WSL before spawn. When nothing holds the daemon lock and nothing is on the daemon socket, stop reports `not-running`, exits `0`, and keeps the record, so status still shows a crash.

### When a process is in the way

A daemon, locked or not, holds a lock on `occupancy.sqlite` in the state directory for as long as it runs. The operating system frees that lock when the process ends, however it ends. A daemon that cannot hold the lock ends itself. Start, stop, unlock, setup, install and uninstall take the same lock before they say that no daemon runs, so another `stendar` command can hold it for a moment too. They keep it until they are done, or until just before they start the daemon.

Stop and unlock signal a process only while the daemon lock is held and the run record names that running process, this state directory and this lock file. A run record copied from another installation names no process here. When something else is in the way, or Stendar cannot tell whether something is, it sends no signal to it, changes nothing, and names the way out:

| What is in the way                                                                                    | What to do                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A process that the run record does not name holds the daemon lock                                     | Find it with the `fuser` command it gives, or `lsof` on macOS. If no other `stendar` command runs, end it. If that shows no process, restart the computer.                        |
| The lock file cannot be opened or locked                                                              | Give your account read and write access to it, on a disk that supports file locks. If it is damaged, check with the command it gives that no process has it open, then remove it. |
| The lock file and its directory belong to another account                                             | Switch to that account, then run the command again.                                                                                                                               |
| The lock file alone belongs to another account                                                        | Check with the command it gives. If that shows a Stendar daemon, end it. If it shows no process, remove the file.                                                                 |
| The lock file is removed or replaced while the command works                                          | Find the program that does this and stop it.                                                                                                                                      |
| The state directory of the system service is a link or not a directory                                | Put the real directory at that path.                                                                                                                                              |
| Something other than a regular file is at the path of the lock file, such as a link                   | Remove it. Stendar did not make it.                                                                                                                                               |
| Nothing holds the daemon lock, but a program answers on the daemon socket                             | Find that program with the command it gives and stop it.                                                                                                                          |
| Nothing holds the daemon lock, and Stendar cannot tell whether a program answers on the daemon socket | Check with the command it gives. If a program listens there, stop it. If none does, remove the socket file.                                                                       |

Start, stop and unlock then exit `3` with `daemon_unconfirmed`, setup exits `4`, and install and uninstall exit `2`. A start reports a socket that answers as `socket_in_use`.

Install and uninstall name the directories that they moved, the account and the group that they created, and the program files that they put in place or removed. Stop, start and unlock say which daemon or service they stopped or started. `sudo stendar setup --system` says whether it enabled the service. A message does not name every change.

None of these refusals changes the run record. A run record that cannot be read is not in the way: it only means that Stendar has no process to stop. `stendar daemon status` names the same things and changes nothing. Run the command again after that step. When the step ends the only daemon, unlock names `stendar daemon start` instead. When you remove or replace the lock file while a daemon runs, the daemon locks the new file within about a second. When it cannot, for example because another process holds the new file, the daemon ends.

The daemon uses owner-restricted local IPC and installation-authenticated TLS. These controls do not protect against malicious code running as the installation owner.

### On the system service

On the [system service](/getting-started/installation/#a-headless-linux-server), run these commands with `sudo`:

- `sudo stendar daemon start` starts `stendar.service` and reads no secret, and it refuses `--unlock-secret-fd`. A service set up for a passphrase at each start then waits locked. While systemd starts or stops the service, the command waits up to 30 seconds. Before a start, it removes a lock marker that an earlier daemon left. It reports `system-already-running` when the service is ready or waits locked, and refuses with `service-unsettled` when systemd does not settle. It refuses with `daemon-lock-held` while a daemon runs outside the service, and gives the command that finds its process. It refuses with `daemon-lock-unreadable` when it cannot tell, with `socket-in-use` while another program answers on the service's socket, and with `daemon-lock-lost` when the lock file is replaced before it starts the service.
- `sudo stendar daemon start` and `sudo stendar daemon unlock` report `system-lock-unknown` and exit `3` when Stendar cannot tell whether the service runs locked, for example because the path to its lock marker cannot be read. `detail` gives the reason.
- `sudo stendar setup --system` stops the daemon that it started before it turns on the service. When that daemon still runs after the stop signal, another daemon runs, or it cannot tell, it says what it found and what to do, and leaves the service off.
- `sudo stendar daemon stop` always asks systemd to stop the service. It reports `system-stopped` only when systemd reports `inactive` or `failed` and nothing holds the daemon lock. It signals no process itself. Otherwise it names what it found and exits `3` with `run_state_unknown`, or with `service_running` while the service still runs.
- `sudo stendar daemon unlock` reads the unlock passphrase from the terminal only, stops the service, and starts it with the passphrase. It reports `system-unlocked`, or `system-unlock-failed` with the reason in `detail`. It then tries to start the service locked again and looks at the service once more. `relocked` says whether the service runs locked at that look. When it does not, `relockDetail` says why. It refuses on a service that starts unattended. It also refuses with `daemon-lock-held` and `daemon-lock-unreadable`, as `sudo stendar daemon start` does. When something gets in the way after it stopped the service, `detail` names it and the message gives the step that clears it.
- `stendar daemon status` reports the unit state and `locked`. It leaves `locked` out while the unit state cannot tell whether the daemon runs, such as `activating`, and when it cannot read the path to the lock marker. Run as root, it also says when a daemon runs outside the service, or when it cannot tell, with what to do, and exits `3` with `runState: "unknown"`. Run as another user, it cannot see that. While systemd reports the service as stopped, it then reports the unit state with `runState: "unknown"`, exits `3`, and says to run `sudo stendar daemon status`.

Root does not open the lock file itself. These commands start a helper process that becomes the service account for good, takes the lock and holds it until the command is done. When the helper gives no answer within five seconds, the command refuses.

## Answer a prompt at the terminal

These rules hold for every prompt that asks you to accept terms, confirm an account or the AI client marker, make a setup choice, or choose the Coinbase settlement asset. Where a rule also covers a passphrase prompt, it says so. A command that declines says why and exits `2`. Each command's own section names the result it prints.

[Terminal prompt limits](/guides/security/#terminal-prompt-limits) lists the limits of these rules that Stendar accepts for the beta, and the repository's `SECURITY.md` explains them.

### Typed-ahead input

- Before it shows the terms and the prompt, the command discards anything typed ahead and waits until typing stops for 50 milliseconds. When the terminal showed that input on the row where the prompt starts, the command clears the row first.
- When typed input keeps arriving for a full second without that pause, the command shows neither the terms nor the prompt. It says `Typed input kept arriving at the prompt, so none of it was taken as the answer.` and exits `2`.
- The same rule holds before the AI client confirmation and before a passphrase prompt at a terminal that an AI client marked, as [Automation](#automation) describes.
- The command also discards anything that reaches the terminal as the prompt appears. Only what you type after the prompt appears counts. A key pressed at the very instant the prompt appears may be discarded, or may still count.
- When the command pauses right after it writes the prompt, it also discards what you type during the pause. The prompt shows none of it and keeps waiting, so type the answer again.

### Typing the answer

- Your typing shows on the prompt line up to the length of the longest expected answer, such as `yes`, `enable` or `decline`. Passphrases and keys never show.
- Backspace erases the last character.
- At a prompt that asks you to type a phrase, such as `yes`, `enable` or `confirm`, anything other than that phrase declines. So does input that ends before you answer.
- A setup choice prompt with a preselected answer takes that answer when the answer is empty.
- The command declines an answer that holds a character it did not show, such as a tab or a character past that length.
- It also declines once Backspace cannot be redrawn. That happens when the prompt row and the longest answer would reach the last column.
- Either way it says `Stendar did not show every character you typed, so it did not take the answer. Type only the answer shown in the prompt.` It discards the typing that follows, as [After a decline](#after-a-decline) describes.
- After your answer or a decline, the next output starts on its own line.
- At every one of these prompts, Ctrl-C or Ctrl-D declines, the command discards the typing that follows in the same way as a refused answer, and it exits `2`. Ctrl-C declines even when it reaches the terminal as the prompt appears, and the command then exits by itself.
- A paged prompt shows the next page when you press Enter and stops when you type `no`.

### After a decline

- When an answer passes the prompt's byte limit, the command keeps reading until you press Enter and typing then stops for 50 milliseconds, for at most one second after Enter. It discards all of that input and then declines, so none of it reaches your shell.
- A prompt that read your answer and then refused it discards typing until it stops for 50 milliseconds, for at most one second, before it says why, so none of it reaches your shell.
- When typing keeps arriving for that whole second, the command says `Typed input kept arriving at the prompt, so none of it was taken as the answer.`, and what arrives after that second goes to your shell.
- When that input holds Ctrl-C, a prompt that asks you to accept terms or confirm an account declines with its own message. A hidden passphrase prompt, the private key prompt, and a new passphrase that is not valid UTF-8 say `The secret input was cancelled.`. Every other prompt says `The answer was cancelled, so nothing was taken.`, including the step that finds two passphrase entries do not match.
- The refusals that discard this way include a setup choice, settlement asset, or AI client marker confirmation prompt that the terminal is too small to show or whose stderr is not a terminal, an answer a terms prompt does not accept, an answer the prompt did not show in full, a terms screen that no longer fits once you answer, a setup choice it does not offer, an install profile change you decline or that setup cannot record, a login confirmation phrase that does not match, two passphrase entries that do not match, a new passphrase that is not valid UTF-8, an unlock passphrase that matches the login passphrase, a private key longer than 8,192 bytes or whose first line is not its BEGIN line, a key name left blank, a settlement asset that is not `USD`, `USDC`, or `detect`, and the three blank answers that end the settlement prompt.
- After any other decline, input that keeps arriving goes to your shell once the command exits.
- The Coinbase key name prompt is not one of these prompts. It reads a line with the terminal's own line editing, so the terminal echoes what you type however long it is, input typed before the prompt appeared counts as the answer, and Ctrl-C ends the command on `SIGINT` with status `130` and no message. The command still discards the typing that follows when it refuses three blank answers, and it still takes only a line you ended with Enter.

### Terminal size and resizing

- The terms, the prompt, and the row your answer is typed onto must fit on the terminal. The AI client confirmation and setup's choice prompts need the prompt and the longest answer to fit.
- The command watches for resizes until you answer, and reads the terminal size again when you answer.
- When the terminal window changes, the command discards what you typed at the prompt, waits until typing stops for 50 milliseconds, says `The terminal window changed, so this is shown again. Type the answer again.`, and shows the terms and the prompt again. Answers you already gave to earlier questions on that screen stay, and a prompt's time limit keeps running.
- It does the same when the terminal sent a resize signal but the size looks the same, because a shrink and a restore can arrive as one signal.
- When typing keeps arriving for one second after the change, such as when a key is held down, it declines and says that typed input kept arriving. Let go of the key, run the command again, and type the answer.
- It declines when a resize leaves the terms or the prompt unable to fit, even when the terminal is later resized back.
- When the terms and the prompt do not fit, or a resize leaves them unable to fit, the command says that the terminal is too small and exits `2`.
- A hidden passphrase prompt and the private key prompt show no terms and nothing you type, so they keep what you typed through a resize.

### Without a terminal

- The terms, setup's choice prompts, the AI client confirmation, and the AI client notice line need stderr on the terminal. When stderr is piped or redirected, setup's choice prompts and the confirmation say that the prompt is shown only on a terminal. The terms say that they are shown only on a terminal, and a command that would write the notice line says the same before it asks for the passphrase or another secret. Each exits `2`.
- On a terminal that cannot switch to raw mode, which lets Stendar read each key as you press it, the login and unlock passphrase prompts and setup's choice prompts refuse with `terminal-required`. When the terminal itself cannot be read, they refuse with `terminal-unreadable`. Both exit `2`.
- The login and unlock passphrase prompts, the AI client confirmation, and setup's choice prompts give up with `terminal-timeout` when no answer ends with Enter within 120 seconds. When you typed at the prompt before the wait ran out, they keep reading until you press Enter or typing pauses for one second, for at most 30 more seconds, and take none of it. Before they say so, they discard typing until it stops for 50 milliseconds, for at most one second, so an answer typed as the prompt gives up does not reach your shell.

### Signals

When a command receives `SIGINT`, `SIGTERM` or `SIGHUP`, including while a prompt waits, it puts the terminal back in the mode it had before the prompt and releases the locks it holds. It then exits with status `130`, `143` or `129`.

- A second signal while it cleans up does not cut the cleanup short.
- A cleanup that is still running five seconds after the first signal ends there. The command exits with the same status without finishing it, so a daemon that setup started can keep running.
- `SIGKILL` still ends it at once.

Once a command has sent a change to the daemon, such as a create, an accept, or setup's enrollment, a signal does not cut it off from the answer:

1. The command says that it is waiting for the daemon's answer and that a second signal stops it now.
2. It sends no further change after the signal. A prompt that is open or opens after the signal declines, and a wait for something outside the command, such as a Telegram start or a phone pairing, ends.
3. It waits for the answer, prints its result, and exits with `130`, `143` or `129`.

When no answer arrives within five seconds of the signal, or a second signal arrives before the answer, the command prints that the change may still complete and how to check it. It then exits with the same status.

When the answer arrived but the command has not finished five seconds after the signal, it prints the results it already has. It says that the change may have taken effect and how to check it, and exits with the same status.

Either report names the last change the command sent, one time, with the check for the step it was at. Examples are the request the command created, or the credential it was issued and how to revoke it.

### Exit codes at a prompt

| Exit code | Meaning                                                 |
| --------- | ------------------------------------------------------- |
| `2`       | The prompt declined, or the command refused to show it. |
| `130`     | The command received `SIGINT`.                          |
| `143`     | The command received `SIGTERM`.                         |
| `129`     | The command received `SIGHUP`.                          |

## Errors and lost answers

A create request that the runtime refuses prints the rejection as the `result` of the JSON envelope `{"requestId", "result"}` and exits `2`. Every curated command that exits non-zero prints that envelope. A successful command prints its result alone.

When a name, scope, or document field looks like a credential, key, or recovery code, the rejection lists each flagged field in `fieldIssues` with the code `SECRET_MATERIAL_SHAPED`. Stderr names the field, such as `proposal.displayName`, without repeating its value.

### When the daemon's answer is lost

A command reports a lost answer in one of these ways:

- When the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT` to a change it may already have started, the command prints `outcome-unknown` with the code, the operation ID and its idempotency key, or `null` when it has none. It exits `6`.
- When the connection to the daemon is lost after Stendar sent the change, the command reports it the same way with the code `CONNECTION_LOST`. The change may still complete.
- When the connection fails before Stendar sent the request, the command exits `4`, and stderr says that the request was not sent, so it changed nothing.
- When Stendar cannot look up the operation before it sends the request, stderr says the same. The command exits `4` when the connection failed and `3` otherwise.

`stendar invoke` reports this way for any operation whose description does not name a read state effect.

Check the change with the command's own list or show command that stderr names, such as `stendar emergency list`. Do not run the command again while the change may still complete, because a second run can make the change twice. When the operation keeps an idempotency record, stderr also names `stendar operation-recover` with its key. An answer of `record-unknown` there does not show that the change failed.

Some commands name their own check or carry an ID:

- When the lost answer belongs to a change that creates a request, as in `stendar policy request`, stderr names `stendar requests list`. Accept or reject the request it shows there with `stendar requests decide`. A list without the request does not show that the change failed, because Stendar cannot yet show that a lost request never arrived.
- `stendar exchange propose` names `stendar actions list` the same way, and `stendar connections add coinbase` names `stendar connections requests`. A plan makes at most one action, so for `stendar exchange propose` stderr warns instead against storing a new plan for the same trade while the proposal may still complete.
- `stendar requests decide`, `stendar connections fulfill` and `stendar connections decline` carry the request ID they acted on in `requestId`, and stderr names it.
- `stendar recover` carries its attempt ID and names `stendar recover --receipt` as the check when it kept the client key.
- `stendar recovery-codes invalidate` names the set ID and version it asked to invalidate and `stendar recovery-codes show` as the check. If that shows the same set, invalidate it with `stendar recovery-codes invalidate --set <set-id>`, which acts only on that set. If it shows no set or another set, the named set is already invalid. Do not run `stendar recovery-codes invalidate` without `--set` to find out, because after a replace it invalidates the new set.
- `stendar connections add coinbase` carries the enrollment request ID it created in `requestId` when a later step loses its answer, and stderr names `stendar connections fulfill <request-id>` to finish it.

Stderr says to run the command again only when a second run cannot make the change twice. A second run of each of these commands does this:

- `stendar audit export` writes another export file and changes no authority.
- `stendar recovery-codes replace` replaces the set again, so you end with a set you have seen.
- `stendar emergency self-stop` enables or disables self-stop for the same principal again, so the setting ends as you asked.
- `stendar emergency revoke-authority` changes nothing once the grant is revoked and answers `none_active`.
- `stendar recover` with the same recovery code cannot recover twice, because the first recovery used up the code.
- `stendar setup` answers `Already initialized` and enrolls no second human when the enrollment completed.

Do not run `stendar exchange plan` again. A stored plan stays inert and moves no money, and running the command again stores another plan, so propose only a plan ID and digest that a command printed.

When the lost answer belongs to accepting a request the command created itself, as in `stendar credential issue`, `stendar emergency authority` or `stendar standing-authorizations request`, the result also carries `requestId`. Do not run that command again, because it would create a second request, and accepting both makes the change twice. Check the request with `stendar requests show <request-id>`, and if it is still pending, accept it with `stendar requests decide <request-id> --accept`. The first accept can still complete for up to 2 minutes, while the request's decision challenge lives, and a request is accepted at most once.

When the lost answer belonged to the accept of a credential request, in `stendar credential issue` or `stendar requests decide --accept`, the credential's secret was not printed. Stderr names `stendar requests receipt <request-id>`, which prints the exact credential ID to revoke with `stendar credential revoke <credential-id>`. While the receipt says `pending`, revoke nothing. A lost answer from an earlier step, such as the routing retry in `stendar requests decide --accept`, or from the accept of a request that issues no credential, names only the request check.

`stendar mcp setup`, `stendar messaging telegram connect`, `stendar messaging telegram decisions`, `stendar messaging telegram token replace` and `stendar messaging telegram disconnect` report a lost answer the same way. The last two keep their `replace-unconfirmed` and `disconnect-unconfirmed` results. [Connect an AI client](/guides/mcp/) and [Telegram decisions](/guides/telegram-decisions/) give their checks.

`stendar relay enable`, `stendar relay disable`, `stendar relay pair`, `stendar relay devices rename`, `stendar relay devices revoke` and `stendar relay devices decisions` report a lost answer the same way and name `stendar relay status` as the check, as [Approve from your phone](/guides/paired-phones/) describes.

### When a later step fails

A command can fail at a later step after an earlier step changed state. Then a failed lookup or an unsent request says that this step changed nothing, not the whole command. When the earlier step made a request or a credential, as when `stendar credential issue` created its request and then could not accept it, stderr says that the change stays in place and names its check, and `command-failed` carries the request's `requestId`. Do not run that command again, because the earlier change is already made.

## Automation

Every command that logs you in reads the login passphrase at the terminal you opened. A login passphrase piped on standard input or passed with `--secret-fd <fd>` is refused with `terminal-required` and exit `2`, unless the command also carries `--automation`. `stendar doctor` reports that refusal as its `login_refused` part instead. Use `--automation` only for a script you wrote and run yourself. The flag is hidden from `--help`, and no refusal names it.

`stendar relay status`, `stendar relay check-page`, `stendar relay devices list` and `stendar messaging status` also take `--credential <name>`. They then read as the agent credential that `stendar mcp setup` wrote under that name and ask for no passphrase. The credential needs `messaging:read`, as [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) describes.

Every flag that reads a secret from a descriptor, such as `--secret-fd`, `--unlock-secret-fd`, or `--key-fd`, reads only a file, pipe, or socket. On Linux, that descriptor must also have been open when the command started. The flag refuses a terminal, a pipe the command can also write, and a descriptor other than standard input that names the command's own standard output or standard error. A mistaken descriptor fails at once instead of waiting for input that never comes.

### When an AI client started the command

Stendar knows the environment variables that Claude Code, Codex, Copilot, Gemini CLI, Cline, and several other AI clients set. It also knows `CURSOR_AGENT` and `GROK_BOT_CLAIM_PRINCIPAL`, which Grok Bot reported in the shell of its own computer. When one of them shows that an AI client started the command, Stendar writes a notice line or asks for a typed confirmation before it reads the login passphrase or the unlock passphrase. At the terminal, it also writes the notice line before the other secrets you type there: the Coinbase private key, the Telegram bot token, the relay shared secret or admission token, and the secret at the `Credential: ` prompt.

Before you type a passphrase or one of those secrets at the terminal, Stendar writes the notice line `An AI agent may have started this command. Type your passphrase only if you started it yourself.` above its prompt. A command writes the notice line once, before the first secret that you type at the terminal. Stendar then discards anything typed before that prompt appeared. It does the same before every later secret prompt at a marked terminal, including `Confirm login passphrase: ` and `Confirm unlock passphrase: `. The other secrets read from a descriptor or from standard input get no notice line and no confirmation.

When `--automation` reads a passphrase from standard input or a descriptor, Stendar instead asks you to type `confirm` at the controlling terminal first. `--automation` does not skip that confirmation.

- A command that reads both passphrases from descriptors asks once.
- The notice line does not count as that confirmation, so a command that wrote it still asks before it reads a later passphrase from a descriptor.
- A command with no terminal that can confirm it is refused with `confirmation-required`, and a wrong confirmation is refused with `confirmation-mismatch`.
- An answer that the confirmation did not fully show is refused with the message that Stendar did not show every character you typed, and Ctrl-C or Ctrl-D cancels the confirmation. Neither refusal carries a code.

The confirmation, the notice line, and the passphrase prompts at a marked terminal follow [Answer a prompt at the terminal](#answer-a-prompt-at-the-terminal) for typed-ahead input, terminal size, stderr, and time limits.

### The unlock passphrase

Setup and `stendar daemon start` read the unlock passphrase under the same rule. `sudo stendar daemon unlock` has no descriptor option and refuses a piped passphrase. `--unlock-secret-fd <fd>` works only with `--automation`. Without it, the option is refused with `terminal-required` and exit `2`, and so is a start with neither a terminal nor `--unlock-secret-fd`.

Never give the login passphrase, the unlock passphrase, or a key to an agent. When an agent asks for one, run the command yourself in a terminal you opened.

## Check the installation with doctor

```bash
stendar doctor
stendar doctor --secret-fd <fd>
```

`stendar doctor` reports each part of the installation that can stop work. It runs host checks that need no daemon, including the daemon's run state. When the daemon answers, it logs in as the enrolled human and adds the daemon's parts. The login passphrase comes from the terminal prompt. A login passphrase on `--secret-fd <fd>` or standard input needs `--automation`, as [Automation](#automation) describes.

When the relay is on, doctor also [fetches the phone page files from the relay](/guides/troubleshooting/#phone-page). Doctor keeps the report on your machine. The login records its usual state, such as the login throttle. Doctor applies no fixes.

Stdout carries the report `{"kind":"doctor","parts":[...]}`, which a terminal shows one field per line, as [How results print](#how-results-print) describes. Each part has its `kind`, `state`, typed `cause`, and `needsAction`, and a part with a next step carries one `step`. A part can also carry `subjectId`, `subjectLabel`, `count`, and `ageSeconds`.

On the agent's own computer profile, stderr starts with the install profile lines. Stderr then carries one `<kind> <cause>: <step>` line for each part that needs action, without the step when the part has none, then `Review this report before you send it to anyone.`

Doctor exits `0` only when it read the daemon's parts and no part needs action. Otherwise it exits `5` and prints the report as the `result` of the `{"requestId", "result"}` envelope. A daemon that is down always gives `5`, because doctor cannot read its parts.

[Troubleshooting](/guides/troubleshooting/) lists every cause with its next step, explains the run states, and describes how to share the report with support.

## Write a support bundle

```bash
stendar support-bundle <file>
stendar support-bundle <file> --secret-fd <fd>
```

`stendar support-bundle` writes one new owner-only file. It holds the Stendar version, the platform, the doctor report without its remote token rows, the newest 200 daemon log lines after redaction, and the event types and times of the newest 50 audit records. It reads at most the oldest 5,000 audit records, so in a larger audit log those 50 are the last of the first 5,000, and stderr says so. It logs in the way doctor does, and it sends nothing.

A file that already exists is refused with exit `2` and left unchanged, and a file that cannot be created exits `3` with its error code. Stdout carries `{"kind":"support-bundle-written","file":...,"sentToStendar":false,"logLines":...,"auditRecords":...}`. `logLines` is `null` when the daemon log could not be read, and `auditRecords` is `null` when the command read no audit records.

When Stendar cannot locate the installation, for example because a state directory override is relative or the recorded install profile cannot be read, the bundle reads neither the daemon log nor the audit records, and the file and stderr name the reason. On a system service install, only `sudo` can read the daemon log, and a file written under `sudo` belongs to root.

Stderr says what the file holds and that Stendar sent nothing. You choose whether to email the file to support@stendar.com.
