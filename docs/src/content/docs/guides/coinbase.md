---
title: Connect Coinbase
description: Create a portfolio and Coinbase API key, connect the account, choose the settlement asset, and revoke the key after you disconnect.
sidebar:
  order: 18
---

Follow this guide to connect a Coinbase Advanced Trade portfolio. You can read its balances with a view-only key. If you plan to trade, give the key view and trade permissions. Live trading is off until you turn it on, and you [turn it on](/guides/live-controls/#turn-on-live-trading) for each connection separately.

Before you start, [install and set up Stendar](/getting-started/) and check that the daemon runs. Have your Stendar login passphrase ready. You also need a Coinbase account and access to the Coinbase Developer Platform, where you create the API key.

The local daemon uses the private key to sign short-lived ES256 tokens for `api.coinbase.com`. The [connections guide](/guides/connections/) explains what Stendar stores and how it checks the key's permissions and reads balances.

Enter the private key only at Stendar's protected prompt, on an inherited file descriptor, or on stdin. Never paste the key into an AI chat or give it to an agent. If an agent guides you through these steps, the agent relays them and you type the key into Stendar yourself.

## Start with a portfolio for Stendar

Create a dedicated Coinbase portfolio and restrict the key to that portfolio. Leave transfer permission off. If you plan to trade, fund the portfolio with only what you are willing to lose. Restricting the key limits what anyone who obtains it can reach.

Coinbase's documentation gives these facts:

- When you create a key, the [Coinbase App API Key Authentication](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication) steps let you set its portfolio and permission restrictions.
- The [Authorization](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/authorization) page defines the permissions. View reads balances, transaction history and profile information. Trade places buy and sell orders. Transfer sends and receives funds, on and off Coinbase.
- Moving funds between portfolios through the API needs the transfer permission, according to the [Move Portfolio Funds](https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/portfolios/move-portfolios-funds) reference.

Create and fund the portfolio in Coinbase before you create the key. A key without the transfer permission still lets whoever holds it trade the portfolio at bad prices, as [Keys that can transfer funds](#keys-that-can-transfer-funds) explains, so what the portfolio holds is the bound.

Once the key is connected, [How approvals work](/guides/financial-controls/#how-approvals-work) says which trades run on their own and how you decide the rest.

## Create the key

Coinbase's [Coinbase App API Key Authentication](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication) page has the portal steps. Follow them with these settings:

1. Set the signature algorithm to **ECDSA**.
2. Restrict the key to the portfolio you set up for Stendar.
3. Give the key the view and trade permissions, or only the view permission if Stendar should only read. Do not give it the transfer permission. Stendar refuses a key that can transfer funds unless you pass `--accept-withdrawal-risk`.
4. Save the key name and the private key that Coinbase shows you.

The key name has the form `organizations/<org-id>/apiKeys/<key-id>`. Coinbase issues the private key as a PEM block labelled `EC PRIVATE KEY`. Coinbase's [Best Practices: API Security](https://docs.cdp.coinbase.com/get-started/authentication/security-best-practices) page covers the key's API restrictions, including its IP allowlist.

### Why Stendar rejects Ed25519 and legacy keys

Stendar signs Coinbase requests with ES256, which is ECDSA on the P-256 curve. Coinbase's API key authentication page requires ECDSA for Advanced Trade. Stendar accepts only P-256 keys as Coinbase credentials.

- An Ed25519 key fails with `unsupported_key_algorithm`. Create an ECDSA key instead.
- A legacy HMAC key has a 16-character name, a 32-character secret, and no PEM block. Stendar cannot sign with it. Coinbase's [Legacy Keys](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/legacy-keys) page says Coinbase expired every legacy key in February 2025.

## Connect the key

1. Run the command.

   ```bash
   stendar connections add coinbase --label "Coinbase main"
   ```

   `--label <text>` is optional. Stendar refuses a label that looks like a credential, key, or recovery code, and the command exits `2`.

2. Enter your Stendar login passphrase when the command asks for it.
3. At a terminal, the command prints this advice before its first Coinbase prompt. It asks nothing and blocks nothing:

   ```text
   Use a Coinbase key restricted to a portfolio that holds only what you are willing to lose, with the view and trade permissions and not transfer.
   That portfolio and key bound what any agent, or anyone who controls one, can reach through this connection.
   ```

4. At `Coinbase API key name:`, type the key name. The terminal shows what you type. To skip this prompt, pass `--key-name organizations/<org-id>/apiKeys/<key-id>`.
5. At the settlement prompt, [choose `USD`, `USDC`, or `detect`](#choose-the-settlement-asset) after the prompt appears. The command discards anything typed before the prompt, including a block pasted at the key name prompt, and shows what you type. To skip this prompt, pass `--settlement-asset USD`, `--settlement-asset USDC`, or `--settlement-asset detect`.
6. At `Coinbase EC private key:`, paste the whole PEM block, from its BEGIN line to its END line. The terminal does not show the key. A one-line copy that holds literal `\n` sequences also works. When an [AI client started the command](/guides/cli/#when-an-ai-client-started-the-command), the notice line `An AI agent may have started this command. Type your passphrase only if you started it yourself.` appears above this prompt, and the command discards anything pasted before the prompt appeared.

To answer an agent's request instead, run `stendar connections fulfill <requestId>`. It takes the same `--key-name`, `--settlement-asset`, `--accept-withdrawal-risk`, `--key-fd`, and `--secret-fd` flags.

### Enter the key without a terminal

Stendar reads the key from the first source that applies:

1. `--key-fd <fd>`: an inherited file descriptor, at most 8,192 bytes.
2. stdin, when stdin is not a terminal and the login passphrase comes from `--secret-fd` with `--automation`. Stendar reads at most 8,192 bytes.
3. The protected terminal prompt, when stdin is a terminal.

Otherwise the command stops and names `--key-fd`. `--key-fd` and `--secret-fd` must name different descriptors. Without a terminal, pass `--key-name`. The settlement asset then defaults to `detect`.

```bash
stendar connections add coinbase \
  --key-name organizations/<org-id>/apiKeys/<key-id> \
  --settlement-asset USDC \
  --secret-fd 3 --key-fd 4 --automation \
  3<login-passphrase.txt 4<coinbase-key.pem
```

Reading the login passphrase from a descriptor needs `--automation`, which is for a script you wrote and run yourself. Keep both files readable only by your OS account, and delete both when the command finishes.

No flag, argument, or environment variable carries the key. The command refuses an extra argument with the message `Pass the secret on stdin or with --secret-fd. Flags and environment variables are not accepted.` `stendar invoke` refuses an operation that takes a secret with `This operation takes a secret. Use stendar connections fulfill.`

## Keys that can transfer funds

Stendar refuses a key when Coinbase reports that it has the transfer permission. The command prints the following message, with your request ID, and exits `2`:

```text
This key can move funds out of Coinbase, so Stendar did not connect it. The request stays pending. Connect a view-and-trade key with: stendar connections fulfill <requestId>. To connect this key anyway, run: stendar connections fulfill <requestId> --accept-withdrawal-risk
```

Stendar removes its copy of the refused key. To connect a view-and-trade key instead, create one at Coinbase and run `stendar connections fulfill <requestId>` with it. Delete the refused key at Coinbase if you no longer need it.

To connect the key anyway, run `stendar connections fulfill <requestId> --accept-withdrawal-risk`. `stendar connections add coinbase` takes the same flag. Stendar records that you accepted the risk, and `stendar doctor` reports the connection with the cause `key_connected_with_transfer_override` until you replace the key. Only a logged-in human can pass the flag. An agent can request a connection but cannot fulfill one.

A trade-only key still lets a thief trade the portfolio at bad prices. Someone who steals the key cannot move funds out of Coinbase, but can sell your assets cheaply or buy at inflated prices, for example in a thin market where the thief trades on the other side. A key without the transfer permission limits the loss to what such trades can take. It does not reduce the loss to zero.

## Read the warnings

After the connection, the command prints each warning on its own line.

The first live connection of an installation also prints a risk notice before the warnings. It appears once, never asks you to type anything, and the audit log records it as `riskNotice: true` on the `connections.fulfillment.committed` record. The fulfillment result carries `riskNotice: true` too, so automation sees it in its output. A `verification_fixture` connection never prints it.

```text
Risk notice: this software places real orders with real money on accounts you connect, when you or your agent tell it to. An order that fills cannot be undone.
Stendar Corp. holds no funds or keys, and does not see or place your orders. Read the Risks section of the README.md that came with this release.
Stendar shows this notice once, for the first live connection of this installation.
```

`shared_key_risk` appears at every enrollment, which is each time you connect a key:

```text
Another tool or Stendar instance that uses this key can place orders that Stendar cannot see. Use a key created only for Stendar.
```

`key_can_transfer` appears when Coinbase reports that the connected key has the transfer permission, as it does for a key that you connected with `--accept-withdrawal-risk`:

```text
This key can move funds out of Coinbase. Stendar never uses that permission. A view-and-trade key limits exposure.
```

`key_transfer_unknown` appears when Coinbase does not report whether the key can transfer funds. Stendar connects such a key and does not refuse it:

```text
Coinbase did not report whether this key can move funds out of Coinbase. Check the key's permissions in your Coinbase Developer Platform settings. A view-and-trade key limits exposure.
```

To replace a key that can transfer funds, disconnect, delete the key at Coinbase, and connect a new key that lacks the permission.

## Choose the settlement asset

For a USD-quoted market such as `BTC-USD`, the settlement asset is the currency Coinbase uses to settle the trade. An account can settle a USD-quoted trade in USDC. Coinbase Advanced offers this to eligible international customers through [unified USD and USDC order books](https://www.coinbase.com/blog/coinbase-advanced-is-getting-an-upgrade).

Choose the asset your Coinbase portfolio uses. The value tells Stendar which asset to use for fee accounting on USD-quoted markets.

- Choose `USD` or `USDC` to record the value directly.
- Choose `detect` to let Stendar infer it from the first page of the portfolio's accounts. Stendar picks `USD` if that page has a USD account. Otherwise it picks `USDC` if the page has a USDC account. If you know that your portfolio settles in USDC and has both accounts, choose `USDC` explicitly.

The prompt reads `Settlement asset for USD markets (USD, USDC, or detect) [detect]: `. If you press Enter without an answer, the command asks you to type `USD`, `USDC`, or `detect` to confirm. Both prompts follow the rules in [Answer a prompt at the terminal](/guides/cli/#answer-a-prompt-at-the-terminal). Each one takes only an answer typed after it appears, and shows your typing up to six characters, the length of `detect`. Ctrl-C or Ctrl-D cancels the command before it creates or claims a request. The prompts need stderr on the terminal and room for the prompt and six characters. Otherwise the command says that the prompt cannot be shown, names `--settlement-asset`, and exits `2` before it creates or claims a request. Pass `--settlement-asset` to skip both prompts.

If detection finds neither account, the command prints the following message and exits non-zero:

```text
Coinbase showed no USD or USDC account in this portfolio. Run the command again with --settlement-asset USD or --settlement-asset USDC.
```

The request stays pending. Find it with `stendar connections requests`, then run `stendar connections fulfill <requestId> --settlement-asset USD` or `--settlement-asset USDC`.

The connection output shows the recorded settlement asset. Check it. Stendar keeps the recorded value for the life of the connection. Stendar books the fees of fills on USD markets in the recorded asset, so a wrong value books those fees in the wrong asset until you disconnect the connection and connect the account again. Credential replacement is unavailable in the beta, so only a new enrollment changes the recorded value.

## Read balances in books

The [connections guide](/guides/connections/#observation) explains when Stendar observes the portfolio.

```bash
stendar books balances --connection <connectionId>
```

Each row shows the account, the asset as Coinbase's currency code, such as `BTC` or `USDC`, the available and held amounts, the posture, and the observed time. A live connection's balances carry the `live_rail` posture and the books account `coinbase:live:<portfolio-uuid>`.

## Disconnect and revoke the key

1. Disconnect the connection.

   ```bash
   stendar connections disconnect <connectionId>
   ```

   Stendar stops provider calls for the connection and attempts to delete its copy of the key. If deletion fails, the key can remain in the secret store until cleanup succeeds. Stendar retries pending deletion at daemon startup and during periodic cleanup. The command prints a reminder that the key still works at Coinbase, even if local deletion is still pending.

2. Delete the key in the Coinbase Developer Platform. Coinbase's [Best Practices: API Security](https://docs.cdp.coinbase.com/get-started/authentication/security-best-practices) page recommends deleting keys you no longer use.

Stendar never revokes a key at Coinbase. Until you delete it, anyone who holds the key can still use it.
