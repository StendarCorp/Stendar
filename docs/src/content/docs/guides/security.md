---
title: Security model
description: What Stendar protects in the beta, what an agent on your OS account can still do, and where the threat model lives.
sidebar:
  order: 7
---

This page says what Stendar protects in the beta, what an agent on your OS account can still do, and where to report a vulnerability. Stendar's daemon is the process that places real orders on your behalf. How much protection it gives you depends on who controls the computer and which account the agent runs under. Nothing in Stendar is financial, investment, legal, or tax advice.

[Restrict your exchange key to a dedicated account or portfolio](/guides/coinbase/#start-with-a-portfolio-for-stendar). Give the key view and trade permissions. Leave transfers disabled. Keep only what you are willing to lose in that account or portfolio. Your exchange enforces the key's permissions and account restrictions even if someone compromises the computer running Stendar.

## Core guardrails

- **Local control.** The daemon on your machine applies policy, records approvals, places orders, and writes the books and audit log.
- **Secret storage.** The daemon encrypts your exchange key and Telegram bot token. A passphrase or a [system service's sealed key](/guides/headless-server/#install-and-set-up) opens that file. Local MCP clients use separate [owner-only credential files](/guides/mcp/#keep-the-credential-in-an-owner-only-file). Other programs on the same OS account can read those files.
- **Hash-chained audit.** Every proposal, decision, and order lands in a hash-chained audit log on your machine. `stendar audit export` writes a copy with a signed evidence manifest.
- **Network connections.** The installed software sends no telemetry or automatic diagnostic uploads to Stendar Corp. The optional [Stendar-operated relay](/guides/paired-phones/#what-the-relay-sees) sees connection metadata and serves the phone page. The relay cannot decrypt the messages it forwards. A changed page could read the information it displays. Other services you connect can receive data, as the [Privacy Policy](https://stendar.com/legal/privacy-policy/#8-third-party-services-you-use-with-stendar) explains.
- **Scoped agent credentials.** [Agent tools](/guides/mcp/#agent-tools) use the scopes of the credential the client presents. An [owner association](/guides/cli/#let-an-agent-credential-read-the-owners-view) can extend access to action and audit records across the workspace. The agent still proposes and cancels as itself. Only the logged-in [installation owner](/guides/troubleshooting/#installation-owner) with resume authority for the stopped scope can [lift an emergency stop](/guides/financial-controls/#resume-trading).
- **Approvals.** Policy rules and standing authorizations can let eligible orders proceed automatically. Card approvals are off until you turn them on for a credential. Its holder can then answer a card without showing it to you, and Stendar counts that answer as your decision. [How approvals work](/guides/financial-controls/#how-approvals-work) compares cards, the terminal, Telegram, and paired phones.
- **Live trading is off until you turn it on.** That holds for each exchange connection, and no limit has a default amount. See [Live trading controls](/guides/live-controls/).

## Agents on your OS account

In a [standard install](/getting-started/installation/#what-the-install-writes), your coding agent and the daemon use your operating system account. An agent with shell or file access on that account can act as you. File permissions and private local connections limit access by other accounts. On a [headless Linux server](/guides/headless-server/#who-can-read-what), give each agent its own unprivileged account. If the [agent controls the computer](/guides/agent-computer/), assume it can read and change the installation.

Stendar protects you in these ways:

- Commands read the login passphrase and the unlock passphrase at a terminal. A command refuses either one from a pipe or a descriptor unless it carries `--automation`, which is for scripts you write and run yourself.
- When an agent client sets an environment variable that Stendar knows, Stendar writes a notice line or asks for a typed confirmation before it reads either passphrase. It also writes the notice line before the Coinbase private key, the Telegram bot token, a relay secret, or a credential that you type at the terminal. It discards input typed ahead of all those prompts. [When an agent client started the command](/guides/cli/#when-an-agent-client-started-the-command) lists the variables and the rules.
- Only `stendar setup` enrolls you, and `stendar daemon start` refuses an installation that setup has not enrolled.
- Stendar refuses a Coinbase key that can transfer funds unless you pass `--accept-withdrawal-risk`.
- You choose every standing-authorization limit, and the permission interrupt reminds you that any agent with a shell on this OS account can use the grant. The limits bound an agent that uses Stendar's commands, not one that rewrites `product.sqlite`.

An agent on your account can still do these things:

- Read and rewrite `product.sqlite`, which the beta does not encrypt. That includes your books, balances, audit records, and messaging settings, and the rows that decide who you are and what is allowed, such as standing-authorization limits.
- Read every agent credential file and act as another agent with broader scopes.
- Replace the `stendar` launcher and capture either passphrase when you type it.
- Clear the environment variables that trigger the notice line and the confirmation, or type the confirmation when it has a terminal tool or computer use.
- Use a standing authorization within its limits.
- Answer its own approval card, while card approvals are on for its credential, by running its own MCP client and claiming to be any app. Stendar counts that answer as your decision and records that it came from the agent's app. Card approvals start off for a new client, but a program on your OS account can read another agent's credential file and answer as an agent whose cards are on. The lower of the shared card cap and the agent's own card cap bounds it. Neither is set by default. `stendar credential card-approvals <credentialId> --off` turns the card off.
- Read another agent's credential file and answer cards with that agent's card setting, which may have a higher cap or no end time. The shared card cap applies to every card, whichever credential answers it.

To limit potential losses, restrict the key to a dedicated account or portfolio that holds only what you are willing to lose. Allow trading, leave transfers disabled, and keep standing-authorization limits small.

Never give the login passphrase, the unlock passphrase, or a key to an agent. Use different login and unlock passphrases. When an agent asks for one, run the command yourself in a terminal you opened.

On WSL, any Windows process can become root in the distribution, so WSL adds no separation from Windows programs. The beta also has no rollback detection, and recovery codes do not recover the unlock passphrase. The repository's `SECURITY.md` lists every risk the beta accepts.

## Local installation limits

The CLI checks the daemon's TLS identity against the installation trust record before it sends the login passphrase. Code running as you can rewrite that record, point the CLI at another config directory, or replace the CLI, so the check does not keep the login passphrase from reaching an unexpected endpoint. It also does not stop a compromised CLI, input capture, or a compromised local-runtime process.

Login passphrase verification proves knowledge of the login passphrase. Stendar does not claim NIST conformance or guaranteed memory erasure. Stendar makes a best-effort attempt to zero the copies its own code holds of the login and unlock passphrases, recovery codes, one-time credential material, venue API keys, the Telegram bot token, and the agent credential. A secret held as a JavaScript string can't be zeroed, and copies that the operating system, the terminal, the JavaScript runtime, or a third-party library keep are not covered.

## Terminal prompt limits

[Answer a prompt at the terminal](/guides/cli/#answer-a-prompt-at-the-terminal) states the prompt rules. A prompt that asks you to accept terms, confirm an account, make a setup choice, or choose the Coinbase settlement asset checks that the terms, the prompt, and the row your answer is typed onto fit on the terminal, and reads the terminal size again when you answer. Stendar accepts these limits for the beta:

- A resize in about the last 0.2 milliseconds before the command checks your answer can go unseen.
- A terminal that does not reflow its lines when it resizes can cut off the end of the prompt line.
- With automatic line wrapping turned off, a terminal cuts long lines off at the right edge instead of wrapping them, while the check counts them as wrapped.
- These prompts show what you type up to the length of the longest answer, and the row stays on the screen and in scrollback. A passphrase typed at one of them by mistake shows that many of its first characters, though the command does not take it.
- Typed-ahead input that the terminal showed on rows above the prompt, such as input ended with Enter, stays visible above the terms. The command clears only the row where the prompt starts, and it takes none of that input as the answer.
- When backspace erases a character, the command redraws only the row the cursor is on and assumes the prompt line began at the left edge. Output from another process on that row can leave the redrawn row shifted. The command still takes only the answer it showed.
- A prompt that refuses the answer it read takes the terminal back under its own control to discard the typing that follows. Where that refusal is a second step, such as a choice the prompt does not offer or two passphrase entries that do not match, a character that arrives in the instant between your answer and that step shows on the screen. The command still discards it, so your shell does not receive what arrives inside the one-second discard window. A Ctrl-C that arrives in that instant raises `SIGINT` instead: the command exits on the signal with status `130` and none of its own output.
- The command discards the input that waits when it has written the prompt, since the terminal does not record when each key arrived. An answer typed while the command pauses right after writing the prompt never shows on the prompt line, and the prompt keeps waiting until you type the answer again. A key pressed at the very instant the prompt appears may be discarded, or may still count as the answer.
- After a prompt declines, input that keeps arriving goes to your shell once the command exits. Four kinds of decline are the exception, and each discards that input before it says why:
  - A Ctrl-C or Ctrl-D typed at the prompt discards typing until it stops for 50 milliseconds, for at most one second.
  - For an answer that passes the prompt's byte limit, the command discards input until you press Enter and typing then stops for 50 milliseconds, for at most one second after Enter.
  - For an answer the prompt read and then refused, the command discards typing until it stops for 50 milliseconds, for at most one second. Such answers include an answer a terms prompt does not accept, an answer it did not show in full, a choice it does not offer, a phrase or passphrase entry that does not match, and a private key it will not take. A setup choice, settlement asset, or `confirm` prompt that the terminal is too small to show, or whose stderr is not a terminal, discards typing in the same way.
  - When a prompt's 120-second wait runs out after you typed at it, the command keeps reading until you press Enter or typing pauses for one second, for at most 30 more seconds, and then discards typing until it stops for 50 milliseconds, for at most one second.
- When typing keeps arriving for that whole second, what arrives after that second goes to your shell. When that input holds Ctrl-C, a prompt that asks you to accept terms or confirm an account declines with its own message. A hidden passphrase prompt, the private key prompt, and a new passphrase that is not valid UTF-8 say that the secret input was cancelled. Every other prompt says the answer was cancelled, including the step that finds two passphrase entries do not match.

## Threat model

The [repository security policy](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) describes the threat model and the risks the beta accepts.

## Report a vulnerability

Open a [private vulnerability report on GitHub](https://github.com/StendarCorp/Stendar/security/advisories/new). If you cannot use the form, email [security@stendar.com](mailto:security@stendar.com). Keep details out of public issues and discussions. See [what to include](https://stendar.com/legal/security/).
