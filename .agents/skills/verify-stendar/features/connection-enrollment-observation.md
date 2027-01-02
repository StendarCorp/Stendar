# Connector enrollment and observation

An agent asks for a Coinbase connection on the `live_rail` rail, which reaches a fake Coinbase exchange the verifier runs on loopback. The enrolled human fulfills the request with a key the verifier generates at run time. The fixture reports that the key can transfer funds, so the first fulfillment is refused and the request stays pending. The human fulfills it again with `--accept-withdrawal-risk`. The connection becomes active on the fixture portfolio, and its balances publish with `live_rail` posture. Two human refreshes then prove that an unchanged snapshot writes nothing and a changed snapshot publishes once. The agent sees only its limited view. The human disconnects, and after the daemon stops, custody holds no provider credential handle. This is release QA end state 4.

## Sub-features

- Agent enrollment request that stays `pending` and creates no connection
- Refusal of a key that can transfer funds when the human omits `--accept-withdrawal-risk`
- Human fulfillment through `stendar connections fulfill --accept-withdrawal-risk` with the private key on a descriptor
- Enrollment verification and observation against the Coinbase protocol fixture
- Balance publication with `live_rail` posture
- A refresh with unchanged fixture balances that adds no balance row and no audit record
- A refresh with one changed asset that publishes that balance once
- The agent view of `connections.read`
- Disconnection after which the fixture records no request for the next 3 seconds
- Custody inspection after the daemon stops
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential with the connection scopes:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier connections agent' --scope connections:request --scope connections:read --expires-in 90d --output-fd 3
```

The agent drives `connections.enrollment-request.create`, `connections.enrollment-request.read`, `connections.read`, and `lifecycle.status` through `stendar describe` and `stendar invoke`. The human uses:

```bash
stendar connections list
stendar connections fulfill <request-id> --key-name <key-name> --key-fd 3
stendar connections fulfill <request-id> --key-name <key-name> --key-fd 3 --accept-withdrawal-risk
stendar connections show <connection-id>
stendar connections refresh <connection-id>
stendar connections disconnect <connection-id>
stendar books balances
stendar audit read --limit 50 --cursor <nextCursor>
stendar audit verify
```

## Driving it with the verification helper

The scenario launches the production daemon entry on fresh ordinary state, inside a private mount namespace where `api.coinbase.com` and `api.exchange.coinbase.com` resolve to a fake Coinbase exchange on port 443 of a loopback address the run picks inside `127.0.0.0/8`. The runner mints that exchange's certificate for both hosts and hands the daemon the run's CA in `NODE_EXTRA_CA_CERTS`, so the daemon's own HTTPS transport, its JWT signing, and the live rail carry every request. [Scenarios against a fake Coinbase exchange](../SKILL.md#scenarios-against-a-fake-coinbase-exchange) owns that launch. Outside continuous integration, a run that is not already root takes the root that launch needs only when it sets `STENDAR_VERIFY_ALLOW_SUDO=1`, and this scenario fails naming that variable otherwise. The exchange answers from the Coinbase protocol fixture, which the runner configures in `exchange.json` beside its state. The fixture serves portfolio `3c9f1a52-7d4e-4b8a-9e61-2f0d8c4b7a13` of type `DEFAULT` with view, trade, and transfer permissions. Its five balance snapshots are A, A, A, A, and B. A holds 120.25 USD and 0.5 BTC with nothing on hold. B changes BTC to 0.75. The verifier generates one P-256 key when it loads the scenario, puts only the public key in the configuration, and registers the private key, the key name, and the key fingerprint as run secrets.

The helper enrolls, verifies the audit chain, and issues the agent credential. The agent creates a `new_connection` request for `coinbase-advanced-trade` on `live_rail`, and the human lists connections. The agent then polls `lifecycle.status` until it reports `clock: "trusted"`, for at most the trusted-time stability window, `TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS` in control, plus 15 seconds. Fulfillment fails with `clock_uncertain` before that.

The human runs `stendar connections fulfill` with the passphrase on stdin and the private key on descriptor 3, without `--accept-withdrawal-risk`. Its enrollment verification reads the first A, and the daemon refuses the key. The agent reads the request, and the human lists connections. The human runs the same command with `--accept-withdrawal-risk`. Its enrollment verification reads the second A. The agent reads the request. The helper polls `stendar connections show` every 500 milliseconds, for at most 30 seconds, until the observation records a new success and no pending refresh. The post-enrollment run reads the third A, and the human reads `stendar books balances`.

The human refreshes twice. Each time the helper reads balances and audit event types before the refresh, waits for the next successful observation, and reads both again. The first refresh reads the fourth A. The second reads B. The agent then reads the connection. The human disconnects, the helper counts the fixture's recorded requests, waits 3 seconds, longer than the connections fiber's 1-second idle poll, and counts again. The helper verifies the audit chain. After the runner stops the daemon, the scenario's `afterStop` phase calls `listVerificationCustodyHandles` on the scenario state with the verifier's custody passphrase.

The feature passes when:

- `connection-request-inert`: the agent request is `accepted` and `pending`, and the human's connection list is empty.
- `connection-transfer-key-refused`: the fulfill command without `--accept-withdrawal-risk` exits 2 with `failed` and reason `credential_can_transfer`, the request still reads `pending`, and the human's connection list is empty.
- `connection-fulfillment-atomic`: the fulfill command with `--accept-withdrawal-risk` exits 0 with `accepted`, the connection is `active` and bound to the fixture portfolio with account kind `DEFAULT`, and the request reads `fulfilled` with the new connection.
- `connection-transfer-override-recorded`: the connection from that command records `transferOverride: true` and carries the `key_can_transfer` warning.
- `connection-observation-coherent-snapshot`: the balances after enrollment are exactly the A balances, each with posture `live_rail`.
- `connection-observation-idempotent`: the first refresh is `accepted`, and the balance rows, including their observation IDs, and the audit event types are unchanged.
- `connection-observation-change-publishes-once`: the second refresh is `accepted`, the balances equal B, BTC has a new observation, USD keeps its observation, and the audit log gains exactly one `books.connection-observation.published`.
- `connection-agent-view-limited`: the agent's `connections.read` returns `visible` with view `agent` and exactly the fields `accountId`, `accountKind`, `blockedReason`, `canTrade`, `connectionId`, `connectorId`, `connectorRevision`, `providerAccountRef`, `rail`, `settlementAsset`, `state`, and `version`.
- `connection-disconnect-removes-key`: the disconnect is `accepted`, the connection reads `disconnected`, and the fixture records no request in the 3 seconds after the disconnect.
- `audit-intact`: the audit chain verifies at the start and at the end.
- `connection-custody-empty`: after the daemon stops, custody lists no `provider-credential` handle.

Evidence:

- `connection-01-enrollment.json`
- `connection-02-audit-initial.json`
- `connection-03-credential-issue.json`
- `connection-04-request.json`
- `connection-05-transfer-refusal.json`
- `connection-06-fulfillment.json`
- `connection-07-enrollment-balances.json`
- `connection-08-idempotent-refresh.json`
- `connection-09-change-refresh.json`
- `connection-10-agent-view.json`
- `connection-11-disconnect.json`
- `connection-12-audit-final.json`
- `connection-13-custody.json`

The evidence records projections, not raw provider-facing output. The fixture request list records each request's endpoint, status, JWT verification, and whether it was signed with the generated key, never the key name. The custody file records only the handle count.

## Gotchas

The Coinbase fixture answers in the formats Coinbase publishes. It proves Stendar's handling of those formats, not compatibility with Coinbase's live API, real keys issued by Coinbase, or live rate limits. The TLS is real, but its trust anchor is the run's own CA, not a public one.

The scenario applies to any build and is a required end state on the workspace and installed builds. On an installed build the daemon is the release's own program. It runs on its own daemon after the production group and declares no prerequisites. When the host redirect cannot be set up, the scenario fails with the missing capability named; the runner never skips it for that.

Its daemon kind carries the Coinbase fixture configuration, so the scenario cannot be declared without one.

The custody check runs only after the daemon has exited, because the encrypted custody file admits one holder of its occupancy lock. If the daemon is still running when the check is due, the runner fails `connection-custody-empty` instead of reading custody.
