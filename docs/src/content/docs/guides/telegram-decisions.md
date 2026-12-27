---
title: Telegram decisions
description: Create a Telegram bot, connect it to Stendar, choose what a tap can decide, understand the weakness, and replace the bot token.
sidebar:
  order: 19
---

Connect a Telegram bot you own to your Stendar daemon. The bot sends you a private message when a proposal waits for your decision. Telegram starts in `notify` mode. If you turn decisions on, proposal messages can include **Approve** or **Reject** buttons.

You need Stendar set up with the daemon running, and a Telegram account on a phone or another device you control.

Even in `notify` mode, Telegram can read the [proposal terms in the message](#what-a-message-shows). Anyone with access to your Telegram account can tap a decision button. Read [what a Telegram decision trusts](#the-weakness) before you enable buttons.

On a [headless Linux server](/guides/headless-server/#approve-for-unattended-agents-with-telegram), Telegram is the place to decide proposals from agents that nobody watches.

On [an agent's own computer](/guides/agent-computer/#approve-in-telegram), Telegram lets you decide when you are not at that computer.

Telegram handles proposals. Use the CLI to decide control-change and connection requests, or to issue an emergency stop, as [Financial controls](/guides/financial-controls/) describes.

The daemon reaches Telegram only through outbound HTTPS to `api.telegram.org`. It opens no listener, and no Stendar-run service sees your bot token or your taps. The bot token stays in Stendar's protected secret custody.

## Create the bot

Telegram's [bot features page](https://core.telegram.org/bots/features#botfather) describes `@BotFather`, the Telegram account that creates bots.

1. Open a chat with `@BotFather` in Telegram and send `/newbot`.
2. Choose a display name, then a username. The username must end in `bot`, such as `my_stendar_bot`.
3. Save the token that `@BotFather` sends you. Anyone who holds this token controls the bot.

Use this bot only for Stendar. Do not set a webhook on it or give its token to another integration. Stendar refuses a bot that has a webhook set, and it pauses decisions when it finds that someone else polls the bot.

Enter the token only at Stendar's prompt or on an inherited file descriptor. Never paste the token into a chat or share it with an agent.

## Connect the bot

Start the [Stendar daemon](/getting-started/#5-check-the-daemon) if it is down. Have your Stendar login passphrase and your bot token ready. Keep Telegram open on your phone or another device you control, especially if you plan to enable decision buttons.

In your Stendar terminal, run:

```bash
stendar messaging telegram connect
```

1. Enter your Stendar login passphrase when the command asks for it.
2. Enter the bot token. The command reads it without echo. To pass it on a descriptor instead, add `--bot-token-fd <fd>`. Stendar never reads the token from an argument or the environment.
3. Stendar checks the token with Telegram. It refuses a token that Telegram rejects and a bot that has a webhook set.
4. The command prints a link, `https://t.me/<bot username>?start=<code>`, and the manual form `/start <code>`. Open the link and tap Start, or send the manual form to your bot in a private chat. The code works once, for ten minutes. Stendar accepts it only in a private chat, and a wrong code gets no reply.
5. Return to the terminal. The command shows the Telegram name and user ID that sent the code. Confirm only if they identify your account.

Answer in a terminal window large enough to show the account and the prompt on one screen. The confirmation follows [Answer a prompt at the terminal](/guides/cli/#answer-a-prompt-at-the-terminal), which covers typed-ahead input, terminal size, and stderr. Without a terminal, pass `--confirm-account <Telegram user ID>` with the exact matching ID.

You can connect one Telegram messaging channel. Proposals arrive without decision buttons until you change its mode.

Check the channel with:

```bash
stendar messaging status
```

It shows the channel's state, decision mode, approval cap, last successful poll, and any conflict. `stendar doctor` also adds one line for an open messaging channel with its state, mode, the time since the last successful poll, any conflict, and one next step.

An agent credential that holds `messaging:read` can run `stendar messaging status --credential <name>` without the login passphrase, as [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) describes.

If the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT` after it may have started the connect, the confirm or a decisions change, or the connection to the daemon is lost after Stendar sent it, the command prints `outcome-unknown` with that code or `CONNECTION_LOST`, exits `6`, and says the change may still complete. Check it with `stendar messaging status`. Do not run the command again while the change may still complete. When a token replace or a disconnect loses its answer and the stored channel does not show the change within 30 seconds, the command prints `replace-unconfirmed` or `disconnect-unconfirmed` instead, exits `6`, and names the same check.

## Choose a mode

After `stendar messaging status` shows the channel as active, choose what its proposal messages can do. Keep `notify` if you want to read the messages and decide at the terminal.

```text
stendar messaging telegram decisions --mode <notify|reject|approve-and-reject> [--cap <usd|no-limit>] [--accept-weakness] [--confirm-no-per-action-limit]
```

| Mode                 | What a proposal message carries                                              |
| -------------------- | ---------------------------------------------------------------------------- |
| `notify`             | No buttons. The message names `stendar proposals list`.                      |
| `reject`             | A Reject button.                                                             |
| `approve-and-reject` | Approve and Reject buttons. Approve appears only for a plan inside your cap. |

The Telegram cap applies to each approval. It does not limit how many proposals someone can approve. Review [rolling limits](/guides/live-controls/#capability-controls) for the connection before enabling approvals.

`approve-and-reject` needs `--cap`. It takes a positive USD amount of worst-case notional per action, or `no-limit`. The other modes refuse `--cap`. A plan above the cap gets no Approve button, and its message says that Approve is above your Telegram approval cap. Choose a cap you would accept losing to someone who controls your Telegram account. Stendar sets no default. `--cap no-limit` stores an unbounded cap. With it, every plan whose message shows all its terms gets an Approve button, and the weakness statement adds that approvals from Telegram have no per-action limit. After you confirm the weakness statement, type `no per-action limit`. Without a terminal, pass `--confirm-no-per-action-limit`. Moving from no limit to a cap is a reduction.

Before a change that turns on a decision, such as reject mode, approve mode, or a higher cap, the command prints the weakness statement and asks you to confirm. Without a terminal, pass `--accept-weakness`. At a terminal, the confirmation follows the same [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) as the account confirmation, and the weakness statement, its prompt, and the no-limit phrase prompt must fit on one screen together. When typed input keeps arriving before the statement or a prompt appears, the command changes nothing. Lowering the mode or the cap prints nothing extra. Every change needs your login passphrase and a fresh challenge that Stendar binds to the exact settings. A change the daemon refuses after it verifies that challenge spends it, so the next attempt begins a new one.

When you change the mode or the cap, Stendar sends a fresh message for each waiting proposal whose buttons change, with the buttons that the new settings allow. It edits the old message to say that a newer message replaces it and removes its buttons.

Your agent cannot see or change these settings. An agent that proposes a plan gets the same tools and results whether or not a messaging channel exists. Its guidance for a proposal that awaits approval says that a human decides with `stendar proposals decide <actionId>`, or in a messaging channel if one offers this decision.

## The weakness

`stendar messaging telegram decisions` prints this statement before it turns a decision on. The last sentence, with your cap, appears only for `approve-and-reject` mode:

> Telegram decisions are weaker than the CLI. A tap proves only that someone with access to your Telegram account tapped. Telegram can read these messages. Anyone who holds your bot token can read them, block them, send messages as your bot, and may be able to change what a sent message says. If Telegram is signed in on the computer where Stendar runs, an agent on that computer can tap Approve for you, so Telegram adds no protection. Approvals from Telegram are limited to {cap} USD worst-case notional per action.

A CLI decision needs your login passphrase. A tap needs only your Telegram account. Stendar records each tap decision in audit with the method class `messaging-activation`, the channel kind, and the messaging channel ID, so a Telegram decision never looks like a CLI decision.

Stendar accepts these limits:

- Someone who controls both your agent and your Telegram account can approve many proposals, each under the cap. Stendar has no rolling cap for Telegram approvals.
- Telegram can read every message.
- Anyone who holds the bot token can read and block messages and send messages as the bot. That person cannot approve, because a decision needs your tap, delivered to your daemon's own poll, on the message that carries the button.
- Someone who holds the bot token may be able to edit the text of a sent message. The cap bounds what a misleading message can approve. When Stendar finds a sign that someone else holds the token, it pauses decisions.

Keep Telegram signed out on the computer where Stendar runs if you turn decisions on.

## What a message shows

Each message is plain text. Stendar sends it protected from forwarding and saving, with link previews off. A proposal message shows a heading, the plan's title, each line of the plan's terms, the plan's expiry, and the next step. It never shows account IDs, wallet addresses, balances, action IDs, digests, or text that an agent wrote.

When a plan values USDC at one US dollar, its terms include a `USDC valuation` line that says so and names `stendar valuation parity off`, so a message that carries Approve always shows it.

When a message with every terms line would exceed Telegram's 4,096-character limit, Stendar drops all the terms lines and says that the terms are too long to show. That message never carries Approve.

Stendar sends these messages:

| Message                                                              | When                                                                                                        |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `Stendar: a proposal waits for your decision`                        | A proposal waits on you. It carries the buttons that your mode and cap allow.                               |
| `Stendar: this proposal no longer waits for your decision`           | Stendar edits the message when the proposal ends. It shows the result and removes the buttons.              |
| `Stendar: a newer message replaces this one`                         | Stendar edits the message when its buttons stop working and a fresh message takes its place.                |
| Paused notice                                                        | A conflict holds. The message has no buttons and names the token replace step and `stendar proposals list`. |
| `Stendar: Telegram was disconnected, so this message has no buttons` | Stendar edits each open message when you disconnect.                                                        |

A result shows one of: approved, rejected, changes requested, expired, cancelled, stopped by an emergency stop, or no longer waits on you. You see the same result whether the proposal ended by your tap, in the CLI, by expiry, or by the agent's cancel.

When an emergency stop is why a proposal never starts, its message says so, says that it must be proposed again, and loses its buttons. That holds even while Stendar still lists the proposal as waiting, and after the stop is lifted. While `stendar proposals list` still shows it, you can reject it with `stendar proposals decide`.

## Decide from Telegram

Tap a button on the newest message. Telegram shows the answer, and Stendar edits the message to show the result without buttons.

Stendar runs every check that a CLI decision runs, including expiry, emergency stops, current policy, and the plan's exact terms. A tap decides exactly the plan that its message showed. If the plan changes, the old buttons stop working and a fresh message arrives.

| Answer                                                                                                                                         | Meaning                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Approved.` or `Rejected.`                                                                                                                     | The decision landed.                                                                                                      |
| `This proposal was already decided. Nothing changed.`                                                                                          | Someone decided it first, in Telegram or in the CLI.                                                                      |
| `This button no longer works. Use the newest message or stendar proposals list.`                                                               | The button retired. Use the newest message.                                                                               |
| `This proposal changed or ended. Nothing was decided.`                                                                                         | The proposal moved on after the message was sent.                                                                         |
| `This proposal expired. Nothing was decided.`                                                                                                  | The plan's expiry passed.                                                                                                 |
| `Your Telegram decision settings do not allow this. Nothing was decided.`                                                                      | Your mode or cap no longer allows this button's outcome, decisions are paused by a conflict, or current policy denies it. |
| `Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.` | An emergency stop covered the plan while it waited. The answer stays the same after the stop is lifted.                   |
| `Stendar cannot read what it stored about this proposal. Nothing was decided.`                                                                 | A record that this decision needs is damaged. The daemon's log has a warning.                                             |
| `Stendar cannot trust its clock right now. Try again in a minute.`                                                                             | Stendar has not confirmed its clock, such as after a wake.                                                                |
| `This button cannot decide anything.`                                                                                                          | Stendar refused the tap and gives no detail.                                                                              |

A tap from any Telegram account other than yours gets `This button cannot decide anything.`, and Stendar records it in a bounded `messaging.tap.refused` audit record.

## Sleep and restart

Stendar sends and reads Telegram only while the daemon runs. While the daemon is stopped or the computer sleeps, no message arrives and no tap is read. Telegram can hold an unread tap for up to 24 hours, so Stendar retires old buttons instead of acting on a late tap.

- **Restart.** Buttons from before a daemon restart stop working. After the restart, Stendar sends a fresh message for each waiting proposal and edits the old one.
- **Sleep.** After the computer wakes, Stendar's clock check reports the gap, and every earlier button stops working. A tap made while the computer slept decides nothing. Once Stendar confirms its clock again, Stendar sends a fresh message.
- **Polling gap.** When Stendar has not reached Telegram for more than 120 seconds, every earlier button stops working. Until polling works again, new messages carry no buttons. Then Stendar sends a fresh message with buttons.
- **Expiry.** A plan whose expiry passes while the computer sleeps fails closed. A late tap decides nothing.

A failed send or edit never decides, expires, or changes a proposal. The proposal keeps waiting in the CLI.

## Replace the bot token

Replace the token when you think someone else has it, or when Stendar reports a conflict.

1. In `@BotFather`, get a new token for the same bot. Telegram's bot features page says to use `/token` to generate a new token when one is compromised or lost.
2. Run:

   ```bash
   stendar messaging telegram token replace
   ```

   The command reads the new token without echo, or from `--bot-token-fd <fd>`. The token must belong to the same bot.

The messaging channel keeps your Telegram account and your decision settings, and the previous token leaves custody. When Telegram still accepts the previous token, as it does when you pass the same token, the command warns that anyone who holds that token can still read and edit the bot's messages. Revoke it in `@BotFather` and replace the token again.

### Conflicts

A conflict means that someone else polls the bot or set a webhook on it. Stendar then removes the buttons from its messages, pauses Telegram decisions, and sends messages without buttons that name the next step. Your decision settings stay as set. `stendar messaging status` shows the conflict, and its next step is to revoke the token in `@BotFather` and run `stendar messaging telegram token replace`. A successful replace clears the conflict, and fresh messages carry buttons again. Deleting the webhook alone does not clear it.

A conflict before you confirm the Telegram account ends the connect. Revoke the token and connect again with the new one.

## Disconnect

```bash
stendar messaging telegram disconnect
```

Stendar edits each open message to say that Telegram was disconnected, removes the buttons, ends the messaging channel, and deletes the bot token from custody. A later tap decides nothing. For a channel that is still connecting, the command cancels the connect. After you disconnect, revoke the token in `@BotFather` if you no longer use the bot.

Decide waiting proposals in the CLI with `stendar proposals list` and `stendar proposals decide`. See [CLI commands](/guides/cli/).
