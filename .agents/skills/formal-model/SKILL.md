---
name: formal-model
description: >-
  Change, check or explain the TLA+ models in formal/: money-moving actions
  and paired-phone pairing. Use when a change touches code a model describes
  (formal/models.json lists it), when the model check or the conformance check
  fails, or when someone asks what a model proves and assumes.
---

# Formal models of money-moving actions and pairing

`MoneyActions.tla` is a TLA+ model of the kernel lifecycle that every money-moving action goes through. Transfers, exchange orders and spends all take the same path: a proposal is accepted, a human or a standing authorization covers it, execution starts and reserves capacity, a commitment records the submission attempt, the action worker sends the one order, and reconciliation and cancellation finish it. The TLC model checker explores every order of these steps for small configurations, including a daemon restart between any two steps and a venue that loses, delays or rejects requests.

`Pairing.tla` is a smaller model of how a phone pairs with the daemon through the relay. [The pairing model](#the-pairing-model) describes it. The sections before it describe `MoneyActions.tla`.

Each kernel step in the model is one storage transaction in `control/src/coordination`. Each venue step is something the provider does on its own.

## Steps and the code they describe

| Model operator                     | Code                                                                                                                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Propose`                          | `proposal-acceptance.ts` `initialDecision` and `holdSchedule`. The proposer is an agent. A plan that already has an action is refused here; in the code that proposal answers the existing action as a replay. |
| `Decide`                           | `proposal-decision.ts`. A human decides through an authenticated session.                                                                                                                                      |
| `ShowTerms`                        | The CLI's terms confirmation and the trade-approval terminal rule: the terms for the action and plan digest are shown at a terminal and answered. An approval needs it.                                        |
| `EmergencyStop`                    | `emergency-stop.ts` `stopOnContext`. It holds every unstarted action (`halted`) and ends none of them.                                                                                                         |
| `CancelStopped`                    | `stopped-work.ts` `endHeldWork`, one action in each transaction: a stopped action ends and releases what it held.                                                                                              |
| `Held`                             | The one check that approval, start and the commitment ask before they go on.                                                                                                                                   |
| `RequestCancel`                    | `cancellation.ts` `cancelOnContext`.                                                                                                                                                                           |
| `Start`                            | `execution-start.ts` `startOnContext`, one transaction. Its `blocked` branch is an exhausted capability control: the action releases what it held and stays scheduled.                                         |
| `StartCoverage`                    | `selectCoverage`: the coverage the start lands on, or `reroute` to human approval.                                                                                                                             |
| `PrepareUnavailable`               | The port's prepare reports unavailable: `releaseExecutionStart`.                                                                                                                                               |
| `PrepareStale`                     | The port's prepare reports the plan out of envelope: `abandonBeforeAttempt`.                                                                                                                                   |
| `Commit`, `CommitRefusal`          | `commitment.ts` `commitOnContext`, the last check before money can move. The recorded attempt fixes the request's acceptance deadline, so `vacc` opens here.                                                   |
| `Submit`                           | The port's `submit` call in `action-worker.ts`, the only sender.                                                                                                                                               |
| `SubmitReturns`                    | The submit call returns and its outcome is committed.                                                                                                                                                          |
| `RecordOutcome`                    | `outcome-recording.ts` `commitOutcome`. On a terminal action it is `recordAfterTerminal`, which charges any resolved fill above what was already charged.                                                      |
| `Lookup`, `LookupWith`             | `reconciliation.ts` `reconcileTarget`, for an action with no port call in flight. The proven-absence branch is `closeProvenAbsentOnContext`: nothing is charged and everything is released.                    |
| `ProvesAbsence`                    | `proveAbsence` in `control/src/actions/submission-proofs.ts`.                                                                                                                                                  |
| `ApplyAllowance`                   | `expiry.ts` `allowOnContext`, the uncertainty allowance.                                                                                                                                                       |
| `Expire`                           | `expiry.ts` `endOnContext`.                                                                                                                                                                                    |
| `CancelAttempt`                    | `cancellation.ts` `attemptCancellation`.                                                                                                                                                                       |
| `CancelReturns`                    | The cancel call reaches the venue, then its outcome is committed.                                                                                                                                              |
| `Restart`                          | A daemon restart: in-memory work is lost and `restart-classification.ts` runs.                                                                                                                                 |
| `CanReserve`, `Reserve`            | `reserveCapacity` in `control/src/authority/reservations/assembly.ts`: all or nothing, and a reservation already held is kept.                                                                                 |
| `Consume`                          | `commitActualUsage`: every active reservation is consumed and charged.                                                                                                                                         |
| `CountedNotional`, `CountedOrders` | `windowTotals` with an all-time window: usage plus active reservations. An exempt reservation (`Exempt`, the uncertainty allowance) stops counting its notional.                                               |
| `Unresolved`                       | `readUnresolvedCancellationRequest`: a cancellation request an outcome can still answer.                                                                                                                       |

## State the model keeps

- `CancelStates`: `awaiting` and `attempted` are open (`OpenCancel`). A request is `ambiguous` when its cancel call gave no answer. It no longer counts as open, so a new request can be recorded, but an outcome can still answer it. `stopped` and `final` are resolved.
- `proc` and `procGen` are the daemon's in-memory work. A restart loses all of it.
- `vsubmits` counts submission attempts sent for each action across restarts. `Send` increments it before `VenueLands` or `VenueDrops` can run. It is separate from `sub`, the recorded attempt, and from `vacc`, whether the venue still accepts a request for the attempt's correlation.
- `vacc` is whether the venue still accepts a request for the action's correlation. `AcceptanceCloses` is the recorded attempt's acceptance deadline passing, whether or not its request was ever sent. A conclusive venue rejects a request that lands after that. A `none` venue, such as Coinbase, may accept it at any time.
- `Reports` is what the venue's state lets an honest port report. `uncertain` is always possible: a timeout, a defect or contradicting evidence.
- `LookupResults`: a `not_found` carries what the binding says about acceptance. A conclusive binding tells the truth (`open` or `closed`). A `none` binding may claim anything when `NoneBindingClaims` is set.
- `halted` holds the actions that were unstarted when a stop came. A resume leaves them in it. In the code that is a number: an action carries the number of the latest stop or resume when it was accepted, and a covering stop with a higher number holds it. A held action never starts. If the stop comes between its start and its commitment, `Commit` gives its claim and reservations back and leaves it scheduled. `CancelStopped` ends it.
- `StateView` is the view TLC fingerprints states by. It leaves out `step` and `emitted`, because the step label and the audit events of the last step describe a transition, not a state.

## Constants

| Constant                     | Meaning                                                                                                                                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Actions`                    | Action identifiers.                                                                                                                                                                                                                          |
| `SharedPlan`                 | `TRUE` gives every action the same stored plan, as when an agent proposes one plan under several idempotency keys. `FALSE` gives each action its own plan.                                                                                   |
| `OneActionPerPlan`           | `TRUE` refuses a proposal whose plan already has an action, as the unique `plan_id` constraint on the actions records table and `readActionForPlan` do. `FALSE` reproduces the older code, which made a second action.                       |
| `Worst`                      | The worst-case notional of every action.                                                                                                                                                                                                     |
| `GrantLimit`                 | The standing authorization's notional limit.                                                                                                                                                                                                 |
| `GrantCountLimit`            | The standing authorization's order-count limit.                                                                                                                                                                                              |
| `BudgetLimit`                | A policy rolling budget, reserved under every coverage.                                                                                                                                                                                      |
| `ControlLimit`               | A capability control's rolling notional limit.                                                                                                                                                                                               |
| `AllowanceKind`              | The uncertainty allowance: `none`, `bounded` or `unbounded`.                                                                                                                                                                                 |
| `AllowanceBound`             | The notional a bounded allowance may exempt.                                                                                                                                                                                                 |
| `AllowanceFreesCount`        | `FALSE` frees notional only, as the code does. `TRUE` reproduces the older code, which also freed the order count.                                                                                                                           |
| `Recovery`                   | The binding's recovery strength: `conclusive` or `none`.                                                                                                                                                                                     |
| `NoneBindingClaims`          | A non-conclusive binding may report anything about acceptance.                                                                                                                                                                               |
| `CloseNeedsConclusive`       | The kernel closes an unaccepted submission only on a conclusive lookup.                                                                                                                                                                      |
| `CloseNeedsAcceptanceClosed` | ...and only once the venue has closed acceptance for it. With both flags `FALSE`, `ProvesAbsence` is the older code, where a `not_found` inside the idempotency window, from any binding, closed an attempt that had a cancellation request. |
| `MaxGeneration`              | The restarts TLC explores: execution generations `1..MaxGeneration`.                                                                                                                                                                         |
| `Events`                     | The outside events a configuration explores.                                                                                                                                                                                                 |
| `InitPolicies`               | The policy decisions a run may start with.                                                                                                                                                                                                   |
| `InitGrantLive`              | Whether the standing authorization may start live, revoked or either.                                                                                                                                                                        |
| `ResendAfterRestart`         | `FALSE` loses a restarted daemon's in-memory work, as the code does. `TRUE` reproduces a daemon that sends an attempt it had already sent again after a restart.                                                                             |
| `StopOutlastsResume`         | `TRUE` holds an action for good once a stop covered it, also after a resume. `FALSE` asks only whether a stop is active now.                                                                                                                 |

## What it checks

### Safety

| Property                             | What it means                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LedgerCoversVenue`                  | Whatever the venue has filled or may still fill for an action is charged or reserved in the ledger. A request still in transit counts as a possible order unless the venue will reject it.                                                                                                                                            |
| `SpendWithinLimits`                  | What venues can spend across all actions stays within each limit (the standing authorization, the policy budget and the capability control), plus a bounded uncertainty allowance.                                                                                                                                                    |
| `LedgerWithinLimits`                 | The ledger never admits notional or orders past a limit.                                                                                                                                                                                                                                                                              |
| `OrdersWithinGrantCount`             | Orders a venue may hold or has filled stay within the standing authorization's order count. The uncertainty allowance frees notional only, never the count.                                                                                                                                                                           |
| `EndedHoldsNothing`                  | An action in a terminal state holds no reservation.                                                                                                                                                                                                                                                                                   |
| `AtMostOneSubmit`                    | The worker sends at most one submission attempt for each action across restarts, even if the venue drops the request.                                                                                                                                                                                                                 |
| `NoOrderWithoutAttempt`              | No request or order exists for an action that never recorded a submission attempt.                                                                                                                                                                                                                                                    |
| `PlanProposedOnce`                   | At most one action leaves `unproposed` for each stored plan.                                                                                                                                                                                                                                                                          |
| `PlanOrderedOnce`                    | At most one action for each stored plan has a request or an order at the venue.                                                                                                                                                                                                                                                       |
| `SubmissionsAuthorized`              | Every submission was recorded under live authority: the plan was live, no emergency stop applied, the policy did not deny it, no cancellation was requested, its budget and control reservations were active, and its coverage still held. Authority is checked again in the transaction that records the attempt, not only at start. |
| `StoppedWorkNeverSent`               | An action that was unstarted when a stop came never records an attempt and never reaches the venue, also after a resume.                                                                                                                                                                                                              |
| `StoppedWorkOnlyEnds`                | The only move left to such an action is to a terminal state, and no step takes it out of `halted` or gives it a new execution claim.                                                                                                                                                                                                  |
| `HumanCoverageHasDecision`           | A submission covered by human approval carries that human's decision.                                                                                                                                                                                                                                                                 |
| `ApprovalFollowsShownTerms`          | No human approval is recorded before the terms for that action and plan were shown at a terminal and answered.                                                                                                                                                                                                                        |
| `ApprovalNeedsConfirmingRoute`       | No human approval is recorded unless a route that can confirm one is open: a terminal, or a paired phone that holds a registered passkey. A rejection needs only a route, because it reduces authority.                                                                                                                               |
| `AuditEveryMove`, `AuditEveryCharge` | Every change of action state, and every charge or release of capacity, writes an audit record in the same step.                                                                                                                                                                                                                       |

The model also has `TypeOK`, which checks that every variable stays in its declared range.

Only `action-worker.ts` calls a port's `submit`. The model's `Submit` step counts each send. `AtMostOneSubmit` fails on a second send even if the first request is still in transit or never arrives. When a request's outcome is lost, the action waits in `reconciliation_required` with its exposure reserved. It leaves that state only on provider evidence, a proven absence, a cancellation, or the uncertainty allowance.

An attempt closes as never accepted only on a proven absence. That needs a binding with conclusive lookup, and a `not_found` that the venue gives after it has closed acceptance for the request's correlation. Before that, a request in transit could still land. `proveAbsence` in `control/src/actions/submission-proofs.ts` is the only code that creates a `ProvenAbsence`. `closeProvenAbsentOnContext` accepts nothing else and checks at run time that `proveAbsence` made the value, that the attempt is still open, and that no venue answer for it is on record.

### Liveness

| Property               | What it means                                                                |
| ---------------------- | ---------------------------------------------------------------------------- |
| `ActionsEnd`           | Every proposed action eventually reaches a terminal state.                   |
| `CancellationsResolve` | Every cancellation request that waits for an attempt is eventually resolved. |
| `CapacityReturns`      | Capacity an action holds is eventually consumed or released.                 |

These properties assume weak fairness for the following:

- the kernel loops: start, commit, submit, submit outcome, expiry, the cancellation attempt and its outcome;
- the venue landing or dropping a request in transit, and closing an open order;
- the venue closing acceptance for a correlation;
- plan and approval expiry, in configurations that include them.

Lookups are strongly fair. The reconciliation loop looks up an action each time no port call for it is in flight, so a lookup that keeps becoming possible eventually runs, even while cancellation attempts keep starting. The properties also assume that a lookup eventually gets a determinate answer. That is strong fairness on found results that are not uncertain. Nothing assumes the world moves: a policy change, a revocation, a stop or a human decision may never happen.

Each liveness property excuses one state, `Unknowable`. It holds when the binding has no conclusive lookup, the venue holds no order, and no request is in transit. On Coinbase that state is real: a request that never landed looks the same as one that might still land. No lookup can prove which is true. The action then holds its capacity until a person acts or the uncertainty allowance applies. A conclusive binding has no such state, so on one the properties hold without the exception.

## The pairing model

`Pairing.tla` models one pairing: the code the terminal shows, the link the person opens, the daemon's side in `apps/local-runtime/src/composition/relay-links.ts`, the phone page in `apps/phone-page/src/pairing.ts`, and an attacker who can serve a forged page or join the daemon's side of the relay. The code proof is CPace inside the Noise channel, in `harness/relay-channel/src/pairing-code-proof.ts`. Its session ID is the Noise handshake hash, so a share or a tag from one channel is useless in another.

| Model operator             | Code                                                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenHonestLink`           | The person opens the terminal's link. `real` reaches the daemon directly. `relayed` passes through a relay the attacker runs, which forwards Noise frames unchanged. |
| `OpenForgedLink`           | The person opens a link whose page talks to the attacker instead of the daemon.                                                                                      |
| `AttackerJoinsDaemon`      | The attacker completes the daemon's one handshake for the pairing before the phone does.                                                                             |
| `PhonePairsWithDaemon`     | The phone and the daemon run the code proof on one channel with the right code. The daemon stores the phone's key and the phone stores the pairing.                  |
| `PhoneSharesWithAttacker`  | The person types the code into a forged page. Under `plain` the attacker learns the code. Under `cpace` it gets only the phone's share.                              |
| `AttackerAnswersPhone`     | The attacker answers the phone's share with one built on its guess, and holds the phone's tag.                                                                       |
| `AttackerTestsTag`         | The attacker checks a tag offline. With shares bound into the tag it learns only whether its own guess was right.                                                    |
| `AttackerAssignsPhone`     | The attacker sends a mailbox assignment. The phone stores it only when the daemon tag checks (`PhoneAcceptsTag`).                                                    |
| `AttackerRefusesPhone`     | The attacker says the code was wrong. The phone lets the person try again until it has counted its own three entries.                                                |
| `AttackerSharesWithDaemon` | The attacker sends the daemon a share built on a guess, or relays the phone's share. The daemon counts the attempt before it answers.                                |
| `AttackerConfirmsToDaemon` | The attacker sends the daemon a tag. The daemon pairs only when the attempt's guess was the code.                                                                    |

| Constant              | Meaning                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Codes`               | The codes the terminal may show. They are strings, because guesses mix codes with the markers `none` and `relayed`.           |
| `Attempts`            | The tries the daemon allows per code, and the entries the phone allows per pairing.                                           |
| `Protocol`            | `cpace` is the code proof. `plain` is the older flow, where the phone sent the code itself.                                   |
| `TagBindsShares`      | `TRUE` puts both shares in each tag. `FALSE` reproduces a tag keyed by the code and the session ID alone.                     |
| `TagsCarryRole`       | `TRUE` puts the sender's role in each tag, so the phone's tag sent back is not a daemon tag.                                  |
| `PhoneCountsAttempts` | `TRUE` makes the phone count its own entries. `FALSE` reproduces a phone that trusts the attempts left that its peer reports. |

| Property                    | What it means                                                                                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CodeOnlyGuessed`           | The attacker knows the code only if it made a correct guess.                                                                                                     |
| `AttackerPairedOnlyByGuess` | The daemon stores the attacker only if the attacker made a correct guess.                                                                                        |
| `PhoneStoresOnlyTheDaemon`  | A phone on a forged link stores a pairing only if the attacker made a correct guess.                                                                             |
| `PhoneAndDaemonAgree`       | A phone on an honest link stores a pairing only when the daemon stored that phone, and the daemon stores the phone only after the person typed the code into it. |
| `GuessesWithinAttempts`     | The attacker gets at most `Attempts` guesses at the daemon and at most `Attempts` at the phone.                                                                  |
| `HonestLinkPairs`           | Once the person opens an honest link, the daemon eventually stores the phone. A relay that forwards frames unchanged still ends with the real phone paired.      |

`HonestLinkPairs` assumes weak fairness for `PhonePairsWithDaemon`. A pairing accepts one handshake, so an honest link opens only while the daemon's side is free. When the attacker joins first, the person's link never connects, and the person starts a new pairing at the terminal.

The model assumes what CPace proves: only an endpoint that knows the code and holds the session ID can make a valid tag, and a share carries nothing a guess can be tested against. The model does not prove this. The CPace draft's test vectors, the RFC 9380 map vectors and the tests in `harness/relay-channel/tests` check the implementation. The model leaves out the person who can see the terminal while it shows the link and the code. That person can pair a phone directly, and no protocol stops it while both are on one screen.

## Configurations

`node formal/check.ts` runs every configuration in `configs/`:

| Configuration                     | What it explores                                                                                                             | Expected                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conclusive.cfg`                  | One action on a conclusive-lookup binding, every outside event and one restart                                               | All safety and liveness properties hold                                                                                                                          |
| `coinbase.cfg`                    | The same on a binding without conclusive lookup, whose `not_found` may claim anything about acceptance                       | All safety properties hold; liveness holds outside `Unknowable`                                                                                                  |
| `limits.cfg`                      | Two actions sharing every limit, with a standing authorization that admits one order                                         | The money and audit safety properties hold                                                                                                                       |
| `repro-weak-close.cfg`            | The older close that trusted a `not_found` from any binding                                                                  | `LedgerCoversVenue` fails                                                                                                                                        |
| `repro-early-close.cfg`           | A close on a conclusive `not_found` while the venue still accepts the request                                                | `LedgerCoversVenue` fails                                                                                                                                        |
| `phone-no-passkey.cfg`            | A paired phone as the only decision route, with no passkey registered on it                                                  | No human approval is ever recorded; rejections still decide and actions still end                                                                                |
| `repro-allowance-count.cfg`       | An uncertainty allowance that also frees the order count                                                                     | `OrdersWithinGrantCount` fails                                                                                                                                   |
| `mixed-routes.cfg`                | The terminal and a paired phone with a passkey as decision routes, with decide, reject, stop, cancel and plan expiry         | Every approval comes through a confirming route, and every action ends                                                                                           |
| `repro-phone-approval.cfg`        | A paired phone that may approve without a passkey                                                                            | `ApprovalNeedsConfirmingRoute` fails                                                                                                                             |
| `one-plan.cfg`                    | Two actions on one stored plan under policy allow, approval and a standing authorization                                     | The plan makes one action and reaches the venue once                                                                                                             |
| `repro-plan-twice.cfg`            | The same, with the older code that made a second action for a plan                                                           | `PlanOrderedOnce` fails                                                                                                                                          |
| `restart-submit.cfg`              | One action covered by a human approval at the terminal, on a conclusive-lookup binding, with approval expiry and one restart | Every submission is authorized and sent once, and capacity returns. The model leaves out plan expiry here, so a human who never decides keeps the action waiting |
| `repro-resend-after-restart.cfg`  | The same, with a daemon that sends the recorded attempt again after a restart                                                | `AtMostOneSubmit` fails                                                                                                                                          |
| `repro-resume-frees-stopped.cfg`  | A stop, a resume and a decision, where a check asks only whether a stop is active now                                        | `StoppedWorkNeverSent` fails                                                                                                                                     |
| `pairing.cfg`                     | One pairing with the code proof: honest, relayed and forged links, an attacker on the daemon's side, two tries               | All pairing properties hold                                                                                                                                      |
| `repro-pairing-relay.cfg`         | The older flow, where the phone sent the code itself                                                                         | `AttackerPairedOnlyByGuess` fails                                                                                                                                |
| `repro-pairing-phone-count.cfg`   | A phone that trusts the attempts left that its peer reports                                                                  | `GuessesWithinAttempts` fails                                                                                                                                    |
| `repro-pairing-tag-code-only.cfg` | A tag keyed by the code and the session ID, without the shares                                                               | `CodeOnlyGuessed` fails                                                                                                                                          |
| `repro-pairing-tag-role.cfg`      | Tags without the sender's role, so the phone accepts its own tag sent back                                                   | `PhoneStoresOnlyTheDaemon` fails                                                                                                                                 |

For a new counterexample, register its `repro-` configuration and the expected invariant under `violations` in the same entry in `formal/models.json`. The protected driver accepts that configuration only when TLC reports the named violation. A proposal cannot change the expected result of a protected configuration, or anything its `.cfg` already sets. It may add only a rule to check (`INVARIANT`, `PROPERTY`) and a value for a constant that the model newly declares under a name the base's model doesn't have, because any other line, such as a `CONSTRAINT` or a `VIEW`, can hide a broken rule. The two walk settings in `conformance/` follow the same rule. A `.cfg` holds headings, names and values: no comments, no `<-`, no empty heading and nothing named twice. It gives a value only to constants that its model declares, and names only operators without parameters that its model defines. A constant set to `TRUE` is no rule. TLC checks a rule about a single state only in the first states when it stands under `PROPERTY`, so list it under `INVARIANT`. TLC itself passes over most of these mistakes without a word. To replace or drop one, [retire it](#retire-a-configuration). The reproductions keep the bugs this model found from coming back. The larger configurations open only the terminal route. No action after `Decide` reads the route, so a second route that confirms an approval would only double their state space. A change that makes a later action read `approvedVia` or the route must open the phone route in the larger configurations again. The three phone configurations explore the phone route over fewer events, which keeps the whole check inside the CI job's time budget. Every other configuration passes only when TLC finds no error.

No venue binding gives the strict absence proof today. Coinbase and the verification venue report `acceptanceClosed: false` on every `not_found`, so on them an attempt with a lost outcome never closes as never accepted. Only test ports close one. A binding that rejects late requests for a correlation, and says so in its lookup, would let the kernel close such an attempt.

### Retire a configuration

Add a line to `retired` in the model's entry in `formal/models.json`, with the reason and, when another configuration takes over, its name in `replacedBy`. Delete the old `.cfg` and its expected violation. Its replay may go too. The protected check names everything that the old configuration covered and the new one doesn't. It can't see a rule that keeps its name and is weakened in the `.tla` file.

```json
"retired": [{ "configuration": "limits", "replacedBy": "limits-wide", "reason": "three actions instead of two" }]
```

The protected check prints each new line. The line must name a configuration or walk that the model has on the base, and a replacement that is registered in the same change. A later change must keep the line, and the name can't be registered again.

## Conformance with the code

The model describes the code only while the two agree. Two checks keep them together:

- `node formal/drift.ts <base> <head>` fails when a change touches code a model describes but not that model. `formal/models.json` lists each model with its code paths and configurations. `check.ts` refuses a configuration that no model lists. A change that keeps every model accurate carries a `Model-Unchanged: <reason>` trailer on one of its commits instead.
- `conformance/generate.ts` writes the cases that a test replays against the code. Each model lists its replays in `formal/models.json`, or `[]` when it has none. The two replays of `MoneyActions.tla` are walks. The script walks `conformance/replay.cfg` at random from a fixed seed and writes `conformance/traces.json`. That configuration is narrower than the checked ones: one action under a standing authorization on a conclusive-lookup binding, cancellation requests, and no restart, approval or policy change. The script keeps the walks the harness can drive. It drops a walk with a found lookup that the port could only call uncertain, because that has no single evidence shape. It then picks walks greedily by how many new kernel steps, outcomes and resulting states each adds, shorter walks first on a tie, until no walk adds anything. The repository formatter owns the layout of `traces.json`, so `--check` compares values, not bytes. The `conformance with the model's walks` tests in `apps/local-runtime/tests/redesign/coordination-reconciliation.test.ts` replay each walk against the real kernel. After every step the test compares the action's state, its standing authorization reservation and its cancellation request with the model. `--check` regenerates the walks and fails when the committed file differs.

The replay of `traces.json` drives a worker pass for each start-to-outcome run and for each cancellation attempt with its outcome, because the worker runs those in one pass. It skips the states inside a pass. Venue steps decide what the scripted port reports next.

`generate.ts` also walks `conformance/interrupted.cfg` and writes the shortest walk it finds to `conformance/interrupted.json`. That configuration has one action under human approval, a decision at the terminal and one restart, and it lets the daemon restart only while a request is in flight. The kept walk approves, records the attempt, sends it, restarts before the request returns, makes only lookups that cannot confirm anything, then settles. A lookup that cannot confirm is a found `uncertain` or a `not_found` while the venue still accepts the request, and the replay scripts the first as an `unavailable` lookup. The script fails when no walk has that shape.

The interrupted replay routes the proposal without a standing authorization. It checks the exchange terms in the decision prompt and signs the approval challenge with an authenticated session. The [exchange lifecycle verifier](../verify-stendar/features/exchange-lifecycle.md) drives the CLI confirmation at a terminal.

The replay checks the reservation at preparation and reads the committed attempt when the port starts `submit`. It interrupts the worker before the response, closes the database and reopens the same file. After restart classification, the new worker must leave the original attempt open and its budget reserved through each inconclusive lookup. The replay checks that stale evidence cannot settle the action and that the six-of-ten fill produces one charge and one outcome audit for the original attempt. A second pass must leave both unchanged.

### Replay a table of answers

A model that answers one question for each combination of facts gives its replay a table instead of a walk. Its entry in `replays` names:

- `configuration`: a passing configuration in `configs/`.
- `cases`: the committed file, `conformance/<name>.jsonl`, one case on each line.
- `keep`: `every` for the whole table. `chosen` when replaying all of it would take too long: the file then holds the cases you choose, with every registered counterexample among them.
- `test`: the test that replays the cases. `pnpm verify:change` runs it with its package's own setup when the change touches the model, its code or that test.
- `counterexamples`: the `repro-` configurations whose last state must be a case too, with the answer of the unbroken model. The line of such a case names them in `counterexamples`.

The specification defines `EmitCase`, which prints a case in every state that has an answer:

```tla
EmitCase == answer # "-" => PrintT("CASE " \o ToString([given |-> [light |-> light], expect |-> [answer |-> answer]]))
```

Each fact and answer is one word. `-` means that the fact can't apply. Put facts that depend on the order of events in a variable of their own: the script refuses `VIEW` and `SYMMETRY`, because TLC would then drop states that differ only in a fact and print fewer cases.

`--check` accepts a file that holds at least one case, only right answers and every case it must. Without `--check` the script keeps every committed case that the model still has and names each one that it no longer has, so the diff shows the answers that changed and the cases that were missing. It writes only a file that `--check` accepts. For a `chosen` file that would hold no case, choose the first cases by hand.

### Where the checks run

Pull requests and merge candidates run the protected drift check in the `review-plan` job. It uses the base mapping and counts both sides of a rename. The static job checks the proposed mapping against its checkout. The hosted model check runs the base's drivers on the tree that merging the proposal into the base gives. It refuses that tree when a registered model, configuration, expected violation, replay or counterexample is missing or weaker than on the base and isn't retired by name. A replay keeps its cases file and its test. To move either, register a new replay and retire the old one. The check compares the settings of a walk in `conformance/` like every other one. During the first rollout, the `pull-request-model` job runs that check. The local change verifier replays the proposed-tree drift, model and conformance checks on the merged tree. The model check runs the configurations of each model whose code the change touches, and every configuration when it touches `formal/`. The conformance check runs for each of those models that lists a replay. The pairing model lists none. Its repro configurations and the pairing tests in `apps/local-runtime/tests/redesign` and `harness/relay-channel/tests` tie it to the code.

## What the model leaves out

- **Decimal arithmetic.** Amounts are small whole numbers and every action has the same worst case. `control/tests/decimal-properties.test.ts` covers decimal arithmetic.
- **Rolling windows.** Usage never ages out of a window, which only makes the limits stricter.
- **The policy algebra.** A policy decision is one of allow, approval or deny.
- **Evidence interpretation.** A port reports one of the outcomes an honest port could give for the venue's state, or `uncertain`. How provider evidence becomes that outcome is tested per binding.
- **A cancel the venue reports as pending or rejects while the order is open.** In the model, a cancel call either closes the open order or gives no answer.
- **Emergency stop scopes.** The kernel stops work by workspace, binding or principal. The model has one stop that covers every action, which is the widest scope. The numbers that decide which stop holds which action are compared per scope only in the code, and the sequence test covers them.
- **Who may act.** Authentication, credentials, the CLI terminal and the trade-approval terminal rule are outside the model. It assumes a decision step is a human's when the code says so. `DecisionRoutes` says which routes are open and `PhonePasskey` whether a phone could confirm an approval; the WebAuthn assertion, its binding to the proposal's digests and the channel key behind a paired phone's emergency stop are outside the model, and their own tests cover them.
- **One plan's expiry across actions.** Plan expiry is tracked per action, so with `SharedPlan` the shared plan could expire for one action and not the other. The shared-plan configurations leave plan expiry out.
- **Idempotency keys.** Each modelled proposal is one accepted call, so a repeat under the same key is not modelled. `apps/local-runtime/tests/redesign/idempotency-key-schema.test.ts` checks that every store binds a key once per principal, workspace and operation, whatever the contract digest.
- **The audit hash chain.** The model checks that each step writes an audit record, not how records are chained or stored.
- **Trusted time.** The model treats the clock as trusted. Clock checks refuse work while time is uncertain, and their own tests cover them.

## Running the checks

TLC needs Java 11 or later. The scripts download `tla2tools.jar` version 1.7.4 (MIT licence) from the TLA+ project's GitHub release once. They check it against a pinned SHA-256 and cache it under `~/.cache/stendar`. Set `STENDAR_TLA2TOOLS_JAR` to use a local copy of the same file. The jar is a tool, not a package dependency.

```sh
node formal/check.ts                         # every configuration
node formal/check.ts conclusive limits       # the named ones
node formal/conformance/generate.ts          # rewrite the cases of every replay after a model change
node formal/conformance/generate.ts MoneyActions.tla  # the cases of the named models
node formal/conformance/generate.ts --check  # fail if any cases are out of date
node formal/check.ts --if-changed <base> <head>                      # the configurations of each model the change touches
node formal/conformance/generate.ts --check --if-changed <base> <head>  # the conformance check, under the same condition
```

When you change code a model describes, change that model in the same pull request. Then run its configurations, and regenerate its cases when it lists a replay.
