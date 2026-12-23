---
title: Financial controls
description: Require approval before an agent trades, set standing authorizations for specific orders, and review decisions in Stendar.
sidebar:
  order: 1
---

This page covers who approves each proposal your agent makes: you, a standing authorization, or a policy rule. It also covers how to review and stop work. [Live trading controls](/guides/live-controls/) covers the limits of each Coinbase connection, and a live order must pass both.

Before you start, [set up Stendar](/getting-started/). Live orders also need a [Coinbase connection](/guides/coinbase/) with live trading turned on.

An order plan shows the proposed terms and places no order. A proposal submits a plan for evaluation. If your policy allows it and the live controls pass, Stendar can send the order to the exchange. Stendar records proposals and decisions in the local audit log.

## How approvals work

Stendar denies proposals that your [policy](#policy) or [live controls](/guides/live-controls/) deny. For eligible proposals, an `allow` policy can let the order run without asking you. The default policy requires approval. When approval is required, a matching [standing authorization](#standing-authorizations), which is a grant with limits that you accept once at a terminal, supplies it automatically. Otherwise the proposal waits for your decision.

Decide a waiting proposal in the [Stendar CLI](#decide-proposals) or on an [approval card](#approve-on-a-card-in-your-agents-app) when your agent's app shows one. You can also decide through [Telegram](/guides/telegram-decisions/) or a [paired phone](/guides/paired-phones/) after you turn decisions on, subject to the cap you choose.

Each of these ways to approve protects against some agents and not others:

| Way to approve          | How you decide                                                                                                   | What it protects against                                                                                                                                                                                                           | What it does not protect against                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Standing authorization  | You accept its limits once, at a terminal. The grant can supply a required approval within those limits.         | This grant cannot authorize a trade outside its scope or above its limits.                                                                                                                                                         | Any agent with a shell on your OS account can use the grant up to its limits.                                                                                                                                                                                                                                                                    |
| Card in the agent's app | Approve or Reject on the card, after you turn card approvals on for that agent. The answer counts as yours.      | An agent that acts only through its tools in the app, because the answer comes back from the app's card, not from a tool the agent calls. The optional card caps, off by default, stop a card from approving a trade above them.   | An agent that can run code as you can answer the card itself, as the caution under [Approve on a card](#approve-on-a-card-in-your-agents-app) explains. Stendar records that answer as yours.                                                                                                                                                    |
| Stendar CLI             | `stendar proposals decide` or `stendar proposals review` at a terminal, with your login passphrase.              | An agent that does not know your login passphrase or has no terminal. `--approve` refuses piped input.                                                                                                                             | An agent with a terminal tool or computer use can type the `yes`. An agent that runs as you can replace the `stendar` launcher and capture the passphrase when you type it.                                                                                                                                                                      |
| Telegram                | A tap on a decision message, after you turn Telegram decisions on.                                               | An agent that cannot reach your Telegram account. Approve appears only for a trade inside the Telegram cap you chose.                                                                                                              | Anyone with your Telegram account can tap, and so can an agent on a computer where Telegram is signed in. Telegram and anyone who holds the bot token can read the messages.                                                                                                                                                                     |
| Paired phone            | Approve or Reject on the phone page, after you pair the phone, register its passkey and turn phone decisions on. | An agent that cannot reach the phone. An approval needs a signature from the phone's passkey, which asks for Face ID, Touch ID, a fingerprint or the screen lock. Approve appears only for a trade inside the phone cap you chose. | A relay host that serves a hostile page can show terms that differ from Stendar's, and can register its own passkey on a phone that has none. `stendar relay check-page` compares the page with the one your release expects, and [running your own relay](/guides/paired-phones/#choose-the-hosted-relay-or-your-own) makes you the relay host. |

None of them stops an agent that runs code as you from rewriting Stendar's own records, as the [security model](/guides/security/#agents-on-your-os-account) explains. What bounds all of them in the end is the exchange key and what it can reach. Connect a key that can trade but not transfer, on a [portfolio of its own](/guides/coinbase/#start-with-a-portfolio-for-stendar) that holds only what you are willing to lose.

### Require approval for each trade

To review each trade yourself, keep the default approval policy and leave standing authorizations unused. On an existing installation, check both settings at your terminal.

```bash
stendar policy show
stendar standing-authorizations list
```

Look for an `allow` rule or an active grant that covers the agent's orders. Either can let a proposal proceed without a fresh decision. The [policy](#policy) and [standing authorization](#standing-authorizations) sections explain how to change those settings. Use `stendar proposals list` to find proposals waiting for you.

## Decide proposals

```bash
stendar proposals list
stendar proposals decide <action-id> --approve
stendar proposals decide <action-id> --approve --pin-policy --approval-validity 4h
stendar proposals decide <action-id> --request-changes
stendar proposals decide <action-id> --reject
stendar proposals decide <action-id> --reject --cursor <cursor>
stendar proposals retry-routing <action-id>
```

`proposals list` shows the pending proposals assigned to you. `proposals decide` takes exactly one of `--approve`, `--request-changes`, and `--reject`. It reads up to ten pages of your assignment list to find the proposal. When the tenth page still names another, it prints `not_in_first_pages` with the cursor of the page it stopped at and exits `2`, and decides nothing. Pass that cursor as `--cursor` to read the next ten pages from there.

`--approve` runs only at a terminal. It shows the action ID, the proposal's title, each of its lines, its consequences, its fees, and when it expires. Every identifier is shown in full. Then it asks you to type `yes`. Long terms take more than one screen, and you press Enter to see the next one. Anything other than `yes` declines and decides nothing. Unless standard input and standard error are both a terminal, `--approve` declines with exit `2`. It also refuses `--automation` and `--secret-fd`, so you type the login passphrase at the same terminal. `--request-changes` and `--reject` need no terminal.

`--pin-policy` keeps the current policy revision for this approval. Emergency restrictions still override it.

`--approval-validity` takes `no-expiry` or a whole number followed by `m`, `h`, or `d`. Approval validity for exchange defaults to fifteen minutes. It never extends a plan, policy, or provider bound.

An approval never reserves capacity and never returns reusable authority. `proposals retry-routing` retries routing for a proposal that has no assignment yet.

### Decide several proposals at once

```bash
stendar proposals review
```

`proposals review` asks for your login passphrase once, then walks the proposals waiting on you, oldest first. For each one it shows the same terms as `proposals decide --approve`, then asks for one answer:

- `yes` approves that proposal.
- `reject` rejects it.
- `changes` requests changes to it.
- Enter, or any other answer of up to seven characters, skips it and decides nothing.

Ctrl-C, Ctrl-D, or `no` at a prompt that pages through a long proposal stops the review. An answer that holds a character the prompt did not show, such as a longer answer or a key that does not print, also stops it, and the command says it did not take that answer. Nothing is decided without its own answer, and there is no way to approve them all at once. Before it sends a decision, the command reads your assignment list again, up to ten pages, and checks that the proposal still has the terms it showed you. Each decision then signs that proposal's own decision challenge. An approval from `proposals review` uses your configured approval validity and does not pin the policy revision. To pin it or set a validity, use `proposals decide`.

After each answer the command prints what it decided. A proposal that changed or ended after its terms were shown is skipped with a line that says so, and so is one that policy or an emergency stop does not allow.

When the daemon no longer accepts your login session part way through, the command stops, says how many it decided, decides nothing more, and exits `2`. It stops the same way when the daemon refuses a decision challenge, which can mean that your session ended.

It also stops in these cases:

- The daemon says the decision material changed although the proposal it read again had not changed, which means this command and the daemon disagree on that material.
- You stop it.
- The daemon has not confirmed its clock.
- The terminal input cannot be read.
- The terms no longer fit the terminal.

Two of those stops name a challenge limit. One line says that the daemon already holds eight decision challenges open for you. A different line says that the daemon holds every challenge it has room for across everyone who decides there, and began none for the next proposal. Open challenges expire within two minutes, and a decision the daemon refuses spends the challenge it verified instead of holding it open. A request that does not prove it holds its challenge spends nothing, and that challenge stays open until it expires. Only the login session that began a challenge can present it. While the daemon has not confirmed its clock it keeps no sessions or challenges at all.

When it finishes, or stops for one of the reasons above, it prints a `reviewed` result with what it decided and skipped. A malformed daemon answer or a failed request also stops it with a line that says how many it decided, but without that summary. When the malformed answer is to a decision it sent, the line says that decision's outcome is unknown and names `stendar actions show` for it.

`proposals review` runs only at a terminal. Unless standard input and standard error are both a terminal, it prints `proposals-review-declined`, exits `2`, and decides nothing. It refuses `--automation` and `--secret-fd`. One run reads up to ten pages of waiting proposals, newest first, and walks those oldest first. When more wait, it says so, and you run it again for the rest. The oldest of them wait until a later run reaches them.

## Approve on a card in your agent's app

When a proposal needs your decision, Stendar can ask you on an approval card in the agent's app, such as Claude Code or Cursor. The card shows what the order buys or sells, each order line, what it debits, the fee, and when the request expires. Choose **Approve** or **Reject**. Your answer decides that one action. The audit log records it with the name and version the app reported.

Stendar shows a card only when all of these hold:

- The agent's credential holds the `actions:approve-on-card` scope. `stendar mcp setup` grants it by default, except to a client that you say no person watches on a [system service](/guides/mcp/#on-a-system-service). `stendar mcp remote add` grants it too, except on [the agent's own computer](/guides/agent-computer/).
- Card approvals are on for that credential, and their end time has not passed. [Turn card approvals on or off for one agent](#turn-card-approvals-on-or-off-for-one-agent) shows how.
- The app declared, when it connected, that it shows MCP elicitation forms or MCP Apps. Claude Desktop shows Stendar's card as an MCP App. [Connect an AI client](/guides/mcp/#approve-on-a-card) lists which card each app gets.

Otherwise the agent's result names `stendar proposals decide <action-id>` or your messaging channel, as before. Declining or dismissing the card decides nothing, and the action keeps waiting for you. You can decide a waiting proposal in the CLI. Telegram decisions follow the mode and cap you configured.

### Turn card approvals on or off for one agent

Each agent credential with `actions:approve-on-card` has its own card approval setting. The setting is on or off. While it is on, it can also hold a cap per card and an end time. Change it with the credential ID that `stendar credential list` shows:

```bash
stendar credential card-approvals <credentialId> --on
stendar credential card-approvals <credentialId> --on --cap 100 --for 8h
stendar credential card-approvals <credentialId> --off
```

Before the setting turns on, the command prints a warning. The warning says what the credential's holder could then approve: any trade, or a trade up to the cap that applies. It also says until when. `--cap` sets this agent's cap per card. `--for` sets how long the setting stays on, in minutes, hours, or days, up to `365d`. Without `--for`, it stays on until you turn it off. After the end time, a card from that agent decides nothing, the same as off.

The new setting applies to the agent's next card. The agent keeps its credential and token.

`--off` works for any unrevoked, unexpired credential, with or without `actions:approve-on-card`. When card approvals are already off, it changes nothing. While the daemon's clock is not trusted, `--on` refuses and says when to run it again, and `--off` still works. A setting that is on shows the state `unknown` until the clock is trusted, and no card from that agent can approve until then.

When you accept a scope change that adds or removes `actions:approve-on-card` for a credential, Stendar turns that credential's card approvals off in the same step and records the change in the audit log. After the scope comes back, turn them on again with `--on`.

These commands choose the setting for you when they issue the first credential for a name, which means the daemon lists no credential with that name for that OS account, revoked ones included. They print the setting they chose:

| Command                                                                     | Card approvals                                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `stendar mcp setup` for a watched client                                    | On, with no agent cap and no end time.                                                                        |
| `stendar mcp setup` for an unattended client                                | No card scope, so no card.                                                                                    |
| `stendar mcp setup` or `stendar mcp remote add` on the agent's own computer | No card scope, so no card.                                                                                    |
| `stendar mcp remote add`                                                    | Off. `--allow-card-approvals` turns them on, with `--card-cap <amount>` and `--card-for <duration>` optional. |
| `stendar credential issue` with `--scope actions:approve-on-card`           | Off.                                                                                                          |

When you run `stendar mcp setup` or `stendar mcp remote add` again for the same name, the command replaces every unrevoked credential that the daemon lists with that name for the same OS account, including an expired one, and revokes each. The agent's credential file is only a hint. The command revokes the credential the file names, and carries its setting over, only when the daemon lists it under that name and account. Before it revokes them, the command reads their card settings from the daemon. Without card flags, the new credential gets the strictest of those settings. If any was off, card approvals stay off. Otherwise the new credential gets the lowest agent cap and the earliest end time. If that end time has passed, card approvals stay off and the command exits `0`. Flags you give `remote add` win. When no flag applies and Stendar cannot read a replaced credential's setting from the daemon, card approvals stay off and the command exits `3`. The command names the version of each setting it read, and the daemon refuses the carry if one of those settings changed meanwhile, so the command leaves card approvals off, exits `3`, and asks you to run it again.

Card approvals also stay off when every credential the daemon lists under the name is revoked, so an agent that revokes its own credential does not get a first-time setting back. When the command cannot read the credentials under the name from the daemon, card approvals stay off even with flags, and the command exits `3` and names `stendar credential list` to check for credentials it may have left unrevoked. The command prints the setting it chose and why, and when card approvals stay off, it prints the command that turns them on.

`stendar credential list`, `stendar mcp remote list`, and `stendar doctor` show each agent's setting, its cap and its end time. A credential that held `actions:approve-on-card` before Stendar had this setting keeps card approvals on, with no agent cap and no end time.

### Cap what a card can approve

```bash
stendar approval-settings card-cap show
stendar approval-settings card-cap set --max 250
stendar approval-settings card-cap set --none
```

The shared card cap applies to every agent's cards. No shared cap is set by default. With `--max`, a card can approve only a trade whose worst-case notional is at most that amount. `--none` removes the shared cap. When an agent also has its own cap, the lower of the two applies. With neither cap set, a card can approve any trade the agent proposes. For a trade above the cap that applies, the card offers only Reject and names `stendar proposals decide <action-id>`, so you approve it in the CLI or your messaging channel.

:::caution[Agents on your OS account share their credentials]
On a same-user install, every agent runs as your OS account. An agent that can run shell commands could read another agent's credential file and answer cards with that agent's looser setting, such as one with no agent cap or no end time. The shared card cap applies to every card, whichever credential answers it. Set the shared cap to the most you would let any card approve.
:::

:::caution[What a card trusts]
Stendar cannot see your screen. It trusts a card answer because the answer comes back through the agent's app, and the app reports its own name, which Stendar records but cannot check. An app can also answer a card without showing it to you, such as through a Claude Code `Elicitation` hook. An agent that runs shell commands as you, such as Claude Code, Cursor, or Codex, could start its own MCP client with its credential, claim to be any app, and answer the card itself. Stendar would record that answer as yours. Bound this the way you bound the agent: keep standing authorizations and the card cap small, and connect a trade-only exchange key on a portfolio that holds only what you are willing to lose. If that is not enough, turn card approvals off for the agent with `stendar credential card-approvals <credentialId> --off`, and decide in the CLI or Telegram.
:::

## Review and cancel actions

```bash
stendar actions list
stendar actions list --state scheduled executing
stendar actions show <action-id>
stendar actions cancel <action-id>
```

An action is in one of these states: `awaiting_approval`, `scheduled`, `executing`, `succeeded`, `partially_succeeded`, `failed`, `denied`, `cancelled`, `reconciliation_required`, or `plan_stale`.

Cancelling an action before submission stops it and releases its reservation. After submission, Stendar makes one cancellation attempt, and the action keeps its fills and costs. Work that can no longer be cancelled returns `too_late`.

## Hold work across restarts

```bash
stendar restart-hold show
stendar restart-hold set --on
stendar restart-hold set --off
```

While the hold is set, unstarted work does not advance after a restart. Its reservations stay, and reconciliation continues.

## Standing authorizations

```bash
stendar standing-authorizations list
stendar standing-authorizations list --limit 20 --cursor <cursor>
stendar standing-authorizations request --file grant.json
stendar standing-authorizations revoke <id>
stendar standing-authorizations revoke <id> --cursor <cursor>
```

The list shows one page of grants, newest first, including revoked and expired ones. A page holds at most 50 grants unless you pass `--limit` from 1 to 100. The runtime returns fewer when a page would exceed its 64 KiB output bound. Pass the page's `nextCursor` as `--cursor` to read the next page. A cursor works only for the caller that received it, expires after ten minutes, and does not survive a daemon restart. `revoke` reads up to ten pages to find the grant. When the tenth page still names another, the command prints `not_in_first_pages` with the cursor of the page it stopped at, exits `2`, and revokes nothing. Pass that cursor as `--cursor` to `revoke` to read the next ten pages from there.

A request is a control-change request that the assigned human decides. When the route assigns it to you, you decide it in the same session.

A grant applies only to proposals made after it is accepted. Every wildcard and every unbounded amount in the grant must be explicit.

You choose every limit. The request file must name the per-action notional, the rolling notional, and the rolling count, each bounded or `unbounded`, and the CLI refuses a file that leaves one out. When the file has no expiry, the grant ends 30 days from now. A grant without an end needs `no_expiry` written in the file.

Before the request is created, and again when you accept one with `stendar requests decide <id> --accept`, the CLI lists every limit and the expiry with its exact end date, time, and zone. It reminds you that any agent with a shell on this OS account can use the grant.

Stendar guards against an accidental duplicate of one document: while an active standing authorization has a byte-identical document, it refuses a second one. The request keeps its expiry as a UTC time to the millisecond, so an expiry written in another zone or without milliseconds is the same expiry, and digits past the millisecond are dropped.

The guard is not a ceiling on how many standing authorizations you may hold. Documents that differ in any way, a different expiry millisecond included, are different grants, and each one you accept stays active alongside the others.

When an active, unexpired grant already has the document of the request, `requests decide --accept` shows no terms, names that grant, exits `2` with `requests-decide-declined` and the grant's ID in `sameTermsActive`, and leaves the request pending for you to reject. The daemon refuses that acceptance as `action_stale` too. When other pending requests have the same document, the command names each of them above the prompt. Once you accept one of them, Stendar refuses the others while its grant stays active. A revoked or expired grant does not count. The commands name only the pending requests you can open, which are the ones you made and the ones assigned to you. A pending request that an earlier Stendar build created is not named, but accepting it is still refused while a grant with its document is active.

`stendar standing-authorizations request` reads which grants and requests already have the document before it creates anything. That read writes nothing. When an active grant already has the document, the command creates no request, names that grant, and exits `2` with `same-terms-grant-active` and the grant's ID in `sameTermsActive`. When only other pending requests have it, the command names each of them above the prompt, then creates the request and accepts it. A grant that becomes active between that read and the acceptance still stops the acceptance: the command then withdraws the request it created, names that grant, and exits `2` with `requests-decide-declined`. When the withdrawal does not take, it prints the `stendar requests decide` command that rejects the request it created.

Names and IDs from the request, such as account and instrument IDs, appear in quotes, one per labelled row, with every character outside printable ASCII escaped. Each of those rows fits in 80 columns, so a value too long for its row is shortened to its start, `...`, and its end. A long list shows eight values and a count of the rest. Next to the prompt come a summary row for each list, such as `Accounts: 3 listed above`. After them come the sides, postures, limits, expiry, effect, subject, and workspace. So names and IDs in a request an agent wrote cannot add lines or hide them, and cannot push those terms off the screen.

With long lists, scroll up to read the accounts, instruments, and bindings. `stendar requests show <id>` prints the full request, with every value in full, including those after the eighth in a list and those shortened on screen.

At a terminal, each unbounded limit needs its own typed phrase unless you pass its `--confirm-no-*` flag. The command then asks for `yes`. The rows after the lists, each typed phrase, and the `yes` prompt must fit on one screen together. When they do not, the command says that the terminal is too small, exits `2`, and creates or accepts nothing. The [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply to each prompt.

These commands show no terms in the following cases:

- `stendar requests decide <id> --accept` needs a terminal for a standing authorization, because the agent may have written the request itself. Without one, the command shows no terms, says that a person must accept it at a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided, even when you pass `--confirm-no-*` flags. Stderr must be on the terminal too. When it is piped or redirected, the command shows no terms, says that the terms are shown only on a terminal, exits `2`, and leaves the request undecided.
- `stendar standing-authorizations request` at a terminal also needs stderr on the terminal. When it is piped or redirected, the command shows no terms, says that the terms are shown only on a terminal, exits `2`, and creates no request.
- When typed input keeps arriving before the terms or the prompt appear, both commands print `command-failed` with `STANDING_AUTHORIZATION_DECLINED` and exit `2`. `requests decide` leaves the request undecided, and `standing-authorizations request` creates no request.

When you create the request without a terminal, the CLI refuses an unbounded limit unless you pass its `--confirm-no-*` flag. An agent with a shell can pass that flag too.

Revocation stops unstarted work that relied on the grant. An agent sees only the grants that apply to it.

## Policy

```bash
stendar policy show
stendar policy show --revision 2
stendar policy request --file policy.json
stendar policy request --file policy.json --expected-revision 2
```

After enrollment, the default policy requires approval for every financial proposal. A matching standing authorization can supply that approval.

A policy has three rule kinds: `effect_rule`, `rolling_budget`, and `velocity`. When rules disagree, `deny` wins over `approval_required`, and `approval_required` wins over `allow`. A standing authorization never overrides `deny`.

A policy change applies only when the expected revision still matches the active revision.

## Emergency stop and resume

```bash
stendar emergency list
stendar emergency authority --capability resume --scope global
stendar emergency stop --scope global
stendar emergency resume --scope global
stendar emergency revoke-authority --capability resume --scope global
stendar emergency self-stop --principal-kind agent --principal-id <principal-id> --disable
```

The first human holds no emergency authority after enrollment. Obtain it with `stendar emergency authority`. Until you hold a stop or resume grant that covers the scope, `stendar emergency stop` and `stendar emergency resume` print `forbidden`, exit `2`, and name on stderr the `stendar emergency authority` command for that capability and scope. A resume where no stop is active prints `not_stopped`, exits `2`, and names `stendar emergency list` on stderr.

When another human asks for emergency authority and the request comes to you, `stendar requests decide <id> --accept` shows the capability, the scope, and the human the grant goes to, then asks you to type `yes`. It shows every ID in full, never shortened. The [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply. The command exits `2` with `requests-decide-declined` and leaves the request undecided in these cases:

- The terminal is too small to show these terms with the prompt on one screen. The command says so.
- The terminal is resized before you answer so that these terms no longer fit. The command says so and does not accept your `yes`.
- Stdin or stderr is not on a terminal. The command shows no terms.
- Typed input keeps arriving before the terms or the prompt appear.

A human holds at most one active emergency grant for each capability and scope. When the human the request names already holds one with the same capability and scope, `requests decide --accept` shows no terms, names that grant, exits `2` with `requests-decide-declined` and the grant's ID in `sameTermsActive`, and leaves the request pending for you to reject. The daemon refuses that acceptance as `action_stale` too. Other pending requests from that human for the same capability and scope appear above the prompt.

`stendar emergency authority` reads which grants the human already holds before it creates anything. That read writes nothing. When the human already holds an active grant with the capability and scope asked for, the command creates no request, names that grant, and exits `2` with `same-terms-grant-active` and the grant's ID in `sameTermsActive`. Other pending requests with the same capability and scope appear on stderr before it creates the request. A grant that becomes active between that read and the acceptance still stops the acceptance: the command then withdraws the request it created, names that grant, and exits `2` with `requests-decide-declined`. When the withdrawal does not take, it prints the `stendar requests decide` command that rejects the request it created.

`stendar emergency revoke-authority` revokes the active emergency grant that a human holds for the capability and exact scope you name. The grant is your own unless `--human <human-id>` names another human. Any human can revoke any human's grant, and the revocation takes effect at once without a request. The audit log records who revoked which grant. The command prints `revoked` and exits `0`, or prints `none_active` and exits `2` when that human holds no active grant with that capability and scope. For your own grant, stderr then names `stendar emergency list`, which shows the grants you hold. A grant with another capability or scope stays active, so a human who also holds a broader grant, such as one at `global`, can still stop or resume inside the revoked scope. Revoke that grant too to end the authority. To hold that authority again, ask for it with `stendar emergency authority`.

Without `--expected-version`, `stendar emergency self-stop` first tries at version `0`. When Stendar answers with another current version, the command tries once more at that version, so the setting ends as you asked unless another change lands between the two tries. With `--expected-version <n>`, it changes the setting only at version `n`. When the setting is at another version, or another change lands between the two tries, the command prints `version_conflict` with the current setting and exits `2`. Stderr then says whether self-stop is on, and names the command that changes it from the current version, or says that it is already as you asked.

A stop applies to one scope: self, workspace, connector, or global. `--scope` takes `global`, `workspace:<id>`, `connector:<bindingId>`, or `self:<agent|automation>:<principalId>`.

A stop is recorded first and takes effect at once: no in-scope work that has no submission attempt can start, and new proposals in its scope are durably denied. The stop then cancels that waiting work, one action at a time, and carries on when whoever sent it disconnects. A daemon that shuts down in between leaves the rest waiting. An action it cannot read or cancel stays held: it keeps waiting and cannot start while the stop is in force. `recordedAt` says when the stop was recorded. `cancelledActionCount` counts the actions whose audit records name this stop, and `cancelledActionIds` lists them when there are 1,000 or fewer. Both are `null` when the number is unknown because an action or the audit log could not be read or an action could not be cancelled, and when the answer repeats an earlier stop.

The audit log records the stop as `authority.emergency.stopped`, and each action that ended because of it as `action.execution.ended` with the ID of the stop as `restrictionId`. When two stops cover an action, its record names one of them. The log you read covers your own workspace. To count what a stop cancelled there, export the log with `stendar audit export` and count the `action.execution.ended` records whose `restrictionId` is that stop.

Resume runs no work and revives nothing the stop cancelled. It is refused while any action in its scope still waits, or Stendar cannot read what it needs to tell. The command then prints `work_waiting`, exits `2`, and the stop stays in force. `waitingActionIds` lists up to 1,000 of the actions of this scope that still wait. Run the stop again, then run the resume again. If one still waits, or you hold resume authority but no stop authority, cancel it with `stendar actions cancel <action-id>`. `unreadableActionIds` lists up to 100 actions of this scope whose stored record, claim or reservation cannot be read. `waitingActionCount` and `unreadableActionCount` give the full numbers. `unplacedActionCount` counts the actions that Stendar cannot place inside or outside this scope, because the stored connector, workspace or user of an action cannot be read. It names none of them, because they may belong to another scope. An action outside this scope never keeps the stop in force.

A resume repeated with the same idempotency key returns the same resume while its scope stays resumed. Once the scope is stopped again, that key is refused as reused and the scope stays stopped, so a late retry never lifts a stop it did not see. Resume again with a new key. A stop repeated with its key only reads. It answers `stopped` while that stop is in force and cancels nothing more. Once the stop is lifted, or its record cannot be read, it answers `needs_new_stop` with the reason `lifted` or `unreadable`, and only a stop with a new key stops the scope. A stop that someone lifts before its first answer is made gives that answer too. When both the stop and its audit record are lost, Stendar has no trace of the request, so the repeat is recorded as a new stop. `stendar emergency stop` and `stendar emergency resume` send a new key on each run. When Stendar refuses one as reused, the command prints `rejected`, exits `2`, and names `stendar emergency list` on stderr, so you can check the current stops before you run it again.

The terminal, the MCP server and the paired phone page say what a stop did in the same words. These examples show a stop at `global`:

| Answer                         | What Stendar says                                                                                                                                                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stopped`, with a number       | Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. It cancelled 3 actions.                                                 |
| `stopped`, number unknown      | Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. The number of actions it cancelled is unknown, and some may still wait. |
| `stopped`, repeated            | Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. Sending it again cancelled nothing, and some actions may still wait.    |
| `needs_new_stop`, `lifted`     | Someone lifted the stop of everything that this request recorded. This request holds nothing now.                                                                                                                                       |
| `needs_new_stop`, `unreadable` | Stendar cannot read the stop of everything that this request recorded, so it cannot tell whether that stop still holds. Nothing new was stopped.                                                                                        |
| `rejected`                     | The key of this request already belongs to a stop of another scope. Nothing new was stopped.                                                                                                                                            |
| `work_waiting`, waiting        | 2 actions still wait and could start after a resume. Each can be cancelled by itself, or by a new stop.                                                                                                                                 |
| `work_waiting`, unreadable     | 1 action waits with a stored record that Stendar cannot read. No command cancels it until what is stored is repaired.                                                                                                                   |
| `work_waiting`, unplaced       | Stendar cannot tell whether 1 action that waits belongs to this scope. While the record of an action can be read, cancelling it by itself ends it, and so does a stop of everything.                                                    |

A new stop cancels the waiting actions that Stendar can read.

Every agent can stop itself by default. An agent can never resume.

## Approval settings

```bash
stendar approval-settings show
stendar approval-settings set --key global --validity 30m
stendar approval-settings set --key effect_type:exchange --validity no-expiry
```

The setting applies globally or per effect type. It never extends a plan, policy, or provider bound.

## Books

```bash
stendar books orders
stendar books fills --limit 10
stendar books acquisitions --cursor <cursor>
stendar books fees
stendar books observations
```

A human reads every books fact in the workspace. An agent reads only facts linked to its own actions. An order is not settlement, and a fill is not a tax lot.

## Agent operations

An agent uses the generic protocol commands with an issued credential. Each command reads the credential secret from `--secret-fd`.

```bash
stendar describe exchange.plan --secret-fd 3
stendar invoke exchange.plan --secret-fd 3 --input '<plan-input-json>' --contract-version <version> --input-digest <input-digest> --output-digest <output-digest> --contract-digest <contract-digest>
stendar invoke action.propose --secret-fd 3 --idempotency-key <key> --request-id <request-id> --input '{"idempotencyKey":"<key>","callerRequestId":"<request-id>","planId":"<plan-id>","planDigest":"<plan-digest>"}' --contract-version <version> --input-digest <input-digest> --output-digest <output-digest> --contract-digest <contract-digest>
stendar wait action:<action-id> --secret-fd 3 --after <version> --for 15s
stendar query action.read --secret-fd 3 --contract-version <version> --contract-digest <contract-digest> --arguments '{"actionId":"<action-id>"}'
stendar operation-recover action.propose <key> --secret-fd 3
stendar invoke authority.emergency.stop --secret-fd 3 --input '<stop-input-json>' --contract-version <version> --input-digest <input-digest> --output-digest <output-digest> --contract-digest <contract-digest> --idempotency-key <key> --request-id <request-id>
```

`stendar describe` returns the contract version and the three digests that `invoke` and `query` need. `exchange.plan` returns a plan ID and a plan digest. `action.propose` turns that plan into one action. `stendar wait action:<action-id>` returns when the action record changes after the version you give.

A repeat of `action.propose` with the same idempotency key and the same plan returns the same action. The same key with a different plan fails, and so does the same key after a Stendar upgrade changed the `action.propose` contract digest, so a retry across an upgrade makes no second action. A plan makes at most one action: proposing a plan that already has an action under a new key returns that action with `replayed: true` and binds the new key to it, without evaluating policy again. `operation-recover` finds the action that a key is bound to, whichever contract digest the key was first used with.

The human grants an agent credential one or more scopes. These seven cover the financial operations:

- `exchange:plan` lets the agent call `exchange.plan` to build an inert plan with a preview and a policy expectation, and `exchange.quote.read` to read the venue's current bid and ask for a pair.
- `actions:propose` lets the agent propose a stored plan as an action.
- `actions:read` lets the agent read and list its actions and wait on an action record.
- `actions:cancel` lets the agent request cancellation of an action and withdraw a pending proposal.
- `standing-authorizations:read` lets the agent list the standing authorizations that apply to it.
- `actions:approve-on-card` lets the agent's app show you an approval card for its own proposal and relay your answer, while card approvals are on for the credential. See [Approve on a card in your agent's app](#approve-on-a-card-in-your-agents-app).
- `books:read` lets the agent list the books facts linked to its own actions.

An agent stops itself with `stendar invoke authority.emergency.stop` and needs no scope for it.
