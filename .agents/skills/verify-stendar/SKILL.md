---
name: verify-stendar
description: Verify Stendar through its built CLI, MCP stdio, and verification entry against an isolated composed local-runtime, credential and request contracts, proposals and decisions, standing authorizations, emergency stops, unavailable later-unit families, local audit evidence, deterministic-venue financial scenarios, Coinbase fixture connector enrollment and observation publication, and the Coinbase fixture exchange lifecycle. Use after changes to the daemon, CLI, MCP entrypoint, capability availability, the exchange lifecycle, audit evidence, or verification scenarios.
disable-model-invocation: true
---

# Verify Stendar

Read [Tests prove contracts](../../../AGENTS.md#tests-prove-contracts) in root `AGENTS.md` before using this run as change or review evidence. It owns the proof contract. Inspect the required CI invocation before claiming that a feature entry replaces an automated test; a successful local run alone does not establish that eligibility.

Run the real composed local-runtime, curated `stendar` CLI, `stendar-mcp-stdio`, and, on an installed build, `stendar-mcp-http` entrypoints against fresh local state. Scenarios on the deterministic venue run the verification entry, `tooling/verification-venue/dist/entrypoint.js`, on their own scratch state. `connection-enrollment-observation` and `coinbase-market-order` run the daemon the user runs, and reach a fake Coinbase exchange on loopback instead of Coinbase. The verifier never configures a broker, wallet, real provider credential, hosted relay, or real exchange account. `connection-enrollment-observation`, `coinbase-market-order`, and `coinbase-exchange-lifecycle` enroll only a key that the verifier generates at run time.

Stendar has no global paper-mode switch. Scenarios on the production entry, `apps/local-runtime/dist/composition/executable-entry.js`, enroll an isolated installation, prove credential and request contracts, and assert that families later units restore remain unavailable. The financial scenarios drive proposals, decisions, standing authorizations, emergency stops, and cancellation. They place and cancel orders only on the deterministic verification venue or a Coinbase fixture the verifier runs, never on a paper rail or against Coinbase.

## Verify a pinned change

For PR evidence on a PR whose author is a maintainer account, use `pnpm verify:change <base-sha> <head-sha>` from the clean checkout of that head, with the current `origin/main` tip as the base. Never check out or verify an outside PR; [Outside text](../../../AGENTS.md#outside-text) covers it. The [wrapper](../../../scripts/ci/verify-change.ts) owns the conservative documentation-only allowance. It decides that allowance from the PR's own changes, comparing the merge-base to the requested head, including deleted and renamed paths. A documentation-only change still runs `pnpm check:advised-commands`, which checks the `stendar …` commands that product source, the READMEs, `SECURITY.md` and `docs/` tell a person to run against the CLI's own parser. It reads string literals, templates, joined arrays and concatenations in source, and code spans, run cues and fenced shell lines in documents, so a command built any other way is not checked. A mention without a code span or a run cue gets only its flags checked, and a command that names a group or takes a missing argument counts as naming a command. Unknown paths do not skip verification. For covered interface changes, the [feature verification check](../../../scripts/ci/feature-verification.ts) requires changes to a registered scenario’s executable phase and its matching feature map, or a reason in a `Verifier-Exemption: <reason>` commit trailer. For other changes, it verifies the merge of `<base>` and `<head>`. On that merged tree it runs, when the change touches `scripts/`, every test under `scripts/` with the root integration config, then the authored-files check, which also fails a tracked file that no module root in `scripts/ci/modules.json` owns, then the format check, then lint, then a typecheck, then a workspace build and the type-aware lint, then `pnpm check:advised-commands`, then, when the change touches a formal model, its code or a test that replays its cases, those tests, then every check step of the `secret-scan`, `pull-request-static` and `pull-request-model` jobs, read from `.github/workflows/ci.yml` on the merged tree, except the setup, gitleaks and already-run steps that `notChecks` in `scripts/ci/run-static-checks.ts` lists (`node scripts/ci/run-static-checks.ts <base-sha> <head-sha>` repeats them), then the exchange integration files when they apply, then the fix proof when it applies, then the full helper. They apply when a changed path is under a source root of a `moneyPath` or `custody` module in `scripts/ci/modules.json` or under a `harnessRoots` entry in `scripts/ci/integration-selection.json`. The type-aware lint runs after the workspace build because it reports false errors against workspace packages that are not built. Its structured result records the compared commits, the merged commit, and either the skip reason or full-run evidence. Missing prerequisites or a changed checkout cannot produce success.

The fix proof checks that a bug fix's regression test fails without the fix. It applies when a commit in `<base>..<head>` has the Conventional Commit type `fix` and the change touches a JavaScript or TypeScript source file. A file under `.github/` or a `tests/` directory, a `*.config.*` file, and a test file that `testCandidate` in `scripts/security/check-test-discovery.ts` matches do not count as source. Before any install, it fails such a change that adds or edits no test file. Otherwise it runs the test files the change adds or edits with Vitest's JSON reporter, through the `test` script of the package that owns each file, or the root `test:integration` script for a file outside every package. It runs them once on the merged tree, then up to twice on a worktree at `<base>` with the merged tree's copy of every changed test file and every changed file under a `tests/` directory laid over it, after an install and a workspace build that reuses the merged tree's Turbo cache. A base without `tests/isolated-home.ts` stops the step, because its tests could reach the real install. The fix is proven when one changed test passes on the merged tree and fails by an assertion error in both base runs, and no changed test fails on the merged tree. The step refuses a changed test that fails on the merged tree, a test that passes on the base, and a base failure that is only an import, collection, setup, build or other non-assertion error, because a missing symbol proves no behavior. When the bug is a crash, assert it, for example with `expect(() => call()).not.toThrow()`, so that the base fails by assertion. When the fix must change an interface that its test needs, first rewrite the test against the interface the base already has. If that is impossible, or the proof is a script check rather than a Vitest test, a commit states why in a `Fix-Proof-Exemption: <reason>` trailer, and the primary reviewer checks the reason. The structured result's `fixProof` field and `fix-proof-report.json` beside the summary record the base and head commits, the fix commits, any exemption reasons, the verdict, and each changed test's outcome on both sides. A change without a fix commit, or one that touches no such source, reports `not-applicable`.

The full helper below remains the nightly and manual full-run command, independent of PR selection.

## Launch

Run the executable helper from the repository root:

```bash
bash .agents/skills/verify-stendar/helpers/verify-stendar.sh
```

The helper:

1. When `$HOME/.nvm/nvm.sh` exists, tries nvm to put the `.nvmrc` Node version first in `PATH`. Otherwise it uses the first `node` on `PATH`. Either way, it stops before building unless that Node has the major version that `.nvmrc` names. Install the `.nvmrc` version to run the pinned runtime.
2. Builds `local-runtime`, `@stendar/cli`, `@stendar/mcp`, and `@stendar/verification-venue` through Turbo so their workspace dependencies build first. `@stendar/relay`, which `paired-phone` starts, builds as a dependency of `local-runtime`.
3. Creates a private scratch directory and evidence directory.
4. Builds `@stendar/verify-stendar` and runs its scenario runner. On a workspace build, the runner and every Node process it starts run on the [test clock](../../../tests/test-clock.ts), ten years ahead of the real clock, so a fixed date in a scenario fails ten years before its day and evidence times read ten years ahead. An installed build runs on the real clock, because it checks the release as users run it. `--performance` runs on the real clock too, so the processes it measures load no test code. The helper clears `NODE_OPTIONS` before it builds or starts anything, so the Node options of whatever started it, a test clock included, never choose the clock of the run.
5. The runner starts the production entry against isolated state and records that process id and start time.
6. The runner waits for nonce-bound liveness over the installation-authenticated TLS local IPC socket before any scenario mutation on that production entry.
7. Each scenario on the deterministic venue starts the verification entry on its own scratch state. The entry records a verification lineage and loads that scenario's venue configuration.
8. Each scenario on a fake Coinbase exchange starts that exchange, then starts the production daemon in a private mount namespace where the Coinbase hosts resolve to it.

Set `STENDAR_VERIFY_EVIDENCE_DIR` to choose the persistent evidence parent directory. The helper otherwise writes under `${XDG_STATE_HOME:-$HOME/.local/state}/stendar-verifier/`. The destination must support private filesystem permissions, including `chmod 700`. Publish inspected summary and manifest copies to an artifact destination only after the run; do not loosen permissions to run there.

Builds write into this checkout. If a cloud Build or another process starts a development watcher in the primary checkout, create a clean detached worktree or fresh clone at the exact reviewed head. Install with `pnpm install --frozen-lockfile` and run verification there. Do not copy prepared `dist` output into the isolated checkout. A fixture daemon on another port does not isolate build output from an existing watcher. The cloud probe observed a start-script watcher restart during the build, despite no commands being sent to its runtime. Do not stop a process you did not start.

The helper prints `VERIFY_STENDAR_EVIDENCE=<absolute path>` before it exits.

## Doctor

The helper drives the composed doctor and lifecycle commands:

```bash
stendar doctor
stendar status
```

There is still no `stendar local doctor` command. Top-level `stendar doctor` prints the doctor report as one JSON line of parts. The CLI host checks come first, then the human view of `doctor.read`. This verifier drives that command against the isolated composed installation.

Doctor passes when it exits `0` and its report holds the causes `trust_record_valid`, `running`, and `enrolled`. A separate liveness probe through the installation client then proves the captured startup nonce, because the report carries no nonce. While doctor exits `5` with a `login_refused` part, the verifier retries until the scenario's stability deadline, because a login right after a daemon start can meet the clock stability window. Any other exit `5` fails at once.

## Drive

The runner drives the scenario modules registered in `tooling/verify-stendar`. Pass `--scenario <name>` to run one module and the prerequisites it declares. Scenarios on the production entry are `daemon-and-doctor`, `credential-revocation`, `principal-owner-enrollment`, `principal-owner-association`, `principal-owner-unrestricted`, `request-decision`, `unavailable-capabilities`, `paired-phone`, `audit-evidence`, `terminal-rule`, and `support-bundle`, plus `release-install`, `mcp-setup`, `mcp-remote`, and `quick-start` on an installed build. Scenarios on the verification entry are `exchange-lifecycle`, `messaging-decision`, `standing-authorization`, `emergency-stop`, `proposal-decision`, `mcp-stdio-slice`, `coinbase-exchange-lifecycle`, and `approval-card`. Scenarios on the production entry against a fake Coinbase exchange are `connection-enrollment-observation` and `coinbase-market-order`. `principal-owner-upgrade` runs the production entry in an installation of its own. A complete run uses:

- `node interfaces/cli/dist/bin/stendar.js ...` for setup, doctor, lifecycle, capabilities, credentials, requests, retired commands, the support bundle, audit, and offline evidence verification
- the production entry, `apps/local-runtime/dist/composition/executable-entry.js`, for the scenarios above that run on it
- the verification entry, `tooling/verification-venue/dist/entrypoint.js`, for the scenarios above that run on it
- the fake Coinbase exchange, `tooling/verify-stendar/dist/fake-coinbase/front-program.js`, and the namespace launcher, `tooling/verify-stendar/dist/fake-coinbase/namespace-daemon-program.js`, for the two scenarios above that redirect the Coinbase hosts
- `node ai/mcp/dist/bin/stdio.js`

On the production entry, `stendar setup --route global --recovery-codes decline --automation --unlock-secret-fd 3` creates fresh installation state, enrolls through the non-interactive CLI secret channel, and starts the daemon. The runner adopts the daemon that setup's run record names and restarts it through `stendar daemon start --unlock-secret-fd 3 --automation`. The run then issues an audit-read agent credential through a descriptor-only channel, proves scoped reads and revocation, restarts the owned production entry on the same state, proves persistent revocation, lets an agent create a scope-change request that only the human can accept or reject, proves the families later units restore unavailable and that exchange planning without a connection names `stendar connections add coinbase`, starts the real MCP stdio child without a daemon dependency, proves the login passphrase terminal rule through a util-linux `script` pseudo-terminal, writes a support bundle and checks what it holds, verifies the audit chain at the start and end, exports signed audit evidence, and runs the independent offline CLI verifier.

The full local workspace gate runs the shared production daemon first. Its custody checks use a separate installation, and the runner checks that its daemon has exited before it admits other work. Up to four independent verification entries can then run at once, each with its own daemon, scratch directory and CLI compile cache. Production scenarios with a dedicated installation and the two private mount scenarios run one at a time after that batch. Hosted runs, named runs, installed builds and performance measurements stay serial.

The runner records each group's outcome when it finishes and reports scenarios and runtime identities in registry order. Each executed prerequisite keeps its own sanitized result file even when a named run omits it from the summary. A failed run can contain passing results from other scenarios.

If cleanup is uncertain, the runner blocks new installations and lets active peers finish. Check `refusedSignals` and `leftRunning` in the summary for affected process IDs. An `unresolved-launch` means the runner could not account for a launch. Cancellation gives all groups a shared cleanup deadline and reserves the last three seconds of the 20-second termination window for evidence.

Each scenario on the verification entry starts its own daemon and follows its feature file. The runner hands each verification entry an enrollment admission descriptor, and the scenario enrolls through it the way setup does, then writes the enrollment record the CLI reads. Each of these scenarios verifies its audit chain at the start and end. `messaging-decision` composes the Telegram Bot API fixture on its verification entry and passes the bot token on a descriptor. `mcp-stdio-slice` drives the built MCP stdio server with an agent credential file over both MCP protocol eras. `coinbase-exchange-lifecycle` composes the Coinbase protocol fixture on its verification entry with orders and faults, passes the generated private key on a descriptor, and confirms `enable-live` and the acceptance of a capability controls change at a pseudo-terminal through util-linux `script`. It stays on the verification entry because its limit orders are paused on the live rail, so only the fixture rail can place them. `approval-card` drives the built MCP stdio server from a client that declares form elicitation and answers the approval card, and from one that declares MCP Apps and answers the app card.

### Scenarios against a fake Coinbase exchange

`connection-enrollment-observation` and `coinbase-market-order` prove the shipped Coinbase code, so they run the production daemon with no fixture adapter composed into it. The runner starts the Coinbase protocol fixture behind an HTTPS front on port 443 of a loopback address it picks for the run inside `127.0.0.0/8`, with a certificate it mints for `api.coinbase.com` and `api.exchange.coinbase.com`, then starts the daemon inside a private mount namespace where a bind-mounted `/etc/hosts` resolves both hosts to that address, and hands it that run's CA in `NODE_EXTRA_CA_CERTS`. Each run picks that address at random, so two runs on one machine rarely want the same port, and a run whose front cannot bind the port fails naming that. The daemon's own HTTPS transport, its JWT signing, and the live rail carry every request. The connection the scenarios add is on the live rail, so its books accounts read `coinbase:live:<portfolio>`. One extra trust anchor for one test certificate is the only difference from a user's daemon.

The front binds port 443 of that address and then drops to the verifier's own user and group. The namespace per daemon launch needs `unshare` and `mount`, and ending the front needs `kill`. The runner runs them as root when it already is root, and through `sudo -n` otherwise. Either way it starts them through `env -i` with only a fixed system `PATH`, so no variable of the run reaches root. A Node program it starts that way gets the clock of the run as a command-line argument, and nothing else from the run's Node options. It ends the front by the process id the front announces, through the same elevation, so a front that holds port 443 as root never outlives the run.

Outside continuous integration, the runner takes root only when the run sets `STENDAR_VERIFY_ALLOW_SUDO=1`. Without it the two scenarios fail, naming that variable, so a machine with passwordless `sudo` never runs repository code as root because the verifier could. Set it when you want the two scenarios on your own machine:

```bash
STENDAR_VERIFY_ALLOW_SUDO=1 bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --gate
```

When `sudo -n`, `unshare`, `mount` or `openssl` is missing, the two scenarios fail with the missing capability named, and `--gate` fails with them. The runner never skips them for a missing capability. GitHub-hosted runners give the `runner` user passwordless `sudo`, and the runner treats a run with `GITHUB_ACTIONS` set as continuous integration, so both the required workspace verifier job and the installed-release job take root without that variable.

`connection-enrollment-observation` passes the generated private key to `stendar connections fulfill` on a descriptor and reads the published observations. `coinbase-market-order` connects with `stendar connections add coinbase`, has an agent plan and propose a market buy through the built MCP stdio server and the human plan and propose a market sell through `stendar exchange`, and turns live trading off with `stendar capability-controls disable`.

An installed run sets `STENDAR_VERIFY_BUILD=installed` and names the installed release's bin directory in `STENDAR_VERIFY_INSTALLED_BIN`:

```bash
STENDAR_VERIFY_BUILD=installed STENDAR_VERIFY_INSTALLED_BIN="$HOME/.local/bin" \
  bash .agents/skills/verify-stendar/helpers/verify-stendar.sh
```

It runs every scenario that applies to any build through that release's `stendar`, `stendar-mcp-stdio`, and `stendar-mcp-http` launchers, which are one program that carries Node and every shipped module inside it, plus `release-install`, `mcp-setup`, `mcp-remote`, and `quick-start`, which apply only to installed builds. `connection-enrollment-observation` and `coinbase-market-order` run that program as the daemon too, against the fake Coinbase exchange. The release carries no verification entry and no module tree to compose one from, so every verification-entry scenario declares the workspace build and an installed run skips them. That also keeps the installed release job in CI inside its time budget.

Do not substitute internal setters, test-only endpoints, direct SQLite writes, or in-memory MCP transports. Those paths do not prove the user-facing chain. The one exception is the fixture-state hook: a scenario with its own installation can pass `seedState` to `restartDaemon`, which runs while the daemon is stopped and before it starts again. `principal-owner-upgrade` uses it to rebuild state from before the installation owner units. The scenario still proves every result through the CLI.

### Gate mode

Pass `--gate` to check the run against the required end states:

```bash
bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --gate
```

The list lives in `tooling/verify-stendar/src/required-end-states.ts`. Each entry names a scenario and the builds and platforms that require it. The build is the one `STENDAR_VERIFY_BUILD` selects, and the platform is Node's `process.platform`. Gate mode runs the selected scenarios as usual. The run then fails when a listed scenario is not registered, on any build and platform, or when the list requires it for the run's build and platform and the run skips it. A run that passes `--scenario` ignores the list. Only `--gate` starts gate mode. The CI and release workflows and `pnpm verify:change` run the helper with `--gate`.

Pass `--performance`, and no other argument, to measure performance instead of end states:

```bash
bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --performance
```

It runs only the `performance-budgets` module on the verification entry. Through one MCP session the module warms up, proposes buys and reads one action, timing each propose call and each read. It samples the daemon's resident memory before and after the proposals, then restarts the daemon several times and times each launch until the new daemon answers its health check. Calls start a fixed spacing apart so that the daemon's request rate limit refuses none of them. `performanceWorkload` in `tooling/verify-stendar/src/scenarios/performance-budgets.ts` owns the counts and the spacing, and `performanceBudgets` in the same file owns the budgets. The budgets fit GitHub's `ubuntu-latest` runner, so a slower machine can exceed them. The run fails when any call fails or when the median of a measurement exceeds its budget. It writes `performance.json` and the table `performance.md` to the evidence directory. The daily `Performance budgets` workflow in `.github/workflows/performance.yml` runs this mode, prints the table and the recent history in its job summary, and keeps the files it uploads as an artifact. Read the [benchmark-checklist](../benchmark-checklist/SKILL.md) skill before you change the workload or a budget.

## Evidence

The helper keeps JSON responses, daemon logs, MCP child-start evidence, and `manifest.json` in the printed evidence directory. `manifest.json` records the run id, runtime nonce, covered scenarios, invariant results, and final result. Scenario details stay in the scenario evidence files. In gate mode, `summary.json` lists each gate failure under `gateFailures` with the scenario name and the reason, `not-registered` or `skipped`, and a gate failure makes the `manifest.json` result `failed`.

The evidence must prove both the action and the resulting state:

- The production entry startup nonce ties liveness evidence to that process. Each financial scenario records its own startup nonce for its verification entry.
- Capability evidence records the unavailable families and restoring units, and the `exchange.plan` result `EXECUTION_BINDING_UNKNOWN`, which names `stendar connections add coinbase`, for a binding the installation does not have.
- Retired CLI evidence records the `unavailable until` result for one representative command per remaining restoring unit and for one command from each of the `broker`, `byo`, `package`, `commerce`, and `market-data` groups, and the `retired` result for the commands its feature page lists.
- MCP evidence records that the built stdio child starts without requiring daemon access.
- Credential evidence records enrollment, descriptor-only issuance, scoped reads, revocation, same-state restart, and persistent rejection.
- Request-decision evidence records agent request creation, unknown agent decisions, human accept and reject, wait advancing the request version, and accepted scope application.
- Initial and final audit verification both report an intact chain.
- The offline verifier accepts the signed export and manifest.
- On a workspace build, `manifest.json` `coveredFeatures` lists every scenario that applies to it. Financial, messaging, MCP, and connection scenario evidence uses the filenames in those feature files.
- Exchange lifecycle evidence records an approved ten-unit buy that ends `partially_succeeded` with six filled after cancellation, books that match it, idempotent proposal replay, and one outcome and one submission after a restart.
- Standing authorization evidence records a covered proposal that runs without a human decision, exactly one of two concurrent proposals consuming the grant, the refusal of a second request for the document of the active grant, and routing to the human after revocation.
- Emergency stop evidence records the agent's self-stop cancelling its pending proposal and denying the next one, the agent's resume failing, the human resuming after obtaining resume authority, and the human's next resume refused after the human revokes that authority.
- Proposal decision evidence records the agent's decision attempts returning `OPERATION_UNKNOWN`, the wait advancing on the human's approval, an approved proposal that succeeds, a rejected proposal that is denied and never submitted, and two more proposals that the human approves and rejects in `stendar proposals review`.
- Approval card evidence records a form card approval that executes once, an MCP Apps card approval that executes once, a card above the card approval cap that offers only Reject and decides nothing on Approve, and a card rejection that denies the action.
- Messaging decision evidence records the start link and manual `/start` form, a stranger's wrong code that leaves the channel in `awaiting_start` with no reply, and the enrolled user's code that ends in a confirmed, `active` channel with a last successful poll. It also records one notice without buttons for an agent proposal above the standing authorization, the CLI rejection that edits that notice to show the result, decisions by button within the cap, buttons retired after a restart and after a webhook conflict, and the disconnect.
- Connection enrollment evidence records an agent request that stays `pending` while the human has no connection, a fulfillment refused for a key that can transfer funds, a human fulfillment with the recorded transfer override that activates a connection on the fixture portfolio, balances that publish with `live_rail` posture, an unchanged refresh that writes no balance row or audit record, a changed refresh that publishes once, the limited agent view, a disconnect after which the fixture records no request, and the custody handle count after the daemon stops.
- Paired phone evidence records the relay off before enable, the user-operated relay on at a loopback `ws:` address with admission `none`, `relay pair` refusing with `CONFIRMATION_REQUIRED` when it has no terminal, a pairing that completes once the phone sends the code the terminal shows, that phone served on its own mailbox only after it opened that mailbox, that phone listed connected with a last contact time, a rename shown in status, a revoke after which the phone's open socket is told its peer went offline, its next connection is refused with close code 4003, and the daemon holds no relay link, a pairing that three wrong codes end, which stores no phone and leaves its code refused, and the relay off again with a second disable reporting `already_disabled`. The one-time pairing link never reaches evidence.
- Coinbase exchange lifecycle evidence records default-closed capability controls, the bound execution posture, live execution widened in one terminal session, a narrowing that denies the next limit proposal and a request that restores it, the stablecoin parity warning, a partial fill with USDC fees and its books, rolling budget usage, a lost create response reconciled once, a second one reconciled once across a restart, a lost create request never resubmitted, `PAPER_UNAVAILABLE` with no fixture request, and `VALUATION_UNAVAILABLE` after parity is turned off.
- Coinbase market order evidence records a connection that `stendar connections add coinbase` adds, live execution enabled for market orders only, a market buy that an agent plans and proposes over MCP sized by quote notional, with the account from its connection list and a worst price Stendar sets from the ask that the approval terms name, and a market sell that the human plans and proposes sized by quantity that each reach the fixture as one smart order routed IOC order limited at the worst price and fill, the actions and books that match them, a proposal denied under a human's global emergency stop with no fixture order, a proposal the human cancels with `stendar actions cancel` before it is approved, and a proposal denied with no fixture order after `stendar capability-controls disable`.

The helper never copies daemon tokens, passphrases, plaintext agent tokens, encrypted secret-store contents, bearer headers, or the broad environment into evidence.

## Cleanup

The helper installs its scratch cleanup trap immediately after creating its private scratch directory, before fallible directory or permission setup and before starting the runner. The runner owns every daemon it starts. For each daemon, cleanup:

- signals only the process id captured from that spawn, or for a daemon that setup or `daemon start` launched, the one its run record names
- proves the same process start time, the entrypoint captured for that daemon, and the startup nonce before sending a signal
- sends `SIGTERM` and waits for graceful exit

Cleanup also:

- never uses `pkill`, `killall`, process-name matching, or port-owner termination
- removes only the directory captured from this run's successful `mktemp`, under the configured temporary directory with the `verify-stendar.*` prefix, and refuses a symlink
- preserves the evidence directory

If process ownership cannot be proved for a daemon, or that daemon does not stop after `SIGTERM`, cleanup leaves it in place and reports the process id in `summary.json`. Never escalate to `SIGKILL` automatically. A runner stopped with `SIGKILL` cannot run that cleanup; the next run does not signal the orphaned process.

## Helpers

`helpers/verify-stendar.sh` is the canonical full run. Keep it executable.

Run one feature only when diagnosing a failure by following that feature file's command sequence inside a fresh helper run. Do not reuse another process or the user's local-runtime state.

## Known headless gaps

- On the production entry, families later units restore stay unavailable until their restoring units, such as M6 workflows. `unavailable-capabilities` checks the families named in its [feature page](features/unavailable-capabilities.md) and checks exchange execution separately. The `connector-sync` and `provider-credentials` families report `active`, and `unavailable-capabilities` does not assert their status.
- The helper does not drive routes, recovery-codes, or recover. `mcp-stdio-slice` drives MCP tool discovery, `stendar_capabilities`, `stendar_query`, `stendar_exchange_plan`, `stendar_plan_propose`, `stendar_control_request_create`, `stendar_connection_request_create`, `stendar_action_cancel`, and `stendar_emergency_stop` only, and drives `stendar_control_request_create` only for a standing authorization. `approval-card` drives the form and app approval cards that `stendar_plan_propose` shows, including `stendar_approval_card_answer`, and its answers come from the verifier's own client, not a human.
- The Coinbase fixture proves Stendar's handling of Coinbase's documented formats, not compatibility with Coinbase's live API, real keys issued by Coinbase, live rate limits, or production TLS. `coinbase-market-order` and `coinbase-exchange-lifecycle` likewise prove Stendar's handling of Coinbase's documented order formats, not Coinbase's live matching, fees, or rate limits. Launch QA's manual live smoke test covers those and the live rail, including one check the fixture cannot make: on a Canadian account, which settles USD markets in USDC, a fill on `BTC-USD` takes its fee in USDC, matching the recorded settlement asset, because Coinbase's API reports no settlement field and no fee currency.
- `messaging-decision` exercises the enrolled human's Telegram proposal decisions through the Bot API fixture. The fixture does not prove how real Telegram behaves, such as delivery, revocation of a replaced bot token, webhook handling after revocation, or whether Telegram removes buttons after an edit. Its [feature page](features/messaging-decision.md) and the [verification venue README](../../../tooling/verification-venue/README.md) list the remaining gaps. Only a live smoke against real Telegram proves the real Bot API path.
- `paired-phone` runs the real `stendar-relay` on a loopback port with admission `open`, and acts as the phone in Node. It drives the phone's refusals when it holds no passkey, a registration Stendar cannot verify, `stendar relay devices decisions` raising what that phone may decide behind the phone's own weakness statement, and the phone's emergency stop with the resume that follows. It does not prove the Stendar-operated relay, the relay's shared-secret or admission-token admission, a `wss:` address with real TLS, the relay page a phone's browser loads, a passkey registration Stendar accepts, or a decision the phone makes on a proposal that waits for it. Its [feature page](features/paired-phone.md) lists the rest.
- The verifier cannot prove desktop notifications, approval dialogs, tray behavior, human-presence checks, wallet signing, chain submission, or reconciliation against a live provider.

The financial scenarios place, fill, and cancel orders on the deterministic verification venue. That venue is a verification fixture, not evidence that any provider works. `coinbase-market-order` and `coinbase-exchange-lifecycle` place, fill, cancel, and reconcile orders on the Coinbase protocol fixture, which proves only Stendar's handling of Coinbase's documented formats. Paper and live rails, live provider behavior, wallet signing, and chain submission stay outside this skill. Desktop and helper decision surfaces remain unproven.
