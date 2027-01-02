---
title: Financial controls
description: Require approval before an agent trades, set standing authorizations for specific orders, and review decisions in Stendar.
sidebar:
  order: 1
---

This page covers who approves each proposal your agent makes: an assigned reviewer, a standing authorization, or a policy rule. It also covers how to review and stop work. [Live trading controls](/guides/live-controls/) covers the limits of each exchange connection, and a live order must pass both.

Before you turn on live trading, [check who can approve orders](#require-approval-for-each-trade) and [prepare to stop trading](#emergency-stop-and-resume).

An order plan shows the proposed terms and places no order. A proposal submits a plan for evaluation. If your policy allows it and the live controls pass, Stendar can send the order to the exchange. Stendar records proposals and decisions in the local audit log.

## How approvals work

Stendar denies proposals that your [policy](#policy) or [live controls](/guides/live-controls/) deny. For eligible proposals, an `allow` policy can let the order run without asking you. The default policy requires approval. When approval is required, a matching [standing authorization](#standing-authorizations), which is a grant with limits that you accept once at a terminal, supplies it automatically. Otherwise the proposal waits for a decision. The global approval route determines who receives it.

Decide a proposal assigned to you in the [Stendar CLI](#decide-proposals) or on an [approval card](#approve-on-a-card-in-your-agents-app) when your agent's app shows one. You can also decide through [Telegram](/guides/telegram-decisions/) or a [paired phone](/guides/paired-phones/) after you turn decisions on, subject to the cap you choose.

Each of these ways to approve protects against some agents and not others:

| Way to approve          | How you decide                                                                                                          | What it protects against                                                                                                                                                                                                           | What it does not protect against                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Standing authorization  | You accept its limits once, at a terminal. The grant can supply a required approval within those limits.                | This grant cannot authorize a trade outside its scope or above its limits.                                                                                                                                                         | Any agent with a shell on your OS account can use the grant up to its limits.                                                                                                                                                                                                                                                                          |
| Card in the agent's app | Approve or Reject on the card, if you turned card approvals on for that credential. The answer counts as your decision. | An agent that acts only through its tools in the app, because the answer comes back from the app's card, not from a tool the agent calls. The optional card caps, off by default, stop a card from approving a trade above them.   | An agent that can run code as you can answer the card itself, as the caution under [Approve on a card](#approve-on-a-card-in-your-agents-app) explains. Stendar counts that answer as your decision.                                                                                                                                                   |
| Stendar CLI             | `stendar proposals decide` or `stendar proposals review` at a terminal, with your login passphrase.                     | An agent that does not know your login passphrase or has no terminal. `--approve` refuses piped input.                                                                                                                             | An agent with a terminal tool or computer use can type the `yes`. An agent that runs as you can replace the `stendar` launcher and capture the passphrase when you type it.                                                                                                                                                                            |
| Telegram                | A tap on a decision message, after you turn Telegram decisions on.                                                      | An agent that cannot reach your Telegram account. Approve appears only for a trade inside the Telegram cap you chose.                                                                                                              | Anyone with your Telegram account can tap, and so can an agent on a computer where Telegram is signed in. Telegram and anyone who holds the bot token can read the messages.                                                                                                                                                                           |
| Paired phone            | Approve or Reject on the phone page, after you pair the phone, register its passkey and turn phone decisions on.        | An agent that cannot reach the phone. An approval needs a signature from the phone's passkey, which asks for Face ID, Touch ID, a fingerprint or the screen lock. Approve appears only for a trade inside the phone cap you chose. | A relay host that serves a hostile page can show terms that differ from Stendar's, and can register its own passkey on a phone that has none. `stendar relay check-page` compares the page with the one your installed CLI expects, and [running your own relay](/guides/paired-phones/#choose-the-hosted-relay-or-your-own) makes you the relay host. |

None of them stops an agent that runs code as you from rewriting Stendar's own records, as the [security model](/guides/security/#agents-on-your-os-account) explains. What bounds all of them in the end is the exchange key and what it can reach. Use a key that can trade but cannot transfer funds. Restrict it to a [dedicated account or portfolio](/guides/coinbase/#start-with-a-portfolio-for-stendar) that holds only what you are willing to lose.

### Require approval for each trade

To review trades yourself at the terminal, check these settings before you enable trading and after changing an agent's access.

```bash
stendar doctor
stendar policy show
stendar standing-authorizations list
stendar credential list
```

1. Check the [approval route](/guides/troubleshooting/#approval-route) in the doctor report. `route_set` means the global route sends financial proposals to you. If you see `route_missing`, the route may be absent or name another reviewer. Confirm who should decide before the owner changes it.
2. Check that the [policy](#policy) requires approval. An `allow` rule or a matching [standing authorization](#standing-authorizations) can let an order proceed without a fresh decision. Check every page of active grants.
3. Check each credential's [card approvals](#turn-card-approvals-on-or-off-for-one-agent). They start off for a new credential, and setup can carry an earlier setting over when it replaces one. While they are on, anyone holding that credential can answer a card without showing it to you, and Stendar counts the answer as your decision. Turn off card approvals for terminal review.
4. If you use [Telegram](/guides/telegram-decisions/#choose-a-mode) or a [paired phone](/guides/paired-phones/#set-what-a-phone-may-decide), select `notify` to keep decisions at the terminal.

An agent that can run commands on [your OS account](/guides/security/#agents-on-your-os-account) can still change local records. Keep the exchange key restricted to a dedicated account or portfolio.

## Decide proposals

Run `stendar proposals list` to see proposals assigned to you. For the three decisions below, replace `<action-id>` with the ID of a proposal on your list.

| Decision        | Command                                                  |
| --------------- | -------------------------------------------------------- |
| Approve         | `stendar proposals decide <action-id> --approve`         |
| Request changes | `stendar proposals decide <action-id> --request-changes` |
| Reject          | `stendar proposals decide <action-id> --reject`          |

`proposals decide` takes exactly one of `--approve`, `--request-changes`, and `--reject`. It reads up to ten pages of your assignment list to find the proposal. When the tenth page still names another, it prints `not_in_first_pages` with the cursor of the page it stopped at and exits `2`, and decides nothing. Pass that cursor as `--cursor` to read the next ten pages from there.

`--approve` runs only at a terminal. It shows the action ID, the proposal's title, each of its lines, its consequences, its fees, and when it expires. Every identifier is shown in full. Then it asks you to type `yes`. Long terms take more than one screen, and you press Enter to see the next one. Anything other than `yes` declines and decides nothing. Unless standard input and standard error are both a terminal, `--approve` declines with exit `2`. It also refuses `--automation` and `--secret-fd`, so you type the login passphrase at the same terminal. `--request-changes` and `--reject` need no terminal.

`--pin-policy` keeps the current policy revision for this approval. Emergency restrictions still override it.

`--approval-validity` takes `no-expiry` or a whole number followed by `m`, `h`, or `d`. Approval validity for exchange defaults to fifteen minutes. It never extends a plan, policy, or provider bound.

An approval never reserves capacity and never returns reusable authority.

If an action is `awaiting_approval` but missing from your list, it may belong to another reviewer or have no reviewer. [Check the global route](/guides/troubleshooting/#approval-route) and the action's status.

For a proposal that has never been assigned, get the action ID from the proposal result or `stendar actions list`. Once the global route is available, run `stendar proposals retry-routing <action-id>` with that ID. An `assignment-exists` result means the retry changed nothing. Ask the intended reviewer to confirm that the action appears in their `stendar proposals list`.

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

When a proposal needs your decision, Stendar can ask you on an approval card in the agent's app. The card shows what the order buys or sells, each order line, what it debits, the fee, and when the request expires. Choose **Approve** or **Reject**. Your answer decides that one action. The audit log records it under the agent's credential, with the name and version the app reported and the method `agent-app-card`. `stendar audit read` and `stendar actions show` give that method as `decisionMethod`, so a card answer never looks like a decision made with your login passphrase, in Telegram or on a paired phone. An agent credential with `audit:read` can read the records of the card answers that came through it.

Stendar shows a card only when all of these hold:

- The agent's credential holds the `actions:approve-on-card` scope.
- [Card approvals](#turn-card-approvals-on-or-off-for-one-agent) are on for that credential, and any end time is still in the future.
- The app reports that it supports MCP elicitation forms or MCP Apps. [Connect an agent client](/guides/mcp/#approve-on-a-card) describes the available cards.

Otherwise the agent's result names `stendar proposals decide <action-id>` or your messaging channel, as before. Declining or dismissing the card decides nothing, and the action keeps waiting for you. You can decide a waiting proposal in the CLI. Telegram decisions follow the mode and cap you configured.

### Turn card approvals on or off for one agent

Card approvals start off for every new credential. Use the credential ID from `stendar credential list`. Check the settings even if you never turned on card approvals yourself, because earlier versions of `stendar mcp setup` turned them on for a watched client. A credential whose cards are on keeps them on until you turn them off.

- Turn off card approvals with `stendar credential card-approvals <credentialId> --off`.
- To allow cards, the credential needs `actions:approve-on-card`. For example, `stendar credential card-approvals <credentialId> --on --cap 100 --for 8h` sets a per-card cap of 100 USD for eight hours.

Before the setting turns on, the command prints a warning. The warning says what the credential's holder could then approve: any trade, or a trade up to the cap that applies. It also says until when. `--cap` sets this agent's cap per card. `--for` sets how long the setting stays on, in minutes, hours, or days, up to `365d`. Without `--for`, it stays on until you turn it off. After the end time, a card from that agent decides nothing, the same as off.

The new setting applies to the agent's next card. The agent keeps its credential and token.

`--off` works for any unrevoked, unexpired credential, with or without `actions:approve-on-card`. When card approvals are already off, it changes nothing. While the daemon's clock is not trusted, `--on` refuses and says when to run it again, and `--off` still works. A setting that is on shows the state `unknown` until the clock is trusted, and no card from that agent can approve until then.

When you accept a scope change that adds or removes `actions:approve-on-card` for a credential, Stendar turns that credential's card approvals off in the same step and records the change in the audit log. After the scope comes back, turn them on again with `--on`.

These commands choose the setting for you when they issue the first credential for a name, which means the daemon lists no credential with that name for that OS account, revoked ones included. They print the setting they chose:

| Command                                                                     | Card approvals                                                                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `stendar mcp setup` for a watched client                                    | Off.                                                                                                          |
| `stendar mcp setup` for an unattended client                                | No card scope, so no card.                                                                                    |
| `stendar mcp setup` or `stendar mcp remote add` on the agent's own computer | No card scope, so no card.                                                                                    |
| `stendar mcp remote add`                                                    | Off. `--allow-card-approvals` turns them on, with `--card-cap <amount>` and `--card-for <duration>` optional. |
| `stendar credential issue` with `--scope actions:approve-on-card`           | Off.                                                                                                          |

When you run `stendar mcp setup` or `stendar mcp remote add` again for the same name, the command replaces every unrevoked credential that the daemon lists with that name for the same OS account, including an expired one, and revokes each. The agent's credential file is only a hint. The command revokes the credential the file names, and carries its setting over, only when the daemon lists it under that name and account. Before it revokes them, the command reads their card settings from the daemon. Without card flags, the new credential gets the strictest of those settings. If any was off, card approvals stay off. Otherwise the new credential gets the lowest agent cap and the earliest end time. If that end time has passed, card approvals stay off and the command exits `0`. Flags you give `remote add` win. When no flag applies and Stendar cannot read a replaced credential's setting from the daemon, card approvals stay off and the command exits `3`. The command names the version of each setting it read, and the daemon refuses the carry if one of those settings changed meanwhile, so the command leaves card approvals off, exits `3`, and asks you to run it again.

Card approvals also stay off when every credential the daemon lists under the name is revoked. When the command cannot read the credentials under the name from the daemon, card approvals stay off even with flags, and the command exits `3` and names `stendar credential list` to check for credentials it may have left unrevoked. The command prints the setting it chose and why, and the command that turns card approvals on, or off when it carried over a setting that is on.

`stendar credential list`, `stendar mcp remote list`, and `stendar doctor` show each agent's setting, its cap and its end time. A credential that held `actions:approve-on-card` before Stendar had this setting keeps card approvals on, with no agent cap and no end time.

### Cap what a card can approve

Read the current cap with `stendar approval-settings card-cap show`. To set a 250 USD cap, run `stendar approval-settings card-cap set --max 250`. To remove it, use `stendar approval-settings card-cap set --none`.

The shared card cap applies to every agent's cards. No shared cap is set by default. With `--max`, a card can approve only a trade whose worst-case notional is at most that amount. `--none` removes the shared cap. When an agent also has its own cap, the lower of the two applies. With neither cap set, a card can approve any trade the agent proposes. For a trade above the cap that applies, the card offers only Reject and names `stendar proposals decide <action-id>`, so you approve it at the terminal, in Telegram or on your paired phone.

:::caution[Agents on your OS account share their credentials]
On a same-user install, every agent runs as your OS account. An agent that can run shell commands could read another agent's credential file and answer cards with that agent's looser setting, such as one with cards on, no agent cap or no end time. Leaving cards off for one agent does not stop it from using another agent's credential. The shared card cap applies to every card, whichever credential answers it. Set the shared cap to the most you would let any card approve.
:::

:::caution[What a card trusts]
Stendar cannot see your screen. It trusts a card answer because the answer comes back through the agent's app, and the app reports its own name, which Stendar records but cannot check. An app can also answer a card without showing it to you, such as through a Claude Code `Elicitation` hook. An agent that runs shell commands as you, such as Claude Code, Cursor, or Codex, could start its own MCP client with its credential, claim to be any app, and answer the card itself. Stendar would count that answer as your decision, and its record would show only that the answer came from the agent's app. Keep standing authorizations and the card cap small. Restrict the trade-only exchange key to a dedicated account or portfolio that holds only what you are willing to lose. If that is not enough, turn card approvals off for the agent with `stendar credential card-approvals <credentialId> --off`, and decide in the CLI or Telegram.
:::

## Review and cancel actions

Run `stendar actions list` to find an action, then `stendar actions show <action-id>` to see its state and attempts. You can filter the list by state, for example `stendar actions list --state scheduled executing`. [What an order's record proves](/guides/live-controls/#what-an-orders-record-proves) explains each state.

Run `stendar actions cancel <action-id>` to request cancellation. The result depends on the action's state and whether it has a recorded submission attempt.

- `terminal` means the action has already ended. Stendar records no new request.
- `stopped` means Stendar stopped the action before a submission attempt and released its reservation.
- `requested` means Stendar recorded a request after a submission attempt. `already_open` means a request is pending. Neither confirms that the exchange received a cancellation.

Stendar makes at most one cancellation attempt per request. If the order finishes first, Stendar can mark the request `too_late` without contacting the exchange to cancel it. Check `stendar actions show <action-id>` and the order on your exchange. Fills and costs still count.

## Hold work across restarts

Run `stendar restart-hold show` to check the hold. To prevent unstarted work from advancing after a restart, run `stendar restart-hold set --on`. Reservations stay in place and reconciliation continues. When you want work to advance again, run `stendar restart-hold set --off`.

## Standing authorizations

Run `stendar standing-authorizations list` to review grants. For a later page, use `stendar standing-authorizations list --limit 20 --cursor <cursor>`.

- To request a grant, use `stendar standing-authorizations request --file grant.json`.
- To end a grant, use `stendar standing-authorizations revoke <id>`.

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

Read the active policy with `stendar policy show` or an earlier one with `stendar policy show --revision 2`. To propose a change, use `stendar policy request --file policy.json`. Add `--expected-revision 2` if the change should apply only to revision 2.

After enrollment, the default policy requires approval for every financial proposal. A matching standing authorization can supply that approval.

A policy has three rule kinds: `effect_rule`, `rolling_budget`, and `velocity`. When rules disagree, `deny` wins over `approval_required`, and `approval_required` wins over `allow`. A standing authorization never overrides `deny`.

A policy change applies only when the expected revision still matches the active revision.

## Emergency stop and resume

A stop blocks new proposals in its scope and cancels work with no submission attempt. An order with a recorded attempt can still settle on your exchange.

### Prepare before trading

Run `stendar emergency list` to see your grants and active stops. The first user starts with no emergency grants. Stopping and resuming require separate permissions. A person with a stop grant can stop work in its scope. Only the [installation owner](/guides/troubleshooting/#installation-owner) can resume, and the owner also needs a resume grant covering that scope.

Run `stendar routes list` before requesting a grant. The `execution_controls` route takes precedence over the global route for emergency grants. The installation owner must be assigned the request to accept it. A global `route_set` in `stendar doctor` alone cannot confirm that assignment.

If you are the owner and manage both permissions for the whole installation, request each missing permission at your terminal. When the request is assigned to you, the command can accept it in the same session.

```bash
stendar emergency authority --capability stop --scope global
```

```bash
stendar emergency authority --capability resume --scope global
```

The command can exit successfully with `emergency-authority-pending`. A pending request grants no authority. Use `stendar requests show <request-id>` to check the returned request ID.

- **If the request is unassigned**, make sure the applicable route points to the owner. The owner can then run `stendar requests decide <request-id> --accept` at the terminal to retry routing and [review the terms](/guides/cli/#accept-a-request-at-the-terminal). If the retry returns `forbidden`, the request stays pending. The owner needs permission to manage routes before trying again.
- **If the request is assigned to someone else**, changing the route or retrying cannot transfer it. Have the assigned reviewer reject it or wait for it to expire. Confirm the route points to the owner before requesting a replacement.

Before trading, run `stendar emergency list` and verify that each grant is active for the scope you need. If `stendar emergency stop` or `stendar emergency resume` refuses the action because you lack authority, it prints the command to request that authority.

### Stop trading

To stop all work in the installation that has no submission attempt, run this command.

```bash
stendar emergency stop --scope global
```

The stop holds every action in its scope that has no submission attempt, so none of them can start, also after a resume. Stendar then cancels them. The answer names up to 100 that it has cancelled in `cancelledActionIds`. When `coversUnlistedActions` is `true`, the list can be incomplete, and the daemon goes on cancelling what the stop holds. Until then, `stendar actions show <id>` prints the blocker `EMERGENCY_STOP` for such an action. To trade on it again, make a new proposal once no stop covers it.

Each successful run of the CLI command sends a fresh key and records a new stop. Its answer names only cancelled actions that this stop covers, which can include some that the daemon cancelled in the meantime. When Stendar returns a recorded stop for the same `idempotencyKey` with `replayed: true`, both fields are `null`.

The audit log holds one `action.execution.ended` record for each cancelled action. `stendar audit read` lists these records without their evidence. To see which stop cancelled an action, log in and run `stendar audit export`. In the exported file, the record's evidence holds the `actionId` and the stop's `restrictionId`. If another stop holds the action too, the record can name that stop.

Check the stop with `stendar emergency list`. Review [orders that can still settle](/guides/live-controls/#what-an-orders-record-proves) and check your exchange. Do not repeat an order while its outcome is uncertain.

### If a stop fails

`stendar emergency stop` tells you which of these two things happened.

- **Stendar could not record the stop.** This stop stopped nothing. A stop that was already in force still holds. Try again. If it keeps failing, run `stendar daemon stop` to keep everything from starting, and cancel open orders at your exchange.
- **Stendar does not know whether it recorded the stop.** It may be in force. Check with `stendar emergency list`. If that fails too, run `stendar daemon stop`, then `stendar daemon start`, and check again. If the stop is not listed, send the stop again. Approved work can start before that.

`stendar invoke authority.emergency.stop` tells you the same. It exits `2` when it stopped nothing and `6` when the stop may be in force. An earlier call with the same idempotency key can have recorded a stop, so check the list. Log in and run `stendar emergency list`, or use the agent's credential:

```text
stendar describe authority.emergency.list --secret-fd 3
stendar query authority.emergency.list --secret-fd 3 --contract-version <version> --contract-digest <contract-digest>
```

`stendar describe` prints the `contractVersion` and the `contractDigest` that `stendar query` needs. The answer names the scope of each stop in force as its `scopeKey`. If yours is not there, the answer to your stop decides which key to use:

- If Stendar could not record the stop, or does not know whether it did, send the stop again with the same idempotency key.
- If the answer is `needs_new_stop`, Stendar recorded a stop with that key and someone lifted it since. Repeating the key stops nothing. To stop again, send the stop with a new idempotency key.

### Resume trading

After resolving the cause, log in as the installation owner. Run `stendar emergency list` and check that you have resume authority for the stopped scope. Resume the exact scope shown. To lift a global stop, run the following command.

```bash
stendar emergency resume --scope global
```

Resuming leaves cancelled work cancelled. An action that a stop holds and that is still open cannot start after the resume either: `stendar actions show <id>` prints the blocker `EMERGENCY_STOP`, and `stendar proposals list` leaves it out. If you answer an older card, button or prompt for it, Stendar refuses an approval. The refusal usually says that a stop holds it, but it can give another reason. Make a new proposal instead. Other stops stay in effect.

If the daemon cannot read a record it needs to check for a stop, it does not start, approve or offer the actions that the record concerns. `stendar actions list` still shows them, with the blocker `EMERGENCY_STOP_UNKNOWN`. You can still cancel an action.

### Limit emergency authority

For a narrower scope, replace `global` with `workspace:<id>`, `connector:<bindingId>`, or `self:<agent|automation>:<principalId>`. An agent can stop itself by default. Only the owner can lift that stop.

To revoke a grant, use `stendar emergency revoke-authority --capability <stop|resume> --scope <scope>`. This takes effect immediately for the exact permission and scope. Add `--human <human-id>` to name another holder. Check for broader grants that still cover that scope.

See `stendar emergency --help` for the available commands and `stendar emergency self-stop --help` for changing whether an agent can stop itself.

## Approval settings

Read the current settings with `stendar approval-settings show`. Use `stendar approval-settings set --key global --validity 30m` to set a 30-minute default. For an exchange-specific setting, replace `global` with `effect_type:exchange`.

You can set validity to `no-expiry`. Even then, approval never extends a plan, policy, or provider bound.

## Books

Use `stendar books orders`, `stendar books fills`, `stendar books acquisitions`, `stendar books fees`, or `stendar books observations`. Use `--limit 10` to read ten records at a time and `--cursor <cursor>` to continue.

A human reads every books fact in the workspace. An agent reads only facts linked to its own actions. An order is not settlement, and a fill is not a tax lot.

## Agent operations

An agent uses the generic protocol commands with an issued credential. Each command reads the credential secret from `--secret-fd`.

These are command templates. Choose the operation you intend to run and replace each value in angle brackets. Proposing a plan can place a live order immediately.

```text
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

Each credential's scopes determine which operations it can use.

- `exchange:plan` lets the agent call `exchange.plan` to build an inert plan with a preview and a policy expectation, and `exchange.quote.read` to read the venue's current bid and ask for a pair.
- `actions:propose` lets the agent propose a stored plan as an action.
- `actions:read` lets the agent read and list its actions and wait on an action record. An [owner association](/guides/cli/#let-an-agent-credential-read-the-owners-view) can extend `action.read` and `action.list` to the workspace.
- `actions:cancel` lets the agent request cancellation of an action and withdraw a pending proposal.
- `standing-authorizations:read` lets the agent list the standing authorizations that apply to it.
- `actions:approve-on-card` lets the agent's app show you an approval card for its own proposal and relay your answer, while card approvals are on for the credential. See [Approve on a card in your agent's app](#approve-on-a-card-in-your-agents-app).
- `books:read` lets the agent list the books facts linked to its own actions.

An agent stops itself with `stendar invoke authority.emergency.stop` and needs no scope for it. See [If a stop fails](#if-a-stop-fails).
