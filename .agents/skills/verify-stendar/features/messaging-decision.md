# Telegram messaging channel

The enrolled human connects a Telegram bot that they own. The CLI reads the bot token from a descriptor, prints a link and the manual `/start` form with a single-use start code, and follows the messaging channel until the start code arrives. The Telegram user who sends that code in a private chat becomes the enrolled account after the human confirms the account ID. A stranger's wrong code changes nothing and gets no reply.

Once the channel is active, the human gets one plain-text notice for each proposal that waits on them. It shows the plan's terms and `stendar proposals list`, without buttons. When the proposal ends, local-runtime edits the notice to show the result.

After `stendar messaging telegram decisions` turns decisions on, a proposal notice carries one button for each outcome that the mode and the cap allow. The enrolled user's tap on that message decides the proposal after the same checks as a CLI decision.

## Sub-features

- Bot token read from `--bot-token-fd`, never from an argument or the environment
- `getMe` and `getWebhookInfo` checks against the Telegram Bot API fixture
- Start link `https://t.me/<bot username>?start=<code>` and the manual `/start <code>` form
- A stranger's wrong code consumed by the `messaging-delivery` fiber without a state change or reply
- The enrolled user's start code moving the channel to `awaiting_confirmation`
- Non-interactive confirmation with `--confirm-account`
- `stendar messaging status` showing the state and the last successful poll
- One protected, plain-text notice without buttons for an agent proposal above the standing authorization, showing only `terms` lines and `stendar proposals list`
- The notice edited to show the result, with an empty inline keyboard, after `stendar proposals decide --reject`
- `stendar messaging telegram decisions --mode approve-and-reject --cap 1000 --accept-weakness` replacing the notice without buttons by one with Approve and Reject, and editing the old notice to say a newer message replaces it
- A stranger's tap and a tap that carries the reference on another message both answered with one fixed text and recorded in bounded `messaging.tap.refused` audit
- The enrolled user's Approve tap executing the proposal once, with `messaging-activation`, the channel kind, and the messaging channel ID in the decision audit
- A repeated tap answered as already decided, changing nothing
- A plan above the cap offered Reject only, and the Reject tap denying it
- A daemon restart retiring the buttons on the open message: a tap on it is answered without deciding, the message is edited without buttons, and a fresh message carries Approve and Reject
- A webhook set on the bot through the fixture pausing decisions: the message with buttons edited to remove them, a paused message without buttons naming `stendar messaging telegram token replace` and `stendar proposals list`, and `stendar messaging status` showing a `webhook_set` conflict
- Decisions staying paused after the webhook goes away, until `stendar messaging telegram token replace --bot-token-fd 3` clears the conflict and a fresh message carries Approve and Reject again
- `stendar messaging telegram disconnect` editing the open message to say Telegram was disconnected, ending the channel, and deleting the bot token from custody, so a later tap is never answered and decides nothing

## How to get to it (user POV)

Create a bot in `@BotFather`, then enroll and connect it:

```bash
stendar setup --route global --recovery-codes decline
stendar messaging telegram connect --bot-token-fd 3 --confirm-account <telegram user id>
stendar messaging status
stendar proposals list
stendar proposals decide <action id> --reject
stendar messaging telegram decisions --mode approve-and-reject --cap 1000 --accept-weakness
stendar messaging telegram token replace --bot-token-fd 3
stendar messaging telegram disconnect
```

Without `--bot-token-fd`, the command asks for the token without echo. Without `--confirm-account`, it shows the Telegram name and user ID and asks for confirmation on the terminal.

## Driving it with the verification helper

The scenario launches the built verification entrypoint with the base venue configuration and a Telegram fixture configuration. The fixture configuration names the bot by the SHA-256 of two tokens that the scenario generates at run time, the connect token and the replacement token, and two Telegram users, `enrolled` and `stranger`. The verification entry composes the Bot API fixture as the `telegram` transport. The production entry never does.

The helper enrolls, verifies the audit chain, and starts `stendar messaging telegram connect --bot-token-fd 3 --confirm-account <enrolled id>`, with the passphrase on stdin and the token on descriptor 3. It reads the start link from the command's output while the command waits. The fixture then sends `/start` with a wrong code as `stranger`. The helper waits until the fixture marks that update confirmed by a later poll and reads `stendar messaging status`. The fixture then sends `/start <code>` as `enrolled`. The helper waits for the connect command to exit, reads the status again, and reads the fixture request log. It then issues an agent credential and requests a standing authorization for that agent with a per-action cap of 5 USD worst-case notional. The agent plans and proposes a ten-unit limit buy above that cap, which routes to the human. The helper waits for the fixture to hold a message in the enrolled chat, rejects the proposal with `stendar proposals decide <action id> --reject`, and waits for that message to show an edit.

The helper then has the agent propose a second ten-unit buy at 1 USD and waits for its notice without buttons. It runs `stendar messaging telegram decisions --mode approve-and-reject --cap 1000 --accept-weakness` and waits for a newer message with buttons and for the old message's edit. Through the fixture it taps Approve on the new message as `stranger`, and as `enrolled` it taps Approve with the delivery set on the old message. It reads both answers, then taps Approve as `enrolled`, waits for the proposal to succeed and the message to show the result, and taps Approve once more. The agent then proposes a ten-unit buy at 200 USD, above the cap, and the helper taps Reject on its notice. The helper then waits up to 150 seconds for two `messaging.tap.refused` audit records, because they are written after their minute ends, and reads the audit export.

The agent then proposes a fourth buy and the helper waits for its message with buttons. The helper restarts the daemon, waits for trusted time and for a newer message with buttons, and taps Approve as `enrolled` on the message from before the restart. It reads the answer and the proposal, waits for the old message's edit, and taps Reject on the newer message.

After the restart end state, the agent proposes a fifth buy and the helper waits for its message with buttons. It sets a webhook on the bot through the fixture control and waits for a paused message and for the old message's edit, then reads `stendar messaging status`. It deletes the webhook through the fixture, waits five seconds, and reads the status again. It runs `stendar messaging telegram token replace --bot-token-fd 3` with the replacement token on descriptor 3, waits for a fresh message with buttons, reads the status, and taps Reject on the fresh message.

Last, the agent proposes a sixth buy and the helper waits for its message with buttons. It runs `stendar messaging telegram disconnect`, waits for the message's edit, and reads `stendar messaging status`. Through the fixture it taps Approve on the old keyboard, waits ten seconds for an answer, reads the proposal, and reads the audit export. Finally the helper verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- The connect output holds a `start-link` line whose link is `https://t.me/<bot username>?start=<code>` and whose manual form is `/start <code>`.
- The poller consumed the stranger's update, the status after it still reads `awaiting_start`, and the fixture recorded no `sendMessage` request before the proposal.
- The connect command exits 0 with `confirmed`, and the status after it reads `active` with a last successful poll.
- The standing authorization request prints `standing-authorization-created`. The proposal above it waits in `awaiting_approval`, and the enrolled chat holds exactly one message. It has no buttons, names `stendar proposals list`, shows neither the account nor the execution binding, is protected, and has link previews off.
- The rejection exits 0, and the enrolled chat still holds that one message, edited to show `Result: Rejected`, with no buttons.
- `decisions` exits 0, the newer message carries exactly Approve and Reject, and the old message is edited to say a newer message replaces it, with no buttons.
- The stranger's tap and the tap delivered on the old message are both answered `This button cannot decide anything.`, the proposal still awaits approval, and the audit export holds `messaging.tap.refused` records for `not_enrolled_user` and `binding_mismatch`.
- The Approve tap is answered `Approved.`, the proposal succeeds with coverage `human_approval` and one venue submission, its decision audit records `messaging-activation`, the channel kind `telegram`, and the messaging channel ID, and the message shows `Result: Approved` with no buttons.
- The repeated tap is answered `This proposal was already decided. Nothing changed.`, and the action and the venue submissions are unchanged.
- The notice above the cap carries Reject only and the line saying Approve is above the Telegram approval cap. The Reject tap is answered `Rejected.`, and the proposal ends `denied` with cause `rejected`.
- The tap on the message from before the restart is answered `This button no longer works. Use the newest message or stendar proposals list.`, the fourth proposal still awaits approval after it, the old message is edited without buttons, a newer message carries exactly Approve and Reject, and its Reject tap denies the proposal.
- Before the webhook, the fifth proposal's message carries Approve and Reject. After it, that message is edited without buttons, a newer message without buttons carries the paused line, the token replace step, and `stendar proposals list`, and the status shows a `webhook_set` conflict.
- Five seconds after the webhook is deleted, the status still shows the `webhook_set` conflict and no newer message carries buttons.
- `token replace` exits 0 with `replaced`, the status then shows no conflict, a fresh message carries exactly Approve and Reject, and its Reject tap is answered `Rejected.` and denies the proposal.
- Before the disconnect, the sixth proposal's message carries Approve and Reject. `disconnect` exits 0 with `disconnected`, the message is edited to say Telegram was disconnected without buttons, and the status lists no channel.
- In the audit export, the number of imported bot tokens minus the number of removals is zero, so custody holds no handle. This is a count, not a pairing, because audit records carry only the secret-effect ID, kind, and state. The redesign tests prove which handle each removal deletes. The later tap is never answered, and the proposal still awaits approval with no venue submission.
- No evidence file or log holds either bot token.

Evidence:

- `messaging-01-enrollment.json`
- `messaging-audit-initial.json`
- `messaging-02-status-after-stranger.json`
- `messaging-03-connect.json`
- `messaging-04-status-after-confirm.json`
- `messaging-05-fixture-requests.json`
- `messaging-06-standing-authorization.json`
- `messaging-07-propose.json`
- `messaging-08-notice.json`
- `messaging-09-decide.json`
- `messaging-10-notice-after-decision.json`
- `messaging-11-plain-notice.json`
- `messaging-12-decisions.json`
- `messaging-13-replaced-notice.json`
- `messaging-14-approve.json`
- `messaging-15-repeat.json`
- `messaging-16-above-cap.json`
- `messaging-17-audit-export.json`
- `messaging-18-decision-audit.json`
- `messaging-19-before-restart.json`
- `messaging-20-restart.json`
- `messaging-21-before-webhook.json`
- `messaging-22-status-during-conflict.json`
- `messaging-23-status-after-webhook-deleted.json`
- `messaging-24-token-replace.json`
- `messaging-25-status-after-replace.json`
- `messaging-26-conflict.json`
- `messaging-27-before-disconnect.json`
- `messaging-28-disconnect.json`
- `messaging-29-status-after-disconnect.json`
- `messaging-30-audit-after-disconnect.json`
- `messaging-31-disconnect.json`
- `messaging-webhook-before_token_replace.json`
- `messaging-audit-final.json`

## Gotchas

This feature proves connecting a bot, proposal notices, Telegram proposal decisions, restart retirement, a webhook conflict with token replacement, and disconnect. Sleep retirement, a second poller, and other notices remain unproven until their own tickets add end states to this scenario. The fixture keeps both tokens valid, so it cannot show Telegram revoking the old one, and real Telegram's handling of a webhook after a revoke is for the live smoke to check. The fixture records the reply markup it receives, so the scenario cannot prove that Telegram removes buttons after an edit. Only the live smoke proves the real Bot API path.

The fixture is a verification stand-in behind the transport port, not evidence that Telegram behaves the same way.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon before `exchange-lifecycle`, which keeps the financial scenarios consecutive, and declares no prerequisites.
