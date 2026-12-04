---
title: Security model
description: What Stendar protects in the alpha, what an agent on your OS account can still do, and where the threat model lives.
sidebar:
  order: 7
---

Stendar places real orders through the local daemon on your machine. This page says what Stendar protects in the alpha and what an agent on your OS account can still do. Nothing in Stendar is financial, investment, legal, or tax advice.

Start with the exchange key. Connect a Coinbase key that can trade but not transfer, restricted to a portfolio of its own that holds only what you are willing to lose. An agent that runs as you can get around much of what this page describes, and that key and portfolio still bound what any agent, or anyone who controls one, can reach. [Start with a portfolio for Stendar](/guides/coinbase/#start-with-a-portfolio-for-stendar) says how.

## Core guardrails

- **One money authority.** Policy, approvals, execution, the books, and the audit log stay in the daemon on your machine.
- **Encrypted secrets.** The daemon keeps your secrets, such as the Coinbase key, in an encrypted file that the unlock passphrase opens each time it starts.
- **Hash-chained audit.** Every proposal, decision, and order lands in a hash-chained audit log on your machine. `stendar audit export` writes a copy with a signed evidence manifest.
- **Nothing sent to Stendar Corp. unless you turn on the Stendar-operated relay.** Stendar has no telemetry, crash reporting, update check, or upload. The one exception is the Stendar-operated relay for a [paired phone](/guides/paired-phones/), which stays off until you turn it on, forwards end-to-end encrypted traffic that it cannot read, and sees connection metadata such as IP addresses. The same host serves the phone page, which reads what the daemon sends the phone, as [What the relay sees](/guides/paired-phones/#what-the-relay-sees) explains. The daemon log and `stendar support-bundle` files stay on your machine until you choose to email them.
- **Scoped agent credentials.** An agent reaches the daemon through the MCP stdio server with its own credential. `stendar credential issue` and `stendar mcp setup` issue one, and `stendar credential revoke` revokes it. An agent can plan, propose, request, cancel its own actions, and stop itself. Through its tools, it cannot decide a proposal, accept its own request, or lift a stop. The approval card is the exception, as the next point and [Agents on your OS account](#agents-on-your-os-account) say.
- **Human decisions.** A trade that your policy allows, or that a standing authorization you accepted covers, runs without asking you. Stendar denies what your policy or live limits deny, and asks you about the rest on an approval card in the agent's app when the app shows one. You can always decide in the CLI with `stendar proposals decide` and your login passphrase. A Telegram chat decides once you turn decisions on. A card answer and a Telegram tap are weaker than a terminal decision. [How approvals work](/guides/financial-controls/#how-approvals-work) says what each route protects against.
- **Live controls start off.** A Coinbase connection starts with live trading off, and no limit has a default amount. See [Live trading controls](/guides/live-controls/).

## Agents on your OS account

Stendar expects you to run a coding agent, such as Claude Code or Cursor, as the same OS account as the daemon. You do not need a separate OS account for Stendar. On a headless Linux server, the [system service profile](/guides/headless-server/#who-can-read-what) runs each agent as its own OS account instead. On a computer the agent controls, such as Grok Bot's, the [agent's own computer profile](/guides/agent-computer/) warns that none of the protections below stop a hostile agent. Owner-only files and IPC keep other OS accounts out, but they do not keep out code that runs as you. In the alpha, an agent with a shell or file-write tools on your account can still act as you.

Stendar protects you in these ways:

- Commands read the login passphrase and the unlock passphrase at a terminal. A command refuses either one from a pipe or a descriptor unless it carries `--automation`, which is for scripts you write and run yourself.
- When an AI client sets an environment variable that Stendar knows, Stendar writes a notice line or asks for a typed confirmation before it reads either passphrase. Before a passphrase you type at the terminal, it writes the notice line above the prompt. Before every passphrase prompt at a marked terminal, `Confirm login passphrase: ` and `Confirm unlock passphrase: ` included, it discards anything you typed before the prompt appeared. Before a passphrase that `--automation` reads from standard input or a descriptor, it asks you to type `confirm` at the controlling terminal. Stendar knows the variables of Claude Code, Codex, Copilot, Gemini CLI, Cline, and several other clients, and `CURSOR_AGENT` and `GROK_BOT_CLAIM_PRINCIPAL`, which Grok Bot reported in the shell of its own computer. The confirmation and every passphrase prompt at a marked terminal refuse when typed input keeps arriving for a full second before the prompt appears. The [CLI guide](/guides/cli/#automation) lists the other prompts that refuse the same way.
- Only `stendar setup` enrolls you, and `stendar daemon start` refuses an installation that setup has not enrolled.
- Stendar refuses a Coinbase key that can transfer funds unless you pass `--accept-withdrawal-risk`.
- You choose every standing-authorization limit, and the permission interrupt reminds you that any agent with a shell on this OS account can use the grant. The limits bound an agent that uses Stendar's commands, not one that rewrites `product.sqlite`.

An agent on your account can still do these things:

- Read and rewrite `product.sqlite`, which the alpha does not encrypt. That includes your books, balances, audit records, and messaging settings, and the rows that decide who you are and what is allowed, such as standing-authorization limits.
- Read every agent credential file and act as another agent with broader scopes.
- Replace the `stendar` launcher and capture either passphrase when you type it.
- Clear the environment variables that trigger the notice line and the confirmation, or type the confirmation when it has a terminal tool or computer use.
- Use a standing authorization within its limits.
- Answer its own approval card, when its credential holds `actions:approve-on-card`, by running its own MCP client and claiming to be any app. Stendar records that answer as yours. A card approval cap, if you set one, bounds it. None is set by default. Leaving the scope off the credential removes the card.

The Coinbase key you connect and the portfolio it is restricted to bound what that can cost. Connect a key that can trade but not transfer, on a portfolio that holds only what you are willing to lose, and keep standing-authorization limits small.

Never give the login passphrase, the unlock passphrase, or a key to an agent. Use different login and unlock passphrases. When an agent asks for one, run the command yourself in a terminal you opened.

On WSL, any Windows process can become root in the distribution, so WSL adds no separation from Windows programs. The alpha also has no rollback detection, and recovery codes do not recover the unlock passphrase. The repository's `SECURITY.md` lists every risk the alpha accepts.

## Local installation limits

The CLI checks the daemon's TLS identity against the installation trust record before it sends the login passphrase. Code running as you can rewrite that record, point the CLI at another config directory, or replace the CLI, so the check does not keep the login passphrase from reaching an unexpected endpoint. It also does not stop a compromised CLI, input capture, or a compromised local-runtime process.

Login passphrase verification proves knowledge of the login passphrase. Stendar does not claim NIST conformance or guaranteed memory erasure. Login passphrase and unlock passphrase buffers, recovery codes, and one-time credential material receive best-effort cleanup.

## Terminal prompt limits

A prompt that asks you to accept terms, confirm an account, make a setup choice, or choose the Coinbase settlement asset checks that the terms, the prompt, and the row your answer is typed onto fit on the terminal, and reads the terminal size again when you answer. Stendar accepts these limits for the alpha:

- A resize in about the last 0.2 milliseconds before the command checks your answer can go unseen.
- A terminal that does not reflow its lines when it resizes can cut off the end of the prompt line.
- With automatic line wrapping turned off, a terminal cuts long lines off at the right edge instead of wrapping them, while the check counts them as wrapped.
- These prompts show what you type up to the length of the longest answer, and the row stays on the screen and in scrollback. A passphrase typed at one of them by mistake shows that many of its first characters, though the command does not take it.
- Typed-ahead input that the terminal showed on rows above the prompt, such as input ended with Enter, stays visible above the terms. The command clears only the row where the prompt starts, and it takes none of that input as the answer.
- When backspace erases a character, the command redraws only the row the cursor is on and assumes the prompt line began at the left edge. Output from another process on that row can leave the redrawn row shifted. The command still takes only the answer it showed.
- A prompt that refuses the answer it read takes the terminal back under its own control to discard the typing that follows. Where that refusal is a second step, such as a choice the prompt does not offer or two passphrase entries that do not match, a character that arrives in the instant between your answer and that step shows on the screen. The command still discards it, so your shell does not receive what arrives inside the one-second discard window. A Ctrl-C that arrives in that instant raises `SIGINT` instead: the command exits on the signal with status `130` and none of its own output.
- The command discards the input that waits when it has written the prompt, since the terminal does not record when each key arrived. An answer typed while the command pauses right after writing the prompt never shows on the prompt line, and the prompt keeps waiting until you type the answer again. A key pressed at the very instant the prompt appears may be discarded, or may still count as the answer.
- After a prompt declines, input that keeps arriving goes to your shell once the command exits. Three kinds of decline are the exception. A Ctrl-C or Ctrl-D typed at the prompt discards typing until it stops for 50 milliseconds, for at most one second. For an answer that passes the prompt's byte limit, the command discards input until you press Enter and typing then stops for 50 milliseconds, for at most one second after Enter. For an answer the prompt read and then refused, such as an answer a terms prompt does not accept, an answer it did not show in full, a choice it does not offer, a phrase or passphrase entry that does not match, or a private key it will not take, the command discards typing until it stops for 50 milliseconds, for at most one second. When typing keeps arriving for that whole second, what arrives after that second goes to your shell. When that input holds Ctrl-C, a prompt that asks you to accept terms or confirm an account declines with its own message. A hidden passphrase prompt, the private key prompt, and a new passphrase that is not valid UTF-8 say that the secret input was cancelled. Every other prompt says the answer was cancelled, including the step that finds two passphrase entries do not match.

## Threat model

The repository's `SECURITY.md` holds the threat model, how to report a vulnerability, and every risk the alpha accepts.
