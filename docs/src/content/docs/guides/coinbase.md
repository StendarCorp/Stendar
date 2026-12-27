---
title: Connect Coinbase
description: Create a portfolio and Coinbase API key, connect the account, choose the settlement asset, and revoke the key after you disconnect.
sidebar:
  order: 18
---

Follow this guide to connect a Coinbase Advanced Trade portfolio. You can read its balances with a view-only key. If you plan to trade, give the key view and trade permissions. Live trading is off until you turn it on, and you [turn it on](/guides/live-controls/#turn-on-live-trading) for each connection separately.

Before you start, [install and set up Stendar](/getting-started/) and check that the daemon runs. Have your Stendar login passphrase ready. You also need a Coinbase account and access to the Coinbase Developer Platform, where you create the API key.

The local daemon uses the private key to sign short-lived ES256 tokens for `api.coinbase.com`. The [connections guide](/guides/connections/) explains what Stendar stores and how it checks the key's permissions and reads balances.

Enter the private key only at Stendar's protected prompt, on an inherited file descriptor, or on stdin. Never paste the key into a chat or share it with an agent. If an agent guides you through these steps, the agent relays them and you type the key into Stendar yourself.

## Start with a portfolio for Stendar

Create a dedicated Coinbase portfolio and restrict the key to that portfolio. Leave transfer permission off. If you plan to trade, fund the portfolio with only what you are willing to lose. Restricting the key limits what anyone who obtains it can reach.

Coinbase's documentation gives these facts:

- When you create a key, the [Coinbase App API Key Authentication](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication) steps let you set its portfolio and permission restrictions.
- The [Authorization](https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/authorization) page defines the permissions. View reads balances, transaction history and profile information. Trade places buy and sell orders. Transfer sends and receives funds, on and off Coinbase.
- Moving funds between portfolios through the API needs the transfer permission, according to the [Move Portfolio Funds](https://docs.cdp.coinbase.com/api-reference/advanced-trade-api/rest-api/portfolios/move-portfolios-funds) reference.

Create and fund the portfolio in Coinbase before you create the key. Anyone who holds a key with trade permission can trade at bad prices even with transfers disabled. See [Keys that can transfer funds](#keys-that-can-transfer-funds).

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
6. At `Coinbase EC private key:`, paste the whole PEM block, from its BEGIN line to its END line. The terminal does not show the key. A one-line copy that holds literal `\n` sequences also works. When an [agent client started the command](/guides/cli/#when-an-agent-client-started-the-command), the notice line `An agent may have started this command. Type your passphrase only if you started it yourself.` appears above this prompt, and the command discards anything pasted before the prompt appeared.

To answer an agent's request instead, run `stendar connections fulfill <requestId>`. It takes the same `--key-name`, `--settlement-asset`, `--accept-withdrawal-risk`, `--key-fd`, and `--secret-fd` flags.

### Enter the key without a terminal

Stendar reads the key from the first source that applies:

1. `--key-fd <fd>`: an inherited file descriptor, at most 8,192 bytes.
2. stdin, when stdin is not a terminal and the login passphrase comes from `--secret-fd` with `--automation`. Stendar reads at most 8,192 bytes.
3. The protected terminal prompt, when stdin is a terminal.

Otherwise the command stops and names `--key-fd`. `--key-fd` and `--secret-fd` must name different descriptors. Without a terminal, pass `--key-name`. The settlement asset then defaults to `detect`.

Set `key_name` to the full key name. Keep the two input files readable only by your OS account. Use this approach only in a script you wrote and control.

```bash
key_name=
stendar connections add coinbase \
  --key-name "${key_name:?}" \
  --settlement-asset USDC \
  --secret-fd 3 --key-fd 4 --automation \
  3<login-passphrase.txt 4<coinbase-key.pem
```

Reading the login passphrase from a descriptor requires `--automation`. Delete both input files when the command finishes.

No flag, argument, or environment variable carries the key. The command refuses an extra argument with the message `Pass the secret on stdin or with --secret-fd. Flags and environment variables are not accepted.` `stendar invoke` refuses an operation that takes a secret with `This operation takes a secret. Use stendar connections fulfill.`

## Keys that can transfer funds

If Coinbase reports transfer permission, Stendar refuses to connect the key by default. The request stays pending. Stendar removes its copy of the refused key. Create a key without transfer permission and run `stendar connections fulfill <requestId>` with it. Delete the refused key at Coinbase if you no longer need it.

To connect the key anyway, run `stendar connections fulfill <requestId> --accept-withdrawal-risk`. `stendar connections add coinbase` takes the same flag. Stendar records that you accepted the risk, and `stendar doctor` reports the connection with the cause `key_connected_with_transfer_override` until you replace the key. Only a logged-in human can pass the flag. An agent can request a connection but cannot fulfill one.

A trade-only key still lets a thief trade the portfolio at bad prices. Someone who steals the key cannot move funds out of Coinbase, but can sell your assets cheaply or buy at inflated prices, for example in a thin market where the thief trades on the other side. A key without the transfer permission limits the loss to what such trades can take. It does not reduce the loss to zero.

## Read the warnings

On the first live connection Stendar warns that orders use real money and a fill is final. Read the [risk disclosure](https://stendar.com/legal/risk/) before you enable trading.

Check the connection warnings even when the key connected successfully.

| Warning                | What to do                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared_key_risk`      | Use this key only for Stendar. Another tool with the same key can place orders outside Stendar's controls.                                          |
| `key_can_transfer`     | You accepted a key that can move funds. [Disconnect and revoke the key](#disconnect-and-revoke-the-key) and create one without transfer permission. |
| `key_transfer_unknown` | Coinbase did not report the key's transfer permission. Check the key in the Coinbase Developer Platform.                                            |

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

The connection output shows the recorded settlement asset. Check it. Stendar keeps the recorded value for the life of the connection. Stendar books the fees of fills on USD markets in the recorded asset, so a wrong value books those fees in the wrong asset until you disconnect the connection and connect the account again. Follow the [disconnect and revoke steps](#disconnect-and-revoke-the-key) before replacing a key.

## Read balances in books

Run `stendar books balances --connection <connectionId>` with the ID from `stendar connections list`. The [connections guide](/guides/connections/#observation) explains when Stendar observes the portfolio.

Each row shows the account, the asset as Coinbase's currency code, such as `BTC` or `USDC`, the available and held amounts, the posture, and the observed time. A live connection's balances carry the `live_rail` posture and the books account `coinbase:live:<portfolio-uuid>`.

## Disconnect and revoke the key

If you suspect someone else has your key, revoke it at Coinbase immediately. Check for outstanding orders directly at Coinbase.

For a routine disconnect, follow these steps.

1. [Check open actions and disconnect](/guides/connections/#disconnect). Disconnecting stops provider calls. Acknowledging outstanding actions gives up automatic recovery for them.
2. Delete the key in the Coinbase Developer Platform. Coinbase's [API security guidance](https://docs.cdp.coinbase.com/get-started/authentication/security-best-practices) recommends deleting keys you no longer use.

Removing Stendar's local copy does not revoke the key at Coinbase. Until you revoke it, anyone who holds it can still use it.
