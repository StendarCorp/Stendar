# @stendar/mcp

`@stendar/mcp` is Stendar's MCP server. An agent client on the same machine starts the `stendar-mcp-stdio` binary. An agent that runs elsewhere reaches the `stendar-mcp-http` binary through a tunnel the user runs. Both servers call the local daemon with the agent's own credential. The daemon evaluates policy, records approval decisions, and executes orders that policy, a standing authorization, or a human decision authorizes. The daemon owns the audit log. The MCP server holds no durable state.

The source lives at `ai/mcp`. The package is `private: true` at version `0.0.0`.

## Usage

```sh
stendar-mcp-stdio --credential <name>
```

`--credential=<name>` works the same way. `<name>` is 1 to 64 lowercase letters, digits, and hyphens. The client configuration names the credential. It never holds the secret. The binary starts without a daemon, a trust record, or a credential, and the first tool call reports what is missing.

The server serves MCP revision 2026-07-28, with a private one-hour cache hint on `tools/list` and `server/discover`, and the 2025-11-25, 2025-06-18, and 2025-03-26 revisions. It exits when stdin closes and on `SIGINT`, `SIGTERM` or `SIGHUP`, and at most five seconds after the signal.

## HTTP mode

```sh
stendar-mcp-http --credential <name> [--listen <host:port>] [--allowed-host <name>]... [--allow-origin <hostname>]... [--allow-non-loopback] [--max-tool-input-elements <count>] [--cloudflare-access <team>/<aud> | --tailscale-login <login>...]
```

`stendar-mcp-http` serves the same tools over MCP Streamable HTTP at `/mcp`, for the same MCP revisions. It is for an agent that cannot start a local process, such as a hosted agent. It opens one HTTP port on this machine, and the user puts their own tunnel in front of it, which decides who on the network can reach that port. Stendar runs no tunnel and hosts nothing. The [remote agents guide](https://docs.stendar.com/guides/remote-agents/) covers the setups and the limits of this mode.

- It listens on `127.0.0.1:7341` by default. `--listen` changes the address. A non-loopback address is refused unless `--allow-non-loopback` is given, and then the server warns that anyone who can reach it can try the token, and that without TLS in front the token crosses the network in plain text.
- `--credential` is required. Every request must carry `Authorization: Bearer <token>`. On every request the server reads `<config directory>/agent-credentials/<name>.remote-token`, where the config directory on a system install is `~/.config/stendar` in the home of the account the server runs as, with the same ownership and permission checks as the credential file. The file holds the token's SHA-256 digest, its creation time, and its expiry, never the token. A request is refused with `401` when the header is missing, the token does not match in a constant-time compare, the token has expired, or the file is missing, malformed, or readable by others. A replaced or deleted file takes effect on the next request.
- After 10 refused tokens within a minute, every request gets `429` for a minute. The throttle is global, because behind a tunnel every caller has the same address. Token checks that are still running, including a second lock that waits for the Cloudflare keys, count toward the 10, so a request that would pass that count gets `503` until one finishes.
- A `Host` header must name `localhost`, `127.0.0.1`, `[::1]`, or a name given with `--allowed-host`, such as the tunnel's hostname. A loopback name must also carry the port the server listens on. A request with an `Origin` header must name a hostname given with `--allow-origin`. Clients that are not browsers send no `Origin`. Either refusal is `403`.
- A body over 1 MiB gets `413`. A body that ends before it is complete is logged as an `incomplete` refusal, and a request still unfinished after five minutes is closed with `408`. More than 16 requests in flight get `503`.
- By default, Streamable HTTP limits tool arguments to 16,384 object members and array items combined, including nested values. The server checks the limit before validating the tool's input schema. A higher limit lets one request use more memory and can make the server stop responding. Set `--max-tool-input-elements <count>` to a positive decimal integer up to `9007199254740991` to change the limit. Above the default, the server warns on stderr at startup. See [Connect an agent client](https://docs.stendar.com/guides/mcp/#reach-stendar-from-an-agent-that-runs-elsewhere).
- The server never logs the token, the credential, or a request body.

### Second lock

When the tunnel adds a signed identity, the server can check it as well as the bearer token, so a request needs two separate secrets. Give one of these flags:

- `--cloudflare-access <team>/<aud>` takes your Cloudflare Zero Trust team name and the AUD tag of the Access application in front of the tunnel. Every request must carry a `Cf-Access-Jwt-Assertion` header with an RS256 token that the team's key signed, whose `iss` is `https://<team>.cloudflareaccess.com`, whose `aud` contains the AUD tag, whose `nbf` is no more than a minute ahead of the local clock, and that has not expired. The server fetches the keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, your own team's address, and from nowhere else. It keeps them for an hour and fetches them again sooner when a token names a key it does not have, at most once every 30 seconds. While the keys cannot be fetched, a request that passes the bearer check and carries a token whose claims hold gets `503`, which does not count toward the throttle. A failed fetch for an unknown key keeps the keys fetched within the hour.
- `--tailscale-login <login>` takes a Tailscale login, such as `alice@example.com`, and can be given more than once. Every request must carry Tailscale Serve's `Tailscale-User-Login` header naming one of them, compared without case. Serve's HTTP proxy removes that header from incoming requests and sets it only for traffic from your tailnet. It sends none for Funnel traffic or for tagged devices, so those requests are refused. The flag is refused unless `--listen` is a loopback address. Even there, any program on this machine can connect and set the header itself, so the lock holds only when Serve's HTTP proxy is the one thing that forwards to the port. A `tailscale serve --tcp` forward, or another tunnel such as `cloudflared`, passes the caller's own header through.

The server checks the second lock only after the bearer token passes. A request that fails it gets the same `401` as a wrong token, and it counts toward the throttle. The server logs that a request failed the second lock, never the header's value, and it does not pass the Cloudflare header on to the tools. Giving both flags is refused, because a request comes through one tunnel.

The agent's credential decides what the remote agent can do, as with stdio. The bearer token only decides who may reach the server.

## Package interface

`src/index.ts` exports:

- `createMCPServer(config)`, which returns the MCP server with its tools and instructions. `config` names the credential, the platform, and the environment that locates the installation.
- `parseMaxToolInputElements(value)`, which accepts a positive safe integer from 1 through `Number.MAX_SAFE_INTEGER` or a string of decimal digits in that range. It returns a `MaxToolInputElements` value or `undefined` for invalid input.
- `connectStdio(factory)`, which serves a server factory over stdin and stdout for every supported MCP revision.
- `parseCredentialName(value)`, which returns a credential name when the value follows the naming rule.

If you build your own HTTP adapter, pass the parsed value as `MCPServerConfig.maxToolInputElements`. When you omit the option from `createMCPServer`, the server sets no element limit. The `stendar-mcp-http` launcher applies the default shown above unless you pass `--max-tool-input-elements`.

## Credential file

On every tool call the server reads `<config directory>/agent-credentials/<name>.credential`. The config directory comes from the installation layout, which honors `STENDAR_LOCAL_RUNTIME_CONFIG_DIR`. The server checks, on every call:

- The directory belongs to the current user and grants no group or other access.
- The file is a regular file, not a symbolic link, belongs to the current user, and grants no group or other access.
- The file holds exactly one agent credential secret, with an optional trailing newline.

A replaced file takes effect on the next call. `stendar mcp setup <client>` issues the credential and writes the file. The server reads no secret from an environment variable, an argument, or stdin.

## Tools

| Tool                                | What it does                                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stendar_capabilities`              | Reports the protocol major, `catalogRevision`, `maximumWaitMs`, the agent's principal, each tool's availability, and the capability family statuses. Creates no state.                                                               |
| `stendar_query`                     | Runs any read operation the agent can see, named by its operation ID as `kind`, with `arguments`. It can first wait for one durable record to change, or check a lost call by its `idempotencyKey`. Creates no state.                |
| `stendar_exchange_plan`             | Calls `exchange.plan` with the agent's input and returns an inert plan with its `planId`, `planDigest`, preview, and policy expectation. Moves no money.                                                                             |
| `stendar_plan_propose`              | Calls `action.propose` with a stored plan's `planId` and `planDigest` and the agent's `idempotencyKey`. The action may execute at once if policy allows it or a standing authorization covers it. Live trading controls still apply. |
| `stendar_control_request_create`    | Calls `authority.control-change.create` with the agent's `proposal`, such as a standing authorization or a policy change, and its `idempotencyKey`. Creates an inert request that grants nothing until a human accepts it.           |
| `stendar_connection_request_create` | Calls `connections.enrollment-request.create` with a connector, a rail, and the agent's `idempotencyKey`. Creates an inert enrollment request that holds no secret and grants nothing. A human enters the key in the CLI.            |
| `stendar_action_cancel`             | Calls `action.cancel` with an `actionId` and the agent's `idempotencyKey`. Requests cancellation of any visible action that has not ended, including one that waits for approval.                                                    |
| `stendar_emergency_stop`            | Calls `authority.emergency.stop` with a `scope` and the agent's `idempotencyKey`. Stops new and unstarted financial work at a scope the agent may stop, such as its own self scope.                                                  |
| `stendar_approval_card_answer`      | App-only visibility. Relays the approval card's Approve or Reject answer to `authority.proposal-card.answer`. The daemon checks the credential and the decision binding. `stendar_capabilities` omits the tool.                      |

Each result carries the envelope in `structuredContent` and compact JSON in its text.

Every tool calls local-runtime through the `OperationClient` of `@stendar/operation-client`. Before a call, the client reads the operation's description and sends the exact contract version and digest it names. An answer counts only when it carries the call's own request ID, fits this build's contract for the operation, and is about what the call asked for. A change goes out once, also when the runtime describes another version of the operation than this build. What a tool returns for any other answer depends on the call:

| Call     | Result                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------- |
| A change | Outcome `lost` with code `response_lost`, because the change may have taken effect                               |
| A read   | Outcome `rejected` with code `ANSWER_UNREADABLE`, or `VERSIONS_DIFFER` when the two builds define it differently |

The daemon's own rejection of a change counts as lost too, unless `rejectionChangedNothing` in `@stendar/control/contracts` lists its code. So a rejection code that this version does not know never reads as proof that nothing changed.

Every lost answer carries the `requestId` the server sent. When the two builds define the operation differently, `error.message` names both versions, whatever happened to the answer. A read whose envelope cannot be read keeps its code `MALFORMED_RESPONSE` and gains that message. An answer to a wait counts only when it is about the record the agent named. The server never returns the content of an answer that does not count. A `recover` of a kind whose described recovery does not parse returns `MALFORMED_RESPONSE` and sends no recovery.

`stendar_capabilities` reports `stendar_query` as `available` when the runtime lists the `describe`, `query`, and `wait` facilities. Without `wait`, it is `limited`. Without `describe` or `query`, it is `unavailable`. It reports `stendar_exchange_plan`, `stendar_plan_propose`, `stendar_control_request_create`, `stendar_connection_request_create`, `stendar_action_cancel`, and `stendar_emergency_stop` with the availability, restoring unit, and blocker that the runtime lists for `exchange.plan`, `action.propose`, `authority.control-change.create`, `connections.enrollment-request.create`, `action.cancel`, and `authority.emergency.stop`. An operation the runtime does not list is `unavailable`.

Every tool declares all four annotation hints. The read tools are read-only, non-destructive, idempotent, and closed-world. `stendar_exchange_plan` is open-world and not idempotent. `stendar_plan_propose` is open-world, destructive, and idempotent. `stendar_control_request_create` and `stendar_connection_request_create` are closed-world, non-destructive, and idempotent. `stendar_action_cancel` and `stendar_emergency_stop` are closed-world, destructive, and idempotent, because they end pending work. `stendar_approval_card_answer` is open-world, destructive, and idempotent, like the proposal it decides. The hints serve the client's own confirmation and grant no authority.

### Plans and proposals

Both input schemas come from the owning contracts: `exchange.plan` from `@stendar/feature-exchange/assembly`, and `action.propose` from `@stendar/control/actions/operations` without `callerRequestId`. The server makes one fresh request ID per call. It sends that ID as the envelope `requestId`, and for a proposal also as `callerRequestId`, and copies the agent's `idempotencyKey` into the envelope.

When the runtime lists the operation as `unavailable`, the tool returns `isError: true` with outcome `unavailable` and the runtime's blocker code, message, and restoring unit, and invokes nothing. A daemon without an execution binding returns `CAPABILITY_UNAVAILABLE` for `stendar_exchange_plan`.

`exchange.plan` takes no `idempotencyKey`. A plan answer can be lost after the server sent the request, and the runtime may already have stored a plan. Then the result is `isError: true` with outcome `lost`, code `response_lost`, `retryable: false`, the sent `requestId`, and `next: null`. These answers count as lost: a connection that fails after the request was sent, a listener `REQUEST_TIMEOUT` or `MALFORMED_RESPONSE`, and an answer that is not a valid plan result. So do a runtime `DISCLOSURE_FAILED`, a code from `POST_HANDLER_INVOCATION_REJECTION_CODES` in `@stendar/control/contracts`, which the runtime sends only after the handler ran, and a rejection code that this version does not know. A stored plan stays inert and moves no money. No tool reads a plan back, and another call stores another plan, so the agent proposes only a `planId` it received. A connection that fails before the request was written, a trust failure, a failed TLS handshake, and a refusal before the handler ran keep their blockers and rejections.

A result that local-runtime recorded is a successful tool result, including a stored plan, a `denied` action, and a replayed proposal. When the runtime answers but records nothing, the result is `isError: true` with outcome `refused`. `result` holds the runtime's complete answer, and `next` is `null`. A blocked plan, a plan under an uncertain clock, and a proposal the runtime refuses with `kind: "rejected"` are refused. Each tool's `outputSchema` lists the result kinds under each outcome. A successful proposal result adds `next` from the action alone:

| Action state and pending reason                                                      | `next.command`                               | `next.guidance`                                                                                                    |
| ------------------------------------------------------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `awaiting_approval`, none                                                            | `stendar proposals decide <actionId>`        | A human decides with `stendar proposals decide <actionId>`, or in a messaging channel if one offers this decision. |
| `awaiting_approval`, `approval_destination_unavailable` or `approval_route_conflict` | `stendar proposals retry-routing <actionId>` | A human sets a route, then runs `stendar proposals retry-routing <actionId>`.                                      |

Any other action state has no `next`. The tools only name these commands, and no tool calls a routing operation.

When the action waits with no pending reason, the client declared form elicitation, the credential holds `actions:approve-on-card`, and `authority.proposal-card.read` answers `asking`, `stendar_plan_propose` returns `input_required` with one form elicitation instead. The form shows the decision material's terms and offers `approve` and `reject`, or only `reject` when the read says the trade is above the card cap. The server keeps the card's action ID, plan digest, material digest, assignment version, the client's reported name and version, and the proposal result in an HMAC-sealed `requestState` with a per-process key and a ten-minute life. On 2025-era connections the SDK's shim sends the same form as a server-to-client `elicitation/create` request. On re-entry only an accepted, valid choice goes to `authority.proposal-card.answer`, and the result adds `card`. `decided` carries the outcome and the action's ID, version, and state after the decision. `not_decided` carries a reason. A declined or cancelled form, or an answer outside `approve` and `reject`, sends nothing and reads `dismissed`. An `approve` on a reject-only card sends nothing and reads `above_cap`. An answer the runtime refused before its handler ran reads `not_sent`. `outcome_unknown` means the answer was sent and its result lost, or rejected with a code that this version does not know, so it may have been recorded. Missing, expired, or unverifiable `requestState`, or one sealed for another `idempotencyKey`, is treated as a fresh call: the server proposes again and asks on a new card. Only `decided` clears `next`. The card answer is the only MCP input that counts as approval, and the runtime records it as the assigned human's decision with the reported client name and version.

A client that declared the `io.modelcontextprotocol/ui` extension with `text/html;profile=mcp-app` and not form elicitation gets the card as an MCP App instead. `stendar_plan_propose` carries `_meta.ui.resourceUri` `ui://stendar/approval-card`, and the server serves that resource as one self-contained HTML page with the `text/html;profile=mcp-app` MIME type and no outside origins. After the same card read, the result returns at once with `next` naming the card and the decide command, and its `_meta` key `stendar/approval-card` holds the terms, the offered choices with their button titles, the outcome texts the page shows, and a token: the same sealed card state, minted by the same per-process key. The page renders the terms as text and posts `tools/call` for `stendar_approval_card_answer` with the token, the action ID, plan digest, material digest, and `decision`. That tool carries `_meta.ui.visibility` `["app"]`, so the host does not list it to the model. It relays the choice through the same `authority.proposal-card.answer` path and returns `card` and `next`. It reads `not_decided` `not_shown` and sends nothing when the connection did not declare the extension, the token does not verify, or its action ID or a digest differs from the input. The runtime applies the same scope, cap, and binding checks to both cards.

If the connection fails after the server sent a proposal, the result is `isError: true` with outcome `lost`, code `response_lost`, `retryable: true`, the sent `requestId`, and the `idempotencyKey`. Its `next` has kind `check` and names the `stendar_query` arguments that recover the record by its `idempotencyKey`. When the runtime lists no `recover` facility, or describes an operation that it cannot look up by key, the result has `retryable: false`, `next: null`, and a `message` that says Stendar could not confirm that the runtime can look the call up, so the agent checks its effect before another call. That holds for the control-change request, the connection request and the cancellation too. With a check, the guidance says that a repeat with the same arguments and the same `idempotencyKey` returns the first call's record when that call took effect and makes no second change. It also says that a repeat under a new `idempotencyKey` starts a new call. A recovery that finds no record reads `not-found-yet`, because the proposal may still be running, and its guidance gives the same advice. A runtime `DISCLOSURE_FAILED`, `OUTPUT_INVALID`, or `OUTPUT_TOO_LARGE` answer to a proposal, which the runtime sends only after the handler ran, returns the same lost result. So does a rejection code that this version does not know. A connection that fails before the server wrote the proposal, such as a missing socket, a refused connection, or a reset while connecting, returns `runtime_unreachable`. A trust record that is malformed or pins another identity, or a failed TLS handshake, returns `runtime_trust_invalid`. A listener refusal returns a rejection. In each case the runtime never accepted the proposal. A listener `REQUEST_TIMEOUT` or `MALFORMED_RESPONSE` also returns `response_lost`, because the runtime received the proposal and may still record it or may already have recorded it. The CLI's Telegram token replace and disconnect commands treat the same codes as an unknown outcome. An answer to the proposal that does not count, such as one about another plan, returns `response_lost` too. The operation client alone decides whether a failed call was sent, so a failed lookup before the call is never reported as lost. The server never retries a proposal by itself.

### Control-change requests

The `stendar_control_request_create` input schema is the `authority.control-change.create` contract input from `@stendar/control/authority/operations` without `callerRequestId`. The server fills `callerRequestId` and the envelope `requestId` with one fresh request ID per call and copies the agent's `idempotencyKey` into the envelope, as it does for a proposal. The same `idempotencyKey` returns the same request.

A result whose request is `pending` adds `next`:

| Request state | `next.command`                        | `next.guidance`                                             |
| ------------- | ------------------------------------- | ----------------------------------------------------------- |
| `pending`     | `stendar requests decide <requestId>` | A human decides with `stendar requests decide <requestId>`. |

A messaging channel never decides a control change, so the guidance names none. Any other request state has no `next`. A request the runtime refuses with `kind: "rejected"` records nothing and returns outcome `refused`. A lost response after the server sent the request returns `response_lost` with a `stendar_query` check that recovers the request by its `idempotencyKey`. The tool description and the check's guidance say that a repeat under a new `idempotencyKey` starts a new call, which can record a second request. A pending request with the same terms answers that repeat, but once the first request is no longer pending, the repeat records a second one. The tool never calls a decision operation. A human accepts the request in the CLI, and the agent then sees the change through `stendar_query`, for example `authority.standing-authorization.list`.

### Connection requests

The `stendar_connection_request_create` input schema is the `connections.enrollment-request.create` contract input from `@stendar/connections` without `callerRequestId`. It takes `kind` `new_connection` or `credential_replacement` with its `targetConnectionId`, a `connectorId`, a `rail`, an optional `label`, and an optional `validityMilliseconds`. The server fills `callerRequestId` and the envelope `requestId` with one fresh request ID per call and copies the agent's `idempotencyKey` into the envelope, as it does for a proposal. The same `idempotencyKey` returns the same request with `replayed: true`. An agent credential without the `connections:request` scope gets the runtime's `MISSING_SCOPE` rejection.

The runtime's result names `setupGuideUrl`, the published setup guide that the connector definition names, or `null` when the connector has none. The URL never comes from agent input. A result whose request is `pending` adds `next`:

| Request state | `next.command`                            | `next.guidance`                                                                                                                                                                                                            |
| ------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`     | `stendar connections fulfill <requestId>` | A human claims and fulfills it with `stendar connections fulfill <requestId>` and enters the key only at that command's protected prompt, never in chat. The setup guide at `<setupGuideUrl>` shows how to create the key. |

The guidance leaves out the setup guide sentence when `setupGuideUrl` is `null`. An enrollment needs the key in the CLI, so the guidance names no messaging channel. Any other request state has no `next`. A request the runtime refuses with `kind: "rejected"`, such as `connector_unknown`, `rail_not_allowed_in_lineage`, `pending_limit_reached`, or a secret-shaped label, records nothing and returns outcome `refused`. A lost response after the server sent the request returns `response_lost` with a `stendar_query` check that recovers the request by its `idempotencyKey`. The tool description and the check's guidance say that a repeat under a new `idempotencyKey` starts a new call, which can record a second request. The tool never calls a claim, fulfill, or decline operation, and the agent never receives the key. The agent reads and lists its own requests through `stendar_query` with `connections.enrollment-request.read` and `connections.enrollment-request.list`. Another principal's request reads as `unknown`.

### Cancellation and emergency stops

The `stendar_action_cancel` input schema is the `action.cancel` contract input from `@stendar/control/actions/operations`, and the `stendar_emergency_stop` input schema is the `authority.emergency.stop` contract input from `@stendar/control/authority/financial-operations`. Both omit `callerRequestId`. The server fills it and the envelope `requestId` with one fresh request ID per call and copies the agent's `idempotencyKey` into the envelope, as it does for a proposal.

A cancellation result has no `next`. The agent follows the action with `stendar_query`. An action that waits for approval reads `cancelled` at once. Cancellation kinds `stopped`, `requested`, and `already_open` are recorded and successful. Kinds `terminal`, `unknown`, and `rejected` record nothing and return outcome `refused`. A `terminal` result still carries the action, which may have finished before the request.

The agent builds its self scope, `{ "kind": "self", "principalKind": "agent", "principalId": <principalId> }`, from the principal that `stendar_capabilities` reports. The runtime decides which scopes the agent may stop. For any other scope it returns `unknown` to an agent and `forbidden` only to a human. Neither answer records a stop, and the tool returns outcome `refused`. An `idempotencyKey` reused for another scope also returns outcome `refused`, with kind `rejected`, even after a human lifted a stop at either scope. So does a repeat of a recorded stop at the same scope while no stop is in force there, with kind `needs_new_stop`. A stop that local-runtime could not record returns outcome `refused` with kind `nothing_recorded`: that call stopped nothing. A recorded stop adds `next` from its `scopeKey`:

| Stop result | `next.commands`                                                                                                          | `next.guidance`                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stopped`   | `stendar emergency authority --capability resume --scope <scopeKey>`, then `stendar emergency resume --scope <scopeKey>` | A human obtains resume authority with `stendar emergency authority --capability resume --scope <scopeKey>` if needed, then runs `stendar emergency resume --scope <scopeKey>`. |

`next.kind` is `human-steps`, and the human runs the commands in order. The server always names both, because it cannot see whether the human already holds resume authority. A refused stop has no `next`, except for `nothing_recorded`. An earlier call with the same `idempotencyKey` can have recorded a stop, so its `next` has kind `check` and names `authority.emergency.list`. Only a human lifts a stop. The server has no resume tool and no withdraw tool, and neither tool calls a resume or decision operation. A lost response after the server sent either call returns `response_lost` with a `stendar_query` check. The cancellation recovers by its `idempotencyKey`, and the stop reads `authority.emergency.list`, because local-runtime cannot look a stop up by key. The stop's lost guidance says that Stendar does not know whether it recorded the stop, so it may be in force. A repeat of the cancellation with the same arguments and the same `idempotencyKey` returns the first cancellation. A repeat of the stop with the same arguments and the same `idempotencyKey` changes nothing once that stop is recorded, and returns the stop in force at the scope now, which can be a newer one. When a human lifted the stop and no newer one is in force there, the repeat returns `needs_new_stop`, and only a new key stops the scope again. The stop's description and lost guidance name that exception in place of the sentence that a repeat makes no second change. They also say that a repeat under a new `idempotencyKey` starts a new call, which can record a second stop. The cancellation's description and lost guidance say only that such a repeat starts a new call.

### Queries and waits

The server keeps no list of kinds. It describes each kind once per `catalogRevision` and sends the exact contract version and digest. After a `refresh-contract` rejection, it describes the kind again on the next call. A kind the runtime does not describe to the agent, such as a human-only operation, returns `OPERATION_UNKNOWN` with a field issue at `kind`. A `recover` of a kind whose described contract has no `idempotency-binding` recovery, such as a read or `authority.emergency.stop`, returns `INPUT_INVALID` with a field issue at `recover`, and the server sends no recovery. For the stop, the field issue names `authority.emergency.list` as the check. A runtime field issue at `queryKind` is renamed to `kind`. `arguments` defaults to `{}`, and the runtime bounds its size.

An optional `wait` names `recordType`, `recordId`, `lastObservedVersion`, and a `durationMs` of at least 1. The server waits for the smaller of `durationMs` and the runtime's `maximumWaitMs`, then runs the query. The wait and the query share one request ID per tool call. A rejected wait returns its rejection and runs no query. The result adds:

- `wait`: `record-changed` or `record-unchanged`, with the record type, ID, and version.
- `continuation`: `notBefore`, `suggestedWaitMs`, `maximumWaitMs`, and `wait`, the next `wait` input from the returned version.

The text of a query result keeps the scalar fields at the top level of the result and one level down. It keeps every field named `code` or `reason` whole, at any depth. After `record-unchanged`, the text holds only the wait outcome and the continuation. `structuredContent` always holds the full result.

## Adapter blockers

When local-runtime never received the call, or a read changed nothing and lost its connection, the result has `isError: true`, `retryable: false`, and one next step.

| Code                        | Cause                                                                                                                              | Next step                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `credential_not_configured` | No `--credential`, or a name that breaks the naming rule                                                                           | `stendar mcp setup <client>` |
| `credential_file_invalid`   | The file or directory is `missing`, is `not_owner_only`, or is `malformed`                                                         | `stendar mcp setup <client>` |
| `runtime_unreachable`       | The connection fails before a request was written, breaks after a read was written, or no trust record was ever published          | Depends on the run state     |
| `runtime_trust_invalid`     | The trust record is malformed, unreadable, or pins another identity, the TLS handshake fails, or a layout override is not absolute | `stendar doctor`             |

When the connection fails, `runtime_unreachable` adds `runState`, the daemon's run state. The server reads it with the strict, size-bounded run record reader of `@stendar/client-protocol/installation`, from the state directory of the same installation layout whose socket and trust record it uses. The next step follows the run state:

| `runState`                                                                      | Next step                                                                                                                                |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `never_started`                                                                 | `human-steps` naming `stendar setup` and `stendar daemon start`, with the guidance that setup comes before enrollment and start after it |
| `not_started_since_restart`, `stopped`                                          | `stendar daemon start`                                                                                                                   |
| `locked`                                                                        | `stendar daemon unlock`                                                                                                                  |
| `exited_unexpectedly`, `failed_to_start`, `not_responding`, `record_unreadable` | `stendar doctor`                                                                                                                         |

Under WSL, the next step is always `stendar doctor`, so that the human also sees the WSL keep-alive check. When no trust record was ever published, `runtime_unreachable` has no `runState` and the next step is `stendar doctor`. `runtime_trust_invalid` never has a `runState`. The blocker never carries the reason a start failed.

The steps `stendar daemon start`, `stendar setup`, and `stendar doctor` take a secret, so each of these next steps adds `secretGuidance`, the fixed text from `@stendar/control/doctor`: "Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent."

A call that local-runtime rejects returns `isError: true` with its stable code, whether a retry helps, its field issues, and at most one next step. A call that the runtime answers without recording anything returns `isError: true` with outcome `refused`, as the sections above describe. An expired or revoked credential returns `AUTHENTICATION_REJECTED` with `stendar mcp setup <client>` as its next step.

## Environment variables

The binary does not read a `.env` file. It reads `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` and `STENDAR_LOCAL_RUNTIME_STATE_DIR` from its own environment through the installation layout and no other Stendar value.

## Safety

stdout carries only MCP protocol traffic. Diagnostics go to stderr through the shared redacting logger. No result or diagnostic contains the credential secret, the file contents, or the credential name. The server registers no prompts, sampling, or Tasks. Its only resource is the approval card app and its only elicitation is the form card above, and no other MCP input counts as approval.

The daemon records a valid card answer as the assigned human's decision. App-only visibility controls how the host exposes the tool. The daemon cannot verify who pressed a button in the client. Give `actions:approve-on-card` only to credentials for clients whose card answers you trust. [What an approval card trusts](https://docs.stendar.com/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains the boundary.

## Public boundary

The release includes the `stendar-mcp-stdio` executable. The npm package is private.

## Documentation

- [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) owns the threat model and accepted risks.
