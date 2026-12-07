# Coinbase exchange lifecycle

An agent asks for a Coinbase connection on the `verification_fixture` rail, and the human connects it with a key the verifier generates at run time. The connection's capability controls start closed, so the first plan is blocked. A plan that asks for `live_rail` on the fixture binding is refused. The human widens the controls once at a terminal with `stendar capability-controls enable-live`, narrows them to market orders, and restores limit orders through a control-change request that it accepts at a terminal.

An agent's limit buy on `BTC-USD` for a USDC-settlement account then carries the parity warning. After approval, six of ten fill with USDC fees and the agent cancels the rest. A lost create response is reconciled once. A second lost create response is reconciled once across a daemon restart. A lost create request is never resubmitted. A paper plan is unavailable and reaches no host. With parity turned off, a USDC-fee plan has no valuation.

This is release QA end state 5 in its amended form, and a required end state of the beta gate on the workspace and installed builds.

## Sub-features

- Default-closed capability controls on a new Coinbase connection
- The requested execution posture bound to the binding's posture
- Live execution widened in one session after the disclosures and a typed `enable` at a terminal
- Narrowing that denies the next proposal, and restoring an order type through a control-change request
- The stablecoin parity warning on a USDC-settlement plan
- A partial fill with USDC fees, an agent cancellation, books, and usage against a rolling budget
- Reconciliation of a lost create response through the client order ID search
- Reconciliation across a daemon restart
- A lost create request that is never resubmitted
- `stendar valuation parity off` and the resulting `VALUATION_UNAVAILABLE`
- A paper plan that returns `PAPER_UNAVAILABLE` without a simulation or a fixture request
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll, and issue an agent credential with the financial and connection scopes:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier Coinbase agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --scope connections:request --scope connections:read --expires-in 90d --output-fd 3
```

The agent drives `connections.enrollment-request.create`, `lifecycle.status`, `exchange.plan`, `action.propose`, `action.read`, and `action.cancel` through `stendar describe` and `stendar invoke`. The human uses:

```bash
stendar connections fulfill <request-id> --key-name <key-name> --key-fd 3
stendar connections show <connection-id>
stendar policy request --file <policy.json>
stendar capability-controls enable-live <connection-id> --order-types limit,market --instruments BTC-USD --per-order 5000 --rolling-notional 100000/1d --rolling-orders 20/1d --accept-weak-recovery
stendar capability-controls show <connection-id>
stendar capability-controls narrow <connection-id> --document <market-only.json>
stendar capability-controls request <connection-id> --document <limit-and-market.json>
stendar requests decide <request-id> --accept
stendar proposals decide <action-id> --approve
stendar books orders
stendar books fills
stendar books fees
stendar books acquisitions
stendar valuation parity off
stendar audit verify
```

The human approves at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: `, presses Enter at each `Press Enter to see more of the proposal, or type no to stop: ` page, and types `yes` at `Approve this proposal? Type yes to continue: `.

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue and a Coinbase fixture configuration. The runner writes that configuration to `coinbase.json` in the scenario scratch directory and names it in `STENDAR_VERIFICATION_COINBASE_CONFIG`. The scenario sets no exchange gate variable, because the exchange path no longer has one.

The fixture serves portfolio `9b2e4c71-3a5d-4f08-8c6e-1d7a0b5f2e94` of type `DEFAULT` with view and trade permissions and no transfer permission. It holds 10000 USDC and no BTC, so the account settles in USDC. `BTC-USD` has base increment and minimum 0.00000001, quote and price increments 0.01, a 59990 bid and a 60010 ask. The taker fee rate is 0.006.

Created orders take their outcomes in order:

1. The first order fills 0.004 at 59990 with commission 1.43976 and 0.002 at 59980 with commission 0.71976, then rests open.
2. The second and third orders each fill 0.01 at 59995 with commission 3.5997.

The fixture drops the response to the second and third create requests, hides the third order from one search, and drops the fourth create request before it creates anything.

The verifier generates one P-256 key when it loads the scenario, puts only the public key in the configuration, and registers the private key, the key name, and the key fingerprint as run secrets.

The helper enrolls, verifies the audit chain, issues the agent credential, and connects the fixture portfolio as `connection-enrollment-observation` does. It waits for trusted time before fulfillment. The human requests a policy with a `coinbase-budget` rolling budget that denies on exceed. Its maximum is the parity-valued cost of the partial fill plus the worst case of a 0.05 limit buy at 60000, 3380.07952.

The steps run in this order:

1. The agent plans a 0.01 limit buy at 60000 on `verification_fixture`, then a 0.01 market buy with a worst price of 60000 on `live_rail`, because live limit orders are paused.
2. The human runs `enable-live` at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: ` and `enable` at `Type enable to continue: `. The human then reads the controls.
3. The human narrows the controls to market orders. The agent plans and proposes the limit buy, and reads the denied action.
4. The human requests the limit and market document and accepts that request at a pseudo-terminal the same way, because accepting a capability controls change also shows the disclosures and asks for `enable`. The agent plans the limit buy again.
5. The agent proposes that plan and the human approves it. The helper waits until the action is `executing` with 0.006 filled, and the agent cancels it. The helper waits for `partially_succeeded`, reads the four books, and has the agent plan buys of 0.05 and 0.05000001.
6. The agent proposes the second order and the human approves it. The helper waits until the action has succeeded.
7. The agent proposes the third order and the human approves it. The helper waits until the action has left `executing` and the fixture has recorded a search for it. Then it restarts the daemon, waits for trusted time, and waits for `succeeded`.
8. The agent plans the limit buy on `paper_mode`. The helper counts the fixture's requests before and after.
9. The agent proposes the fourth order and the human approves it. The helper waits for `reconciliation_required` and for two more fixture searches.
10. The human turns parity off, and the agent plans the limit buy again.

The helper verifies the audit chain at the end.

Coinbase recovery searches by client order ID at most once every 30 seconds, so steps 6, 7, and 9 take most of the run.

The feature passes when:

- `coinbase-controls-default-blocked`: the first plan is blocked with `WEAK_RECOVERY_NOT_ACCEPTED`, and its readiness fails `liveExecutionEnabled`.
- `coinbase-requested-posture-bound`: the `live_rail` market plan is blocked with `PLAN_INPUT_INVALID` naming the `requested_execution_posture` control.
- `coinbase-controls-widened-in-one-session`: `enable-live` shows the live execution and weak recovery disclosures and its confirmation prompt, and exits 0 with `capability-controls-changed`. The controls then read live execution on, `limit` and `market`, and weak recovery `accepted`.
- `coinbase-narrowing-denies`: the narrow returns `narrowed`, and the next limit proposal is `denied` with `CAPABILITY_CONTROL_DENIED` naming `liveOrderTypes`. The restoring request is `decided`, and the next limit plan is `planned` with `liveOrderTypes` passing.
- `coinbase-parity-warned`: that plan carries exactly one warning, `stablecoin_parity_assumed` with `stendar valuation parity off`, and its fee asset is USDC.
- `coinbase-partial-fill-books`: the checks below all hold.
  - The human decision is `approved_once`, and the cancellation is `requested`.
  - The action ends `partially_succeeded` with 0.006 filled.
  - The books hold one order and the fills 0.004 at 59990 and 0.002 at 59980.
  - The books hold the fees 1.43976 and 0.71976 in USDC, and one acquisition of 0.006, all with posture `verification_fixture`.
  - The 0.05 plan expects `approval_required`, and the 0.05000001 plan expects `deny` naming `coinbase-budget`. Together these prove that usage equals the parity-valued cost of the partial fill, 362.07952.
- `coinbase-lost-response-reconciled-once`: the fixture dropped the second action's create response, and the action then succeeded after a client order ID search. The fixture holds one new order from one create request, and the books gain one order and one fill.
- `coinbase-restart-reconciled-once`: the third action required reconciliation after one missed search before the restart. After the restart it succeeded through a client order ID search made after the restart. The fixture holds one new order from one create request, and the books gain one order and one fill.
- `coinbase-lost-request-not-resubmitted`: the fourth action still requires reconciliation after at least two searches. The fixture holds no new order and recorded one create request.
- `coinbase-parity-off-unavailable`: `stendar valuation parity off` exits 0 with `disabled`, and the next plan is blocked with `VALUATION_UNAVAILABLE`.
- `paper-unavailable-not-substituted`: the paper plan is blocked with `PAPER_UNAVAILABLE` naming `sandbox_static_responses`, no output mentions a simulation, and the fixture records no request during it.
- `coinbase-audit-intact`: the audit chain verifies at the start and at the end.

Evidence:

- `coinbase-01-enrollment.json`
- `coinbase-02-audit-initial.json`
- `coinbase-03-credential-issue.json`
- `coinbase-04-fulfillment.json`
- `coinbase-05-policy-request.json`
- `coinbase-06-before-widening.json`
- `coinbase-07-enable-live.json`
- `coinbase-08-controls.json`
- `coinbase-09-narrow.json`
- `coinbase-10-denied.json`
- `coinbase-11-restore.json`
- `coinbase-12-restored-plan.json`
- `coinbase-13-partial-decide.json`
- `coinbase-14-cancel.json`
- `coinbase-15-partial-final.json`
- `coinbase-16-books.json`
- `coinbase-17-budget-probe.json`
- `coinbase-18-lost-response.json`
- `coinbase-19-restart-precondition.json`
- `coinbase-20-after-restart.json`
- `coinbase-21-paper.json`
- `coinbase-22-lost-request.json`
- `coinbase-23-parity-off.json`
- `coinbase-24-audit-final.json`

The evidence records command output and fixture counts, never the key, the key name, or a JWT. The `enable-live` and restoring acceptance evidence records the exit status and stdout, not the terminal transcript.

## Gotchas

The Coinbase fixture answers in the formats Coinbase publishes. It proves Stendar's handling of those formats, not Coinbase's live matching, fees, or rate limits.

`enable-live`, `requests decide --accept` on a capability controls change, and `proposals decide --approve` confirm only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The scenario applies to any build. On an installed build, the runner starts the verification entry beside the release, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon and declares no prerequisites.

Without a Coinbase fixture configuration on its daemon, the scenario fails every invariant with a message that names the missing fixture.

The exchange path takes no human-supplied order ID, so the scenario has no human-reference step.
