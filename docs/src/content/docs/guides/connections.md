---
title: Connections
description: How Stendar connects a provider account through enrollment requests and claims, observes it, reports its health, and disconnects it.
sidebar:
  order: 17
---

A connection is Stendar's record of one provider account that the local daemon reads with a key you entered. Coinbase is the only connector in the alpha. The [Coinbase guide](/guides/coinbase/) covers the key itself.

Every connection has a rail. `live_rail` reaches your real provider account and is the only rail an ordinary installation accepts. `verification_fixture` serves the verification lineage, the installation that Stendar's own verification tooling runs against a test fixture. That lineage accepts no other rail. `stendar connections add coinbase` uses `live_rail` unless you pass `--rail verification_fixture`. On the wrong lineage, the request fails with `rail_not_allowed_in_lineage` and Stendar stores nothing.

Every `stendar connections` command and `stendar books balances` needs a human login. Each command reads the login passphrase at the terminal, or with `--automation` from `--secret-fd <fd>`, as the other curated commands do and the [CLI guide](/guides/cli/#automation) describes.

## What Stendar stores

Stendar stores the private key in the same protected secret store that holds your installation's other secrets. No connection record, audit record, command output, or diagnostic contains the private key.

The connection record holds:

- the connector, its revision, the rail, and the workspace
- the provider account it reads, which for Coinbase is the portfolio UUID and the portfolio type
- the books account ID, such as `coinbase:live:<portfolio-uuid>`
- the settlement asset
- the key name, the public-key fingerprint, and the key algorithm
- the permissions the provider reported for the key, and when Stendar read them
- the warnings, the state, and the observation status

## Enrollment requests and claims

An enrollment request asks a human to connect an account. It names the connector, the rail, an optional label, and who asked. It holds no secret and grants nothing.

A request is `pending` until it becomes `fulfilled`, `declined`, `withdrawn`, or `expired`. It stays valid for one hour by default. The creator can set its validity from one minute to seven days. An agent or automation can hold at most ten pending requests.

A claim binds one pending request to your login session for ten minutes. A request has at most one active claim. Fulfillment consumes the claim. A failed fulfillment releases it. A claim also ends when its ten minutes pass or the daemon restarts. The commands below claim the request for you.

### Agent requests

An agent never handles your key. An agent whose credential has the `connections:request` scope creates a request with the `connections.enrollment-request.create` operation through `stendar invoke` or the [MCP](/guides/mcp/) tool `stendar_connection_request_create`. It can read, list, and withdraw its own requests. Only a human can claim, fulfill, or decline a request.

To answer an agent's request:

1. List the pending requests. Each one shows its requester, connector, rail, and expiry.

   ```bash
   stendar connections requests
   stendar connections requests --limit 20 --cursor <cursor>
   ```

2. Fulfill the request, or decline it.

   ```bash
   stendar connections fulfill <requestId>
   stendar connections decline <requestId>
   ```

`fulfill` takes the same key flags as `add coinbase`. The [Coinbase guide](/guides/coinbase/) lists them.

### Human enrollment

To connect an account yourself, run `stendar connections add coinbase`. It creates a request, claims it, and fulfills it in one interaction.

### Fulfillment

Fulfillment checks the key type, stores the key, and verifies it with the provider. On success, Stendar creates the connection and marks the request `fulfilled`. The command prints the connection, then each warning on its own line.

On failure, the command prints the reason and exits non-zero. The request stays `pending` for a retry with `stendar connections fulfill <requestId>`. Stendar attempts to delete the stored key. If deletion fails, the key can remain in the secret store until cleanup succeeds. Stendar retries pending deletion at daemon startup and during periodic cleanup. The reasons are:

| Reason                      | Meaning                                                                        |
| --------------------------- | ------------------------------------------------------------------------------ |
| `credential_rejected`       | The provider refused the key.                                                  |
| `credential_cannot_view`    | The key lacks the view permission.                                             |
| `unsupported_key_algorithm` | The key is not an ECDSA P-256 key.                                             |
| `account_already_connected` | A connection that is not disconnected already reads that account on that rail. |
| `provider_unreachable`      | Stendar could not reach the provider. Retry later.                             |
| `settlement_asset_unknown`  | Stendar could not detect the settlement asset. The Coinbase guide explains it. |

Each state-changing step retries once with the same idempotency key when its first try fails. When the daemon answers either try with `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT`, the command prints `outcome-unknown` with that code and exits `6`, because the step may still complete. That holds even when the other try was refused or lost. When a try lost its connection after Stendar sent the step, and the other try was lost or refused too, for example with `429 RATE_LIMITED`, the command prints `outcome-unknown` with the code `CONNECTION_LOST` and exits `6`, because the lost try may have committed. Either way, stderr names the check for the step, such as `stendar connections requests`, and also prints the `stendar operation-recover` command that reads the step's record under its key. An answer of `record-unknown` there does not show that the step failed. Do not run the command again while the step may still complete.

When `stendar connections add coinbase` loses the answer to its first step, it may have created an enrollment request that does not show yet. When a later step loses its answer, the result carries the request ID in `requestId`, and stderr names `stendar connections fulfill <request-id>` to finish that request.

## Observation

An observation reads the account's key permissions and balances and publishes the balances to books. Stendar observes a connection:

- right after fulfillment
- after each daemon start, once the listener is up
- when you run `stendar connections refresh <connectionId>`

The alpha has no observation schedule. Stendar runs at most one observation per connection at a time.

A run publishes one complete balance snapshot, or nothing. If any page of the provider's account list fails, the run publishes nothing. A snapshot of more than 1,000 accounts fails with `snapshot_too_large`, and so does an account list that still names another page after six pages. Each page asks Coinbase for 250 accounts, so six pages always reach the 1,000-account bound first.

Books needs a confirmed clock to order observations. The clock is unconfirmed for about a minute when the daemon starts after a reboot, or when the system clock changed while the daemon was stopped. A run in that window makes no provider call, records `clock_uncertain`, and retries 60 seconds later. That retry is not a failure. After any other failure, Stendar does not observe the connection again until you refresh it or the daemon restarts.

To read the published balances:

```bash
stendar books balances
stendar books balances --connection <connectionId> --limit 50 --cursor <cursor>
```

Each row shows the account, asset, available amount, held amount, posture, and observed time. The posture is the connection's rail, so a live connection's balances carry `live_rail`. Balance reads are human-only.

## Health and blocked connections

```bash
stendar connections list
stendar connections list --limit 20 --cursor <cursor>
stendar connections show <connectionId>
```

`show` prints the state, rail, account, settlement asset, permissions, warnings, and the last observation. Observation health is `unobserved`, `healthy`, or `failing`. The observation status also records the last attempt, the last success, the last failure with its reason, and the count of consecutive failures.

A connection is `active`, `blocked`, or `disconnected`. Stendar blocks a connection for one of two reasons:

- `credential_rejected`: the provider refused the key, for example after you deleted it.
- `account_binding_mismatch`: the key now reaches a different account than the one Stendar connected.

A blocked connection makes no provider calls. `stendar connections refresh` rejects it with `not_active`. To restore access, disconnect the blocked connection and connect the account again.

An agent with the `connections:read` scope can read and list connections. Its view leaves out the key name, the fingerprint, the warnings, and the balances.

## Replace a key

Credential replacement is unavailable in the alpha. `stendar connections fulfill` refuses a `credential_replacement` request with `CREDENTIAL_REPLACEMENT_UNAVAILABLE` and exits `2`. Decline that request with `stendar connections decline <requestId>`.

To change a connection's key, disconnect the connection and connect the account again with the new key.

## Disconnect

```bash
stendar connections disconnect <connectionId>
```

Disconnection sets the connection to `disconnected` and stops every provider call for the connection. Stendar attempts to delete its copy of the key. If deletion fails, the key can remain in the secret store until cleanup succeeds. Stendar retries pending deletion at daemon startup and during periodic cleanup. Books keeps the balances that the connection already published.

Stendar never revokes a key at the provider. After disconnection, the command prints the following reminder. The reminder does not confirm that local deletion succeeded:

```text
Stendar attempts to remove its copy of the key. Cleanup may still be pending. The key still works at Coinbase until you delete it in your Coinbase Developer Platform settings.
```

Delete the key at the provider yourself. The [Coinbase guide](/guides/coinbase/#disconnect-and-revoke-the-key) shows where.
