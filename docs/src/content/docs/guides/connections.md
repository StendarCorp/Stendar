---
title: Connections
description: How Stendar connects a provider account through enrollment requests and claims, observes it, reports its health, and disconnects it.
sidebar:
  order: 17
---

A connection links a provider account to your local Stendar daemon. Use this page to check the connection, refresh balances, or disconnect the account. For an example of how to create an API key and connect an account, see [Connect Coinbase](/guides/coinbase/).

An ordinary installation connects to your actual account with `live_rail`. The connection can read balances while live trading stays off. Stendar's own test installations use `verification_fixture`. They run against a test fixture. An ordinary installation rejects that option with `rail_not_allowed_in_lineage`.

Every `stendar connections` command and `stendar books balances` needs a human login. Each command reads the login passphrase at the terminal, or with `--automation` from `--secret-fd <fd>`, as the other curated commands do and [Automation](/guides/cli/#automation) describes.

## What Stendar stores

Stendar stores the private key in the daemon's encrypted secret file. No connection record, audit record, command output, or diagnostic contains the private key.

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

An enrollment request contains no key. Enter the key yourself when you fulfill the request. An agent whose credential has the `connections:request` scope creates a request with the `connections.enrollment-request.create` operation through `stendar invoke` or the [MCP](/guides/mcp/) tool `stendar_connection_request_create`. It can read, list, and withdraw its own requests. Only a human can claim, fulfill, or decline a request.

To review a request, run `stendar connections requests`. Check the requester, connector, rail, and expiry. If the list has another page, use `stendar connections requests --limit 20 --cursor <cursor>` with the returned cursor.

Choose one response for the request ID you checked.

- To connect the account, run `stendar connections fulfill <requestId>`.
- To refuse the request, run `stendar connections decline <requestId>`.

`fulfill` takes the same key flags as `add coinbase`. The [Coinbase guide](/guides/coinbase/) lists them.

`decline` prints the request with `kind: declined` and its `state: declined`. A request that is no longer pending is refused with `not_pending`, and the command exits `2`.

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

Stendar sends each state-changing step once. When it cannot tell whether the step took effect, the command prints `outcome-unknown` with a code and exits `6`, because the step may still complete:

| Code                                                      | Cause                                                                                                                      |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `CONNECTION_LOST`                                         | The connection was lost after Stendar sent the step.                                                                       |
| `REQUEST_TIMEOUT`                                         | The daemon did not finish the step in time.                                                                                |
| `MALFORMED_RESPONSE`                                      | The answer does not fit the step, or is about another request or connection.                                               |
| `DISCLOSURE_FAILED`, `OUTPUT_INVALID`, `OUTPUT_TOO_LARGE` | The daemon ran the step and withheld its answer.                                                                           |
| Any other code                                            | The daemon rejected the step with a code that this version of the CLI does not know.                                       |
| `VERSIONS_DIFFER`                                         | The CLI and the daemon come from different Stendar builds, and the CLI cannot read the answer. Stderr names both versions. |

When the CLI and the daemon come from different Stendar builds, stderr names both versions under the other codes too.

The command prints nothing of an answer it cannot accept, and it does not go on to the next step. In each case, stderr names the check for the step, such as `stendar connections requests`. When the daemon can look the step up by its key, stderr also prints the `stendar operation-recover` command that reads its record. An answer of `record-unknown` there does not show that the step failed. Do not run the command again while the step may still complete.

When `stendar connections add coinbase` loses the answer to its first step, it may have created an enrollment request that does not show yet. When a later step loses its answer, the result carries the request ID in `requestId`, and stderr names `stendar connections fulfill <request-id>` to finish that request.

## Observation

An observation reads the account's key permissions and balances and publishes the balances to books. Stendar observes a connection:

- right after fulfillment
- after each daemon start, once the listener is up
- when you run `stendar connections refresh <connectionId>`

The beta has no observation schedule. Stendar runs at most one observation per connection at a time.

A run publishes one complete balance snapshot, or nothing. If any page of the provider's account list fails, the run publishes nothing. A snapshot of more than 1,000 accounts fails with `snapshot_too_large`.

Books needs a confirmed clock to order observations. The clock is unconfirmed for about a minute when the daemon starts after a reboot, or when the system clock changed while the daemon was stopped. A run in that window makes no provider call, records `clock_uncertain`, and retries 60 seconds later. That retry is not a failure. After any other failure, Stendar does not observe the connection again until you refresh it or the daemon restarts.

Read the published balances with `stendar books balances`. For another page of a connection's balances, use `stendar books balances --connection <connectionId> --limit 50 --cursor <cursor>`.

Each row shows the account, asset, available amount, held amount, posture, and observed time. The posture is the connection's rail, so a live connection's balances carry `live_rail`. Balance reads are human-only.

## Health and blocked connections

Run `stendar connections list` to find the connection ID. Use `stendar connections list --limit 20 --cursor <cursor>` for the next page. To inspect one connection, run `stendar connections show <connectionId>`.

`show` prints the state, rail, account, settlement asset, permissions, warnings, and the last observation. Observation health is `unobserved`, `healthy`, or `failing`. The observation status also records the last attempt, the last success, the last failure with its reason, and the count of consecutive failures.

A connection is `active`, `blocked`, or `disconnected`. Stendar blocks a connection for one of two reasons:

- `credential_rejected`: the provider refused the key, for example after you deleted it.
- `account_binding_mismatch`: the key now reaches a different account than the one Stendar connected.

A blocked connection makes no provider calls. `stendar connections refresh` rejects it with `not_active`. To restore access, disconnect the blocked connection and connect the account again.

An agent with the `connections:read` scope can read and list connections. `stendar mcp setup` grants that scope by default. The agent's view gives the `connectionId` that a plan names as its `bindingId` and the `accountId` that the plan names as its account. It leaves out the key name, the fingerprint, the warnings, and the balances.

## Replace a key

Credential replacement is unavailable in the beta. `stendar connections fulfill` refuses a `credential_replacement` request with `CREDENTIAL_REPLACEMENT_UNAVAILABLE` and exits `2`. Decline that request with `stendar connections decline <requestId>`.

To change a connection's key, disconnect the connection and connect the account again with the new key.

## Disconnect

Before disconnecting, check `stendar actions list` and review [orders that may still settle](/guides/live-controls/#what-an-orders-record-proves) on your exchange. Wait for open actions to finish if you want Stendar to keep checking their outcomes.

:::caution
With open actions, the command refuses to disconnect and lists the affected actions. Following its `--acknowledge-outstanding` instructions gives up automatic recovery for those actions. An order may still fill on your exchange. Do not repeat an [uncertain order](/guides/live-controls/#weak-recovery).
:::

Run `stendar connections disconnect <connectionId>` with the ID from `stendar connections list`.

Disconnection sets the connection to `disconnected` and stops every provider call for the connection. Stendar attempts to delete its copy of the key. If deletion fails, the key can remain in the secret store until cleanup succeeds. Stendar retries pending deletion at daemon startup and during periodic cleanup. Books keeps the balances that the connection already published.

Deleting the local connection leaves the API key active. Revoke it through your exchange. For Coinbase, follow [Disconnect and revoke the key](/guides/coinbase/#disconnect-and-revoke-the-key).
