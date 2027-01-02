# MCP stdio slice

An agent client starts the built `stendar-mcp-stdio` with `--credential <name>`. The server reads the agent credential from its owner-only file on every call and reaches the daemon through the installation connector. It lists its tools on MCP revisions 2026-07-28 and 2025-06-18 and answers `stendar_capabilities` with the agent's principal, its tool entries, and the capability family statuses. `stendar_query` reads any kind the agent can see, waits on a record that the agent created through the CLI, and refuses a human-only kind. The agent plans with `stendar_exchange_plan` and proposes above the default policy with `stendar_plan_propose`. The result names the exact `stendar proposals decide` command, the human runs it at a pseudo-terminal to approve, and `stendar_query` follows the action out of `awaiting_approval` to one venue submission. The agent then requests a standing authorization with `stendar_control_request_create`. The result names the exact `stendar requests decide` command, and the human runs it to accept at a pseudo-terminal. `stendar_query` shows the authorization, a proposal inside its limits executes with coverage `standing_authorization`, and a proposal above them waits for approval. The agent cancels that waiting proposal with `stendar_action_cancel`, and `stendar_query` reads it `cancelled`. With one proposal still waiting for approval, the agent stops its self scope with `stendar_emergency_stop`. The stop cancels that proposal, and the next proposal is denied with `EMERGENCY_STOP`. The stop result names the `stendar emergency authority` and `stendar emergency resume` commands, the human runs them, and a new proposal routes to the human again. Finally the agent asks for a Coinbase connection with `stendar_connection_request_create`. Without `connections:request` it is rejected with `MISSING_SCOPE`. A second agent with that scope creates a pending request on the `verification_fixture` rail. The result names the exact `stendar connections fulfill` command and the published Coinbase setup guide, and `stendar_query` reads and lists the request. A request that a third agent created reads `unknown`. Every tool whose `tools/list` input schema takes an `idempotencyKey` is called twice with the same arguments and key, and the repeat returns the record of the first call. No result and no stderr line carries the credential secret.

## Sub-features

- `tools/list` on 2026-07-28 with a private one-hour cache hint
- `tools/list` on 2025-06-18
- `stendar_capabilities` with the protocol facts, the agent principal, and the family statuses
- Measured size of the `stendar_capabilities` text result
- `stendar_query` reads of `identity.self.read` and `action.list`
- `stendar_query` of `action.read` with a wait above the runtime maximum on an action created through the CLI
- `stendar_query` of the human-only `identity.credentials.list`
- `stendar_exchange_plan` of a 4 BTC limit buy at 1 USD
- `stendar_plan_propose` of that plan, awaiting approval, with the decide command and the messaging channel sentence in `next`
- A repeated `stendar_plan_propose` with the same `idempotencyKey`
- The human approval through the command that `next` names
- `stendar_query` of `action.read` with a wait that follows the action out of `awaiting_approval`
- One venue submission for the proposed action
- `stendar_control_request_create` of a standing authorization, pending, with the requests decide command and no messaging channel in `next`
- A repeated `stendar_control_request_create` with the same `idempotencyKey`, then `stendar_query` of `authority.control-change.list`
- The human acceptance through the command that `next` names
- `stendar_query` of `authority.standing-authorization.list` showing the accepted authorization
- `stendar_plan_propose` inside the authorization's limits, executing with coverage `standing_authorization`
- `stendar_plan_propose` above the authorization's limits, awaiting approval
- `stendar_action_cancel` of that waiting proposal, read back `cancelled` through `stendar_query`
- A repeated `stendar_action_cancel` with the same `idempotencyKey`
- `stendar_emergency_stop` of the agent's self scope, with the resume authority and resume commands in `next`
- A repeated `stendar_emergency_stop` with the same `idempotencyKey`, before the human resume
- The stop cancelling the one proposal still waiting for approval
- `stendar_plan_propose` after the stop, denied with `EMERGENCY_STOP`
- The human resume through the commands that `next` names
- `stendar_plan_propose` after the resume, awaiting approval with the decide command in `next`
- The stop repeated with the same `idempotencyKey` after the resume, refused with `needs_new_stop`
- `stendar_connection_request_create` without `connections:request`, rejected with `MISSING_SCOPE`
- `stendar_connection_request_create` of a Coinbase `new_connection` on the `verification_fixture` rail, pending, with the fulfill command and the setup guide in `next` and no messaging channel
- A repeated `stendar_connection_request_create` with the same `idempotencyKey`
- The human `stendar connections requests` list showing the pending request
- `stendar_query` of `connections.enrollment-request.read` and `connections.enrollment-request.list` for the agent's own request
- `stendar_query` of `connections.enrollment-request.read` for another agent's request, read `unknown`
- No credential secret in any result or stderr line
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier MCP agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --expires-in 90d --output-fd 3
```

Write the secret to `<config directory>/agent-credentials/verifier-mcp.credential` with mode 0600, inside a directory with mode 0700. Then configure the client to start:

```bash
node ai/mcp/dist/bin/stdio.js --credential verifier-mcp
```

The client sets no Stendar environment value besides the config and state directories.

To let the agent ask for a connection, issue its credential with `--scope connections:request` as well.

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. The helper enrolls, verifies the audit chain, issues the agent credential, writes it to the owner-only credential file, and reads the agent's principal ID through `stendar invoke identity.self.read`. The agent then plans and proposes a 4 BTC buy at 1 USD through `stendar invoke`, and the proposal waits for approval. The helper drives the built server over stdio with the MCP SDK client, once pinned to 2026-07-28 and once on 2025-06-18. Each session lists the tools and calls `stendar_capabilities`. It then calls `stendar_query` four times: `identity.self.read`, `action.list`, `action.read` of the proposed action with a 5,000 ms wait from its proposed version, and `identity.credentials.list`. The helper then drives three more 2026-07-28 sessions for the exchange end state:

1. `stendar_exchange_plan` plans a 4 BTC buy at 1 USD on binding `verification-venue`.
2. `stendar_plan_propose` proposes that plan with idempotency key `mcp-propose-01`, then repeats the same call.
3. The helper takes `next.command` from the first proposal, drops the leading `stendar`, appends `--approve`, and runs it as the human at a pseudo-terminal. The human types the login passphrase, presses Enter at each `Press Enter to see more of the proposal, or type no to stop: ` page, and types `yes` at `Approve this proposal? Type yes to continue: `.
4. `stendar_query` reads the action with a 5,000 ms wait from its proposed version.

The helper waits through `stendar invoke action.read` until the action succeeds, then reads the venue record. It then drives three more 2026-07-28 sessions for the standing authorization end state:

1. `stendar_control_request_create` requests a `create_standing_authorization` with idempotency key `mcp-control-01`, then repeats the same call, and `stendar_query` lists the agent's control-change requests with `authority.control-change.list`. The document is the live smoke grant for the agent: BTC-USD buys on `acct-1` through `verification-venue`, 5 per action, 10 and two actions per day, expiring in one hour.
2. The helper takes `next.command` from the first request, drops the leading `stendar`, and appends `--accept`. It runs that as the human at a pseudo-terminal. The human types the login passphrase, then `yes` at `Accept this standing authorization? Type yes to continue: `.
3. One session calls `stendar_query` of `authority.standing-authorization.list`, then plans a 4 BTC buy at 1 USD inside the limits and a 6 BTC buy at 1 USD above them.
4. One session proposes both plans with the idempotency keys `mcp-standing-inside-01` and `mcp-standing-above-01`.

The helper waits through `stendar invoke action.read` until the action inside the limits succeeds. It then drives the cancel and stop end state:

1. One 2026-07-28 session calls `stendar_action_cancel` on the proposal above the limits with idempotency key `mcp-cancel-01`, then repeats the same call, and `stendar_query` reads that action. It then calls `stendar_emergency_stop` with idempotency key `mcp-stop-01` on the self scope `{ kind: 'self', principalKind: 'agent', principalId }`, built from the principal that the 2026-07-28 `stendar_capabilities` call reported, then repeats the same call. `stendar_query` reads the action proposed through the CLI at the start, which is the agent's one proposal still waiting for approval, and the session plans a 6 BTC buy at 1 USD.
2. One session proposes that plan.
3. The helper takes `next.commands` from the stop, drops the leading `stendar` from each, and runs them in order as the human through the CLI.
4. One session plans a 6 BTC buy at 1 USD. One more session proposes it, repeats the stop with idempotency key `mcp-stop-01`, and lists the agent's actions.

It then drives the connection request end state:

1. One 2026-07-28 session with the first agent's credential calls `stendar_connection_request_create` for a `new_connection` on connector `coinbase-advanced-trade` and rail `verification_fixture`. That agent holds no `connections:request`.
2. The helper issues two more agent credentials with only `connections:request`. It writes the first to `<config directory>/agent-credentials/verifier-mcp-connections.credential`. The other agent creates its own pending request through `stendar invoke connections.enrollment-request.create`.
3. One 2026-07-28 session with `verifier-mcp-connections` calls `stendar_connection_request_create` with idempotency key `mcp-connection-01` and label `MCP verifier account`, then repeats the same call.
4. The human runs `stendar connections requests`.
5. One 2026-07-28 session calls `stendar_query` of `connections.enrollment-request.read` for its request, `connections.enrollment-request.list`, and `connections.enrollment-request.read` for the other agent's request.

Finally the helper scans every session file and stderr file for the secret and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- Each session negotiates its revision and lists exactly `stendar_capabilities`, `stendar_query`, `stendar_exchange_plan`, `stendar_plan_propose`, `stendar_control_request_create`, `stendar_connection_request_create`, `stendar_action_cancel`, `stendar_emergency_stop`, `stendar_owner_association_accept`, and the app-only `stendar_approval_card_answer`, with no resume or withdraw tool. The two read tools have `readOnlyHint` true, `destructiveHint` false, `idempotentHint` true, and `openWorldHint` false. `stendar_exchange_plan` has `readOnlyHint` false, `destructiveHint` false, `idempotentHint` false, and `openWorldHint` true. `stendar_plan_propose` has `readOnlyHint` false, `destructiveHint` true, `idempotentHint` true, and `openWorldHint` true. `stendar_control_request_create` and `stendar_connection_request_create` have `readOnlyHint` false, `destructiveHint` false, `idempotentHint` true, and `openWorldHint` false. `stendar_action_cancel` and `stendar_emergency_stop` have `readOnlyHint` false, `destructiveHint` true, `idempotentHint` true, and `openWorldHint` false. `stendar_owner_association_accept` has `readOnlyHint` false, `destructiveHint` false, `idempotentHint` true, and `openWorldHint` false. `stendar_approval_card_answer` has `readOnlyHint` false, `destructiveHint` true, `idempotentHint` true, and `openWorldHint` true.
- The 2026-07-28 `tools/list` carries `ttlMs` 3,600,000 and `cacheScope` `private`.
- Each `stendar_capabilities` call succeeds with protocol major 1, the agent's principal ID and kind `agent`, available entries for every tool that maps to an operation except `stendar_connection_request_create`, a `limited` entry for that tool because the agent lacks `connections:request`, and at least one family status.
- Each `stendar_capabilities` call returns text content, and `mcp-07-response-size.json` records its size in bytes.
- `identity.self.read` returns the agent's principal ID, and `action.list` lists the proposed action.
- `action.read` with the wait succeeds on the proposed action at its proposed version or later. The wait outcome names the action. The continuation's `maximumWaitMs` and `suggestedWaitMs` equal the runtime `maximumWaitMs`, which is below the 5,000 ms requested. Its `wait` resumes from the returned version for that maximum.
- `identity.credentials.list` returns `isError` with `OPERATION_UNKNOWN` and a field issue at `kind`.
- `stendar_exchange_plan` succeeds with a planned result. The first proposal succeeds with an accepted action in `awaiting_approval`. Its `next` is a `human-step` whose `command` is `stendar proposals decide <actionId>` and whose `guidance` is "A human decides with `stendar proposals decide <actionId>`, or in a messaging channel if one offers this decision.", with the real action ID.
- The command run is exactly the named command plus `--approve`, and the CLI prints `decided`.
- The follow-up `stendar_query` waits `record-changed` at a version after the proposed version and reads the proposed action out of `awaiting_approval`.
- The venue records exactly one submission, correlated to the proposed action.
- The first control request succeeds with an accepted request in `pending`. Its `next` is a `human-step` whose `command` is `stendar requests decide <requestId>` and whose `guidance` is "A human decides with `stendar requests decide <requestId>`.", with the real request ID.
- The command run is exactly the named command plus `--accept`, and the CLI prints `decided` with outcome `accepted` for the requested request. Before the accept prompt, the transcript shows the `Standing authorization` header and its last line, `Any agent with a shell on this OS account can use this standing authorization.`
- `authority.standing-authorization.list` lists exactly one active standing authorization.
- The proposal inside the limits succeeds with coverage `standing_authorization` naming that authorization and no `next`, and its action ends `succeeded`.
- The proposal above the limits succeeds with an action in `awaiting_approval` under `human_approval`, and its `next` names `stendar proposals decide <actionId>` with the messaging channel sentence.
- The cancellation succeeds for the proposal above the limits, and `stendar_query` reads that action `cancelled`.
- The stop succeeds with kind `stopped` at scope key `self:agent:<principalId>`. Its `next` is a `human-steps` whose `commands` are `stendar emergency authority --capability resume --scope <scopeKey>` and `stendar emergency resume --scope <scopeKey>`, in that order, and whose `guidance` is "A human obtains resume authority with `stendar emergency authority --capability resume --scope <scopeKey>` if needed, then runs `stendar emergency resume --scope <scopeKey>`.", with the real scope key.
- The first stop returns `cancelledActionIds` with exactly the action proposed through the CLI, `coversUnlistedActions` false and `replayed` false. The repeat before the resume returns `replayed` true, and its `cancelledActionIds` and `coversUnlistedActions` are `null`. After both, `stendar_query` reads the action `cancelled` with cause `emergency_stop`.
- The proposal after the stop succeeds with an action `denied` under blocker `EMERGENCY_STOP` and no `next`.
- The human commands print `emergency-authority-granted` and then `resumed`.
- The proposal after the resume succeeds with an action in `awaiting_approval` under `human_approval`, and its `next` names `stendar proposals decide <actionId>` with the messaging channel sentence.
- The stop repeated after the resume returns `isError` with outcome `refused`, kind `needs_new_stop` at the same scope key and no `next`. `action.list` still shows the proposal after the resume in `awaiting_approval`.
- The connection request without `connections:request` returns `isError` with outcome `rejected` and code `MISSING_SCOPE`.
- The first connection request succeeds with an accepted request in `pending` for `coinbase-advanced-trade` on `verification_fixture`, and `setupGuideUrl` is `https://docs.stendar.com/guides/coinbase/`.
- Its `next` is a `human-step` whose `command` is `stendar connections fulfill <requestId>`, with the real request ID, and whose `guidance` names the setup guide URL. No part of the result mentions a messaging channel. `stendar connections requests` lists that request.
- `connections.enrollment-request.read` returns the request `visible` and `pending`, and `connections.enrollment-request.list` lists exactly that request.
- `connections.enrollment-request.read` of the other agent's request returns `unknown`.
- `tools/list` names at least one tool whose input schema takes an `idempotencyKey`. Each such tool was called twice with the same arguments and the same key, both calls succeeded, and the repeat returned the record of the first call with the same ID. Where the result reports `replayed`, the first call has `replayed` false and the repeat has `replayed` true. `stendar_control_request_create` reports no `replayed`, so `authority.control-change.list` after its repeat lists exactly one request, the one the first call returned.
- No session evidence file and no stderr file contains the secret or any credential secret.

Evidence:

- `mcp-01-enrollment.json`
- `mcp-02-audit-initial.json`
- `mcp-03-credential-issue.json`
- `mcp-04-action-propose.json`
- `mcp-05-session-2026-07-28.json`
- `mcp-06-stderr-2026-07-28.log`
- `mcp-05-session-2025-06-18.json`
- `mcp-06-stderr-2025-06-18.log`
- `mcp-07-response-size.json`
- `mcp-08-exchange-plan-session.json`
- `mcp-09-exchange-plan-stderr.log`
- `mcp-10-exchange-propose-session.json`
- `mcp-11-exchange-propose-stderr.log`
- `mcp-12-human-decide.json`
- `mcp-13-exchange-follow-session.json`
- `mcp-14-exchange-follow-stderr.log`
- `mcp-15-venue-record.json`
- `mcp-16-standing-request-session.json`
- `mcp-17-standing-request-stderr.log`
- `mcp-18-human-accept.json`
- `mcp-19-standing-plan-session.json`
- `mcp-20-standing-plan-stderr.log`
- `mcp-21-standing-propose-session.json`
- `mcp-22-standing-propose-stderr.log`
- `mcp-23-standing-inside-final.json`
- `mcp-24-emergency-stop-session.json`
- `mcp-25-emergency-stop-stderr.log`
- `mcp-26-emergency-denied-session.json`
- `mcp-27-emergency-denied-stderr.log`
- `mcp-28-human-resume.json`
- `mcp-29-emergency-resumed-plan-session.json`
- `mcp-30-emergency-resumed-plan-stderr.log`
- `mcp-31-emergency-resumed-propose-session.json`
- `mcp-32-emergency-resumed-propose-stderr.log`
- `mcp-33-audit-final.json`
- `mcp-34-connection-unscoped-session.json`
- `mcp-35-connection-unscoped-stderr.log`
- `mcp-36-connection-other-request.json`
- `mcp-37-connection-request-session.json`
- `mcp-38-connection-request-stderr.log`
- `mcp-39-human-connection-requests.json`
- `mcp-40-connection-follow-session.json`
- `mcp-41-connection-follow-stderr.log`

## Gotchas

`proposals decide --approve` and `requests decide --accept` of a standing authorization confirm only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The server reads the credential file on every call, so the scenario writes the file before the first session. A missing or loose file is a `credential_file_invalid` blocker, not a crash.

No human decides the CLI-created action, so its wait normally ends `record-unchanged` after the runtime maximum. The invariant also accepts `record-changed` at a later version, because the runtime may still move the action on its own.

The standing authorization end state runs after the exchange end state, so the proposal above the default policy there still waits for a human. Neither earlier action counts against the authorization, because a human approved one and the other still waits.

The cancel and stop end state runs after the standing authorization end state. By then the exchange action and the action inside the limits have succeeded, and the agent cancels the proposal above the limits, so the action proposed through the CLI at the start is the only one waiting for approval when the agent stops. The proposals after the stop and after the resume are above the authorization's limits, so the one after the resume waits for a human instead of executing. The stop is repeated before the human resume, which returns the recorded stop, and again after it, when the same `idempotencyKey` returns `needs_new_stop`.

The connection request end state runs after the stop and resume, and it uses separate agents so the first agent keeps its scopes unchanged. The other agent's request goes through `stendar invoke` after the trusted clock is ready, so the first MCP connection request does not meet `clock_uncertain`. The helper does not run `stendar connections fulfill`, because fulfilling needs a Coinbase configuration that `connection-enrollment-observation` already proves. The final audit chain verification runs after this end state, so its evidence file number is lower than the connection files.

The server sees only the config and state directory overrides. The scenario passes no secret through an environment variable, and the server reads none.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `proposal-decision` and declares no prerequisites. `mcp-stdio-child-starts-without-daemon` in `unavailable-capabilities` still proves that the server starts with no daemon.
