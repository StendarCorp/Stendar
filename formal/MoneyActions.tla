---------------------------- MODULE MoneyActions ----------------------------

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Actions,
  SharedPlan,
  OneActionPerPlan,
  Worst,
  GrantLimit,
  GrantCountLimit,
  BudgetLimit,
  ControlLimit,
  AllowanceKind,
  AllowanceBound,
  AllowanceFreesCount,
  Recovery,
  NoneBindingClaims,
  CloseNeedsConclusive,
  CloseNeedsAcceptanceClosed,
  MaxGeneration,
  DecisionRoutes,
  PhonePasskey,
  PhoneApprovalNeedsPasskey,
  Events,
  InitPolicies,
  InitGrantLive,
  ResendAfterRestart,
  StopOutlastsResume

ASSUME SharedPlan \in BOOLEAN
ASSUME OneActionPerPlan \in BOOLEAN
ASSUME Worst \in Nat \ {0}
ASSUME AllowanceKind \in {"none", "bounded", "unbounded"}
ASSUME Recovery \in {"conclusive", "none"}
ASSUME MaxGeneration \in Nat \ {0}
ASSUME DecisionRoutes \subseteq {"terminal", "paired_phone"}
ASSUME PhonePasskey \in BOOLEAN
ASSUME PhoneApprovalNeedsPasskey \in BOOLEAN
ASSUME ResendAfterRestart \in BOOLEAN
ASSUME StopOutlastsResume \in BOOLEAN
ASSUME Events \subseteq {"policy", "revoke", "stop", "resume", "decide", "reject",
                         "cancel", "plan_expiry", "approval_expiry", "grace",
                         "restart"}

States == {"unproposed", "awaiting_approval", "scheduled", "executing",
           "reconciliation_required", "succeeded", "partially_succeeded",
           "failed", "denied", "cancelled", "plan_stale"}
Terminal == {"succeeded", "partially_succeeded", "failed", "denied",
             "cancelled", "plan_stale"}
Unstarted == {"awaiting_approval", "scheduled"}
Reconciling == {"executing", "reconciliation_required"}
Coverages == {"pending", "policy", "grant", "human"}
Caps == {"grant", "budget", "control"}
Decisions == {"allow", "approval", "deny"}
Fills == 0..Worst

RouteConfirms(route) ==
  CASE route = "terminal" -> TRUE
    [] route = "paired_phone" -> PhonePasskey

RouteApproves(route) == RouteConfirms(route) \/ ~PhoneApprovalNeedsPasskey

Limit(c) == CASE c = "grant" -> GrantLimit
              [] c = "budget" -> BudgetLimit
              [] c = "control" -> ControlLimit

CancelStates == {"none", "stopped", "awaiting", "attempted", "ambiguous", "final"}
OpenCancel == {"awaiting", "attempted"}

Unresolved == OpenCancel \cup {"ambiguous"}

Procs == {"idle", "started", "committed", "submitted", "cancelling"}

VARIABLES
  st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive,
  claim, sub, attOpen, creq,
  rsv, alw, used, ucount, charged, graceOver,
  policy, grantLive, stopped, halted, gen,
  vst, vfill, vpend, vacc, vsubmits,
  proc, procGen,
  step, emitted, authorizedSends

kernel == <<st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive,
            claim, sub, attOpen, creq>>
ledger == <<rsv, alw, used, ucount, charged, graceOver>>
world == <<policy, grantLive, stopped, halted, gen>>
venue == <<vst, vfill, vpend, vacc, vsubmits>>
memory == <<proc, procGen>>
trace == <<step, emitted, authorizedSends>>
vars == <<kernel, ledger, world, venue, memory, trace>>

StateView == <<kernel, ledger, world, venue, memory, authorizedSends>>

ActionSymmetry == Permutations(Actions)

-----------------------------------------------------------------------------

Sum(f, S) ==
  LET RECURSIVE Go(_)
      Go(T) == IF T = {} THEN 0
               ELSE LET x == CHOOSE y \in T : TRUE IN f[x] + Go(T \ {x})
  IN Go(S)

Active(a, c) == rsv[a][c] = "active"

Exempt(a, c) == c = "grant" /\ alw[a]

CountedNotional(c, exclude) ==
  Sum([a \in Actions |->
         IF a \in exclude THEN 0
         ELSE used[a][c] + (IF Active(a, c) /\ ~Exempt(a, c) THEN Worst ELSE 0)],
      Actions)

CountedOrders(c, exclude) ==
  Sum([a \in Actions |->
         IF a \in exclude THEN 0
         ELSE ucount[a][c] +
              (IF Active(a, c) /\ (~Exempt(a, c) \/ ~AllowanceFreesCount)
               THEN 1 ELSE 0)],
      Actions)

Fits(c, exclude) ==
  /\ CountedNotional(c, exclude) + Worst <= Limit(c)
  /\ c = "grant" => CountedOrders(c, exclude) + 1 <= GrantCountLimit

CanReserve(a, caps) == \A c \in caps : Active(a, c) \/ Fits(c, {})

Reserve(a, caps) ==
  [c \in Caps |-> IF c \in caps THEN "active" ELSE rsv[a][c]]

Release(a) ==
  [c \in Caps |-> IF rsv[a][c] = "active" THEN "released" ELSE rsv[a][c]]

ReleaseAll(a) ==
  /\ rsv' = [rsv EXCEPT ![a] = Release(a)]
  /\ alw' = [alw EXCEPT ![a] = FALSE]

Consume(a, actual) ==
  /\ used' = [used EXCEPT ![a] =
                [c \in Caps |-> IF Active(a, c) THEN used[a][c] + actual
                                ELSE used[a][c]]]
  /\ ucount' = [ucount EXCEPT ![a] =
                  [c \in Caps |-> IF Active(a, c) THEN ucount[a][c] + 1
                                  ELSE ucount[a][c]]]
  /\ rsv' = [rsv EXCEPT ![a] =
               [c \in Caps |-> IF Active(a, c) THEN "consumed" ELSE rsv[a][c]]]
  /\ alw' = [alw EXCEPT ![a] = FALSE]

-----------------------------------------------------------------------------

Emit(events) == emitted' = events

EvalPolicy(a) == IF pinned[a] THEN pinnedPolicy[a] ELSE policy

Reports(a) ==
  {"uncertain"} \cup
  CASE vst[a] = "open" -> {"working"}
    [] vst[a] = "rejected" -> {"failed"}
    [] vst[a] = "closed" /\ vfill[a] = Worst -> {"succeeded"}
    [] vst[a] = "closed" /\ vfill[a] = 0 -> {"cancelled_before_fill"}
    [] vst[a] = "closed" -> {"partially_succeeded"}
    [] OTHER -> {}

Target(r) == CASE r = "working" -> "executing"
               [] r = "succeeded" -> "succeeded"
               [] r = "partially_succeeded" -> "partially_succeeded"
               [] r = "failed" -> "failed"
               [] r = "cancelled_before_fill" -> "cancelled"
               [] r = "uncertain" -> "reconciliation_required"

Resolved(r) == r \in {"succeeded", "partially_succeeded", "failed",
                      "cancelled_before_fill"}

HeldCaps(a) == {c \in Caps : Active(a, c)}

Held(a) == stopped \/ (StopOutlastsResume /\ a \in halted)

Authorized(a) ==
  /\ planLive[a]
  /\ ~stopped
  /\ a \notin halted
  /\ EvalPolicy(a) # "deny"
  /\ creq[a] = "none"
  /\ Active(a, "control") /\ Active(a, "budget")
  /\ CASE cov[a] = "human" -> humanOk[a] /\ apprLive[a]
       [] cov[a] = "policy" -> EvalPolicy(a) = "allow"
       [] cov[a] = "grant" -> grantLive /\ Active(a, "grant")
       [] OTHER -> FALSE

-----------------------------------------------------------------------------
Init ==
  /\ st = [a \in Actions |-> "unproposed"]
  /\ cov = [a \in Actions |-> "pending"]
  /\ humanOk = [a \in Actions |-> FALSE]
  /\ approvedVia = [a \in Actions |-> "none"]
  /\ shown = [a \in Actions |-> FALSE]
  /\ pinned = [a \in Actions |-> FALSE]
  /\ pinnedPolicy = [a \in Actions |-> "allow"]
  /\ apprLive = [a \in Actions |-> FALSE]
  /\ planLive = [a \in Actions |-> TRUE]
  /\ claim = [a \in Actions |-> 0]
  /\ sub = [a \in Actions |-> 0]
  /\ attOpen = [a \in Actions |-> FALSE]
  /\ creq = [a \in Actions |-> "none"]
  /\ rsv = [a \in Actions |-> [c \in Caps |-> "none"]]
  /\ alw = [a \in Actions |-> FALSE]
  /\ used = [a \in Actions |-> [c \in Caps |-> 0]]
  /\ ucount = [a \in Actions |-> [c \in Caps |-> 0]]
  /\ charged = [a \in Actions |-> {}]
  /\ graceOver = [a \in Actions |-> FALSE]
  /\ policy \in InitPolicies
  /\ grantLive \in InitGrantLive
  /\ stopped = FALSE
  /\ halted = {}
  /\ gen = 1
  /\ vst = [a \in Actions |-> "none"]
  /\ vfill = [a \in Actions |-> 0]
  /\ vpend = [a \in Actions |-> 0]
  /\ vacc = [a \in Actions |-> "unopened"]
  /\ vsubmits = [a \in Actions |-> 0]
  /\ proc = [a \in Actions |-> "idle"]
  /\ procGen = [a \in Actions |-> 0]
  /\ step = <<"Init">>
  /\ emitted = {}
  /\ authorizedSends = TRUE

-----------------------------------------------------------------------------

SamePlan(a, b) == a # b /\ SharedPlan

PlanTaken(a) == \E b \in Actions : SamePlan(a, b) /\ st[b] # "unproposed"

Propose(a) ==
  /\ st[a] = "unproposed"
  /\ OneActionPerPlan => ~PlanTaken(a)
  /\ \/ /\ stopped \/ policy = "deny"
        /\ st' = [st EXCEPT ![a] = "denied"]
        /\ UNCHANGED <<cov, rsv, alw>>
     \/ /\ ~stopped /\ policy = "allow" /\ CanReserve(a, {"budget"})
        /\ st' = [st EXCEPT ![a] = "scheduled"]
        /\ cov' = [cov EXCEPT ![a] = "policy"]
        /\ rsv' = [rsv EXCEPT ![a] = Reserve(a, {"budget"})]
        /\ UNCHANGED alw
     \/ /\ ~stopped /\ policy # "deny"
        /\ ~(policy = "allow" /\ CanReserve(a, {"budget"}))
        /\ grantLive /\ CanReserve(a, {"grant"})
        /\ st' = [st EXCEPT ![a] = "scheduled"]
        /\ cov' = [cov EXCEPT ![a] = "grant"]
        /\ rsv' = [rsv EXCEPT ![a] = Reserve(a, {"grant"})]
        /\ UNCHANGED alw
     \/ /\ ~stopped /\ policy # "deny"
        /\ ~(policy = "allow" /\ CanReserve(a, {"budget"}))
        /\ ~(grantLive /\ CanReserve(a, {"grant"}))
        /\ st' = [st EXCEPT ![a] = "awaiting_approval"]
        /\ cov' = [cov EXCEPT ![a] = "human"]
        /\ UNCHANGED <<rsv, alw>>
  /\ step' = <<"Propose", a>>
  /\ Emit({<<"action.proposal.accepted", a>>})
  /\ UNCHANGED <<humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, claim, sub,
                 attOpen, creq, used, ucount, charged, graceOver, world, venue,
                 memory, authorizedSends>>

Decide(a, outcome, route) ==
  /\ st[a] = "awaiting_approval"
  /\ planLive[a]
  /\ route \in DecisionRoutes
  /\ \/ /\ outcome = "approve"
        /\ RouteApproves(route)
        /\ shown[a]
        /\ ~Held(a) /\ policy # "deny"
        /\ st' = [st EXCEPT ![a] = "scheduled"]
        /\ cov' = [cov EXCEPT ![a] = "human"]
        /\ humanOk' = [humanOk EXCEPT ![a] = TRUE]
        /\ approvedVia' = [approvedVia EXCEPT ![a] = route]
        /\ apprLive' = [apprLive EXCEPT ![a] = TRUE]
        /\ \E pin \in BOOLEAN :
             /\ pinned' = [pinned EXCEPT ![a] = pin]
             /\ pinnedPolicy' = [pinnedPolicy EXCEPT ![a] = policy]
     \/ /\ outcome = "reject"
        /\ st' = [st EXCEPT ![a] = "denied"]
        /\ UNCHANGED <<cov, humanOk, approvedVia, apprLive, pinned, pinnedPolicy>>
  /\ step' = <<"Decide", a, outcome, route>>
  /\ Emit({<<"authority.proposal-decision.decided", a>>})
  /\ UNCHANGED <<shown, planLive, claim, sub, attOpen, creq, ledger, world, venue,
                 memory, authorizedSends>>

ShowTerms(a) ==
  /\ st[a] = "awaiting_approval" /\ planLive[a] /\ ~shown[a]
  /\ shown' = [shown EXCEPT ![a] = TRUE]
  /\ step' = <<"ShowTerms", a>>
  /\ Emit({})
  /\ UNCHANGED <<st, cov, humanOk, approvedVia, pinned, pinnedPolicy, apprLive, planLive,
                 claim, sub, attOpen, creq, ledger, world, venue, memory,
                 authorizedSends>>

-----------------------------------------------------------------------------

ChangePolicy(d) ==
  /\ d # policy
  /\ policy' = d
  /\ step' = <<"ChangePolicy", d>>
  /\ Emit({})
  /\ UNCHANGED <<kernel, ledger, grantLive, stopped, halted, gen, venue, memory,
                 authorizedSends>>

RevokeGrant ==
  /\ grantLive
  /\ grantLive' = FALSE
  /\ step' = <<"RevokeGrant">>
  /\ Emit({})
  /\ UNCHANGED <<kernel, ledger, policy, stopped, halted, gen, venue, memory,
                 authorizedSends>>

PlanExpires(a) ==
  /\ planLive[a] /\ st[a] # "unproposed"
  /\ planLive' = [planLive EXCEPT ![a] = FALSE]
  /\ step' = <<"PlanExpires", a>>
  /\ Emit({})
  /\ UNCHANGED <<st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, claim, sub,
                 attOpen, creq, ledger, world, venue, memory, authorizedSends>>

ApprovalExpires(a) ==
  /\ apprLive[a]
  /\ apprLive' = [apprLive EXCEPT ![a] = FALSE]
  /\ step' = <<"ApprovalExpires", a>>
  /\ Emit({})
  /\ UNCHANGED <<st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, planLive, claim, sub,
                 attOpen, creq, ledger, world, venue, memory, authorizedSends>>

GraceElapses(a) ==
  /\ sub[a] > 0 /\ ~graceOver[a]
  /\ graceOver' = [graceOver EXCEPT ![a] = TRUE]
  /\ step' = <<"GraceElapses", a>>
  /\ Emit({})
  /\ UNCHANGED <<kernel, rsv, alw, used, ucount, charged, world, venue, memory,
                 authorizedSends>>

EmergencyStop ==
  /\ ~stopped
  /\ stopped' = TRUE
  /\ halted' = halted \cup {a \in Actions : st[a] \in Unstarted}
  /\ step' = <<"EmergencyStop">>
  /\ Emit({<<"authority.emergency.stopped", "none">>})
  /\ UNCHANGED <<kernel, ledger, policy, grantLive, gen, venue, memory,
                 authorizedSends>>

Resume ==
  /\ stopped
  /\ stopped' = FALSE
  /\ step' = <<"Resume">>
  /\ Emit({})
  /\ UNCHANGED <<kernel, ledger, policy, grantLive, halted, gen, venue, memory,
                 authorizedSends>>

RequestCancel(a) ==
  /\ st[a] \notin Terminal \cup {"unproposed"}
  /\ creq[a] \notin OpenCancel
  /\ \/ /\ sub[a] = 0
        /\ st' = [st EXCEPT ![a] = "cancelled"]
        /\ creq' = [creq EXCEPT ![a] = "stopped"]
        /\ ReleaseAll(a)
        /\ claim' = [claim EXCEPT ![a] = 0]
     \/ /\ sub[a] > 0
        /\ creq' = [creq EXCEPT ![a] = "awaiting"]
        /\ UNCHANGED <<st, rsv, alw, claim>>
  /\ step' = <<"RequestCancel", a>>
  /\ Emit({<<"action.cancellation.requested", a>>})
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 attOpen, used, ucount, charged, graceOver, world, venue,
                 memory, authorizedSends>>

-----------------------------------------------------------------------------

Send(a) ==
  /\ vpend' = [vpend EXCEPT ![a] = @ + 1]
  /\ vsubmits' = [vsubmits EXCEPT ![a] = @ + 1]

VenueLands(a) ==
  /\ vpend[a] > 0
  /\ vpend' = [vpend EXCEPT ![a] = @ - 1]
  /\ IF Recovery = "conclusive" /\ vacc[a] = "closed"
     THEN UNCHANGED vst
     ELSE \E s \in {"open", "rejected"} : vst' = [vst EXCEPT ![a] = s]
  /\ step' = <<"VenueLands", a>>
  /\ Emit({})
  /\ UNCHANGED <<vfill, vacc, vsubmits, kernel, ledger, world, memory, authorizedSends>>

VenueDrops(a) ==
  /\ vpend[a] > 0
  /\ vpend' = [vpend EXCEPT ![a] = @ - 1]
  /\ step' = <<"VenueDrops", a>>
  /\ Emit({})
  /\ UNCHANGED <<vst, vfill, vacc, vsubmits, kernel, ledger, world, memory,
                 authorizedSends>>

VenueFills(a) ==
  /\ vst[a] = "open" /\ vfill[a] < Worst
  /\ \E f \in (vfill[a] + 1)..Worst : vfill' = [vfill EXCEPT ![a] = f]
  /\ step' = <<"VenueFills", a>>
  /\ Emit({})
  /\ UNCHANGED <<vst, vpend, vacc, vsubmits, kernel, ledger, world, memory,
                 authorizedSends>>

VenueCloses(a) ==
  /\ vst[a] = "open"
  /\ vst' = [vst EXCEPT ![a] = "closed"]
  /\ step' = <<"VenueCloses", a>>
  /\ Emit({})
  /\ UNCHANGED <<vfill, vpend, vacc, vsubmits, kernel, ledger, world, memory,
                 authorizedSends>>

AcceptanceCloses(a) ==
  /\ vacc[a] = "open"
  /\ vacc' = [vacc EXCEPT ![a] = "closed"]
  /\ step' = <<"AcceptanceCloses", a>>
  /\ Emit({})
  /\ UNCHANGED <<vst, vfill, vpend, vsubmits, kernel, ledger, world, memory,
                 authorizedSends>>

-----------------------------------------------------------------------------

EndWith(a, s) ==
  /\ st' = [st EXCEPT ![a] = s]
  /\ ReleaseAll(a)
  /\ claim' = [claim EXCEPT ![a] = 0]

DeadlineOrStop(a) ==
  CASE ~planLive[a] -> "plan_stale"
    [] cov[a] = "human" /\ ~apprLive[a] -> "cancelled"
    [] Held(a) -> "held"
    [] OTHER -> "none"

StartCoverage(a) ==
  LET d == EvalPolicy(a)
      grantOk == grantLive /\ CanReserve(a, {"grant", "budget", "control"})
      plainOk == CanReserve(a, {"budget", "control"})
  IN CASE cov[a] = "human" -> IF plainOk THEN "human" ELSE "reroute"
       [] cov[a] = "policy" /\ d = "allow" -> IF plainOk THEN "policy" ELSE "reroute"
       [] cov[a] = "grant" /\ grantOk -> "grant"
       [] d = "allow" -> IF plainOk THEN "policy" ELSE "reroute"
       [] grantOk -> "grant"
       [] OTHER -> "reroute"

StartCaps(c) == IF c = "grant" THEN {"grant", "budget", "control"}
                ELSE {"budget", "control"}

Start(a) ==
  /\ st[a] = "scheduled" /\ proc[a] = "idle" /\ claim[a] # gen
  /\ DeadlineOrStop(a) # "held"
  /\ LET early == DeadlineOrStop(a) IN
     IF early # "none" THEN
       /\ EndWith(a, early)
       /\ step' = <<"Start", a, "ended">>
       /\ Emit({<<"action.execution.ended", a>>})
       /\ UNCHANGED <<cov, humanOk, approvedVia, proc, procGen>>
     ELSE IF ~(Active(a, "control") \/ Fits("control", {a})) THEN

       /\ ReleaseAll(a)
       /\ claim' = [claim EXCEPT ![a] = 0]
       /\ step' = <<"Start", a, "blocked">>
       /\ Emit({<<"action.execution.blocked", a>>})
       /\ UNCHANGED <<st, cov, humanOk, approvedVia, proc, procGen>>
     ELSE IF EvalPolicy(a) = "deny" THEN
       /\ EndWith(a, "denied")
       /\ step' = <<"Start", a, "denied">>
       /\ Emit({<<"action.execution.ended", a>>})
       /\ UNCHANGED <<cov, humanOk, approvedVia, proc, procGen>>
     ELSE LET c == StartCoverage(a) IN
       IF c = "reroute" THEN
         /\ st' = [st EXCEPT ![a] = "awaiting_approval"]
         /\ cov' = [cov EXCEPT ![a] = "human"]
         /\ humanOk' = [humanOk EXCEPT ![a] = FALSE]
         /\ approvedVia' = [approvedVia EXCEPT ![a] = "none"]
         /\ ReleaseAll(a)
         /\ claim' = [claim EXCEPT ![a] = 0]
         /\ step' = <<"Start", a, "rerouted">>
         /\ Emit({<<"action.execution.rerouted", a>>})
         /\ UNCHANGED <<proc, procGen>>
       ELSE
         /\ cov' = [cov EXCEPT ![a] = c]
         /\ rsv' = [rsv EXCEPT ![a] =
                      IF c = cov[a] THEN Reserve(a, StartCaps(c))
                      ELSE [k \in Caps |-> IF k \in StartCaps(c) THEN "active"
                                           ELSE IF rsv[a][k] = "active"
                                                THEN "released" ELSE rsv[a][k]]]
         /\ alw' = [alw EXCEPT ![a] = IF c = cov[a] THEN @ ELSE FALSE]
         /\ claim' = [claim EXCEPT ![a] = gen]
         /\ proc' = [proc EXCEPT ![a] = "started"]
         /\ procGen' = [procGen EXCEPT ![a] = gen]
         /\ step' = <<"Start", a, "reserved">>
         /\ Emit({<<"action.execution.started", a>>})
         /\ UNCHANGED <<st, humanOk, approvedVia>>
  /\ UNCHANGED <<shown, pinned, pinnedPolicy, apprLive, planLive, sub, attOpen,
                 creq, used, ucount, charged, graceOver, world, venue,
                 authorizedSends>>

PrepareUnavailable(a) ==
  /\ proc[a] = "started" /\ procGen[a] = gen
  /\ IF st[a] = "scheduled" THEN
       /\ ReleaseAll(a)
       /\ claim' = [claim EXCEPT ![a] = 0]
       /\ Emit({<<"action.execution.released", a>>})
     ELSE
       /\ UNCHANGED <<rsv, alw, claim>>
       /\ Emit({})
  /\ proc' = [proc EXCEPT ![a] = "idle"]
  /\ step' = <<"PrepareUnavailable", a>>
  /\ UNCHANGED <<st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive,
                 sub, attOpen, creq, used, ucount, charged, graceOver, world,
                 venue, procGen, authorizedSends>>

PrepareStale(a) ==
  /\ proc[a] = "started" /\ procGen[a] = gen
  /\ IF st[a] = "scheduled" /\ claim[a] = gen THEN
       /\ EndWith(a, "plan_stale")
       /\ Emit({<<"action.execution.ended", a>>})
     ELSE
       /\ UNCHANGED <<st, rsv, alw, claim>>
       /\ Emit({})
  /\ proc' = [proc EXCEPT ![a] = "idle"]
  /\ step' = <<"PrepareStale", a>>
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 attOpen, creq, used, ucount, charged, graceOver, world, venue,
                 procGen, authorizedSends>>

CommitRefusal(a) ==
  LET early == DeadlineOrStop(a) IN
  CASE early # "none" -> early
    [] cov[a] = "pending" -> "restart"
    [] cov[a] = "grant" /\ ~grantLive -> "restart"
    [] EvalPolicy(a) = "deny" -> "denied"
    [] cov[a] = "policy" /\ EvalPolicy(a) = "approval" -> "restart"
    [] ~(Active(a, "budget") /\ (cov[a] = "grant" => Active(a, "grant"))) -> "restart"
    [] ~Active(a, "control") -> "blocked"
    [] OTHER -> "none"

Commit(a) ==
  /\ proc[a] = "started" /\ procGen[a] = gen
  /\ IF st[a] # "scheduled" \/ claim[a] # gen THEN
       /\ proc' = [proc EXCEPT ![a] = "idle"]
       /\ step' = <<"Commit", a, "not_eligible">>
       /\ Emit({})
       /\ UNCHANGED <<st, cov, rsv, alw, claim, sub, attOpen, charged>>
     ELSE LET r == CommitRefusal(a) IN
       CASE r \in {"plan_stale", "cancelled", "denied"} ->
              /\ EndWith(a, r)
              /\ proc' = [proc EXCEPT ![a] = "idle"]
              /\ step' = <<"Commit", a, "ended">>
              /\ Emit({<<"action.execution.ended", a>>})
              /\ UNCHANGED <<cov, sub, attOpen, charged>>
         [] r = "held" ->
              /\ ReleaseAll(a)
              /\ claim' = [claim EXCEPT ![a] = 0]
              /\ proc' = [proc EXCEPT ![a] = "idle"]
              /\ step' = <<"Commit", a, "held">>
              /\ Emit({<<"action.execution.released", a>>})
              /\ UNCHANGED <<st, cov, sub, attOpen, charged>>
         [] r = "restart" ->
              /\ cov' = [cov EXCEPT ![a] = "pending"]
              /\ ReleaseAll(a)
              /\ claim' = [claim EXCEPT ![a] = 0]
              /\ proc' = [proc EXCEPT ![a] = "idle"]
              /\ step' = <<"Commit", a, "restarted">>
              /\ Emit({<<"action.execution.released", a>>})
              /\ UNCHANGED <<st, sub, attOpen, charged>>
         [] r = "blocked" ->
              /\ ReleaseAll(a)
              /\ claim' = [claim EXCEPT ![a] = 0]
              /\ proc' = [proc EXCEPT ![a] = "idle"]
              /\ step' = <<"Commit", a, "blocked">>
              /\ Emit({<<"action.execution.blocked", a>>})
              /\ UNCHANGED <<st, cov, sub, attOpen, charged>>
         [] OTHER ->
              /\ st' = [st EXCEPT ![a] = "executing"]
              /\ sub' = [sub EXCEPT ![a] = 1]
              /\ attOpen' = [attOpen EXCEPT ![a] = TRUE]
              /\ charged' = [charged EXCEPT ![a] = HeldCaps(a)]
              /\ proc' = [proc EXCEPT ![a] = "committed"]
              /\ step' = <<"Commit", a, "committed">>
              /\ Emit({<<"action.attempt.recorded", a>>})
              /\ UNCHANGED <<cov, rsv, alw, claim>>
  /\ authorizedSends' = (authorizedSends /\ (sub'[a] > sub[a] => Authorized(a)))

  /\ vacc' = [vacc EXCEPT ![a] = IF sub'[a] > sub[a] THEN "open" ELSE @]
  /\ UNCHANGED <<humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, creq, used,
                 ucount, graceOver, world, vst, vfill, vpend, vsubmits, procGen>>

Submit(a) ==
  /\ proc[a] = "committed" /\ procGen[a] = gen
  /\ Send(a)
  /\ proc' = [proc EXCEPT ![a] = "submitted"]
  /\ step' = <<"Submit", a>>
  /\ Emit({})
  /\ UNCHANGED <<vst, vfill, vacc, kernel, ledger, world, procGen, authorizedSends>>

-----------------------------------------------------------------------------

RecordOutcome(a, r) ==
  IF st[a] \in Terminal THEN

    /\ used' = [used EXCEPT ![a] =
                  [c \in Caps |->
                     IF Resolved(r) /\ c \in charged[a] /\ vfill[a] > used[a][c]
                     THEN vfill[a] ELSE used[a][c]]]
    /\ UNCHANGED <<st, rsv, alw, ucount, claim, attOpen, creq>>
    /\ Emit(IF used' # used THEN {<<"action.outcome.recorded", a>>} ELSE {})
  ELSE
    LET s == Target(r) IN
    /\ st' = [st EXCEPT ![a] = s]
    /\ IF Resolved(r) THEN
         IF vfill[a] = 0 THEN /\ ReleaseAll(a) /\ UNCHANGED <<used, ucount>>
         ELSE Consume(a, vfill[a])
       ELSE UNCHANGED <<rsv, alw, used, ucount>>
    /\ attOpen' = [attOpen EXCEPT ![a] = IF s \in Terminal THEN FALSE ELSE @]
    /\ creq' = [creq EXCEPT ![a] =
                  IF s \in Terminal /\ @ \in Unresolved THEN "final" ELSE @]
    /\ claim' = [claim EXCEPT ![a] = IF s \in Terminal THEN 0 ELSE @]
    /\ Emit(IF s # st[a] \/ Resolved(r) THEN {<<"action.outcome.recorded", a>>}
            ELSE {})

SubmitReturns(a) ==
  /\ proc[a] = "submitted"
  /\ \E r \in Reports(a) :
       /\ IF procGen[a] = gen THEN RecordOutcome(a, r)
          ELSE /\ Emit({}) /\ UNCHANGED <<st, rsv, alw, used, ucount, claim,
                                          attOpen, creq>>
       /\ step' = <<"SubmitReturns", a, r>>
  /\ proc' = [proc EXCEPT ![a] = "idle"]
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 charged, graceOver, world, venue, procGen, authorizedSends>>

-----------------------------------------------------------------------------

LookupResults(a) ==
  IF Recovery = "conclusive" THEN
    IF vst[a] = "none" THEN {<<"not_found", vacc[a]>>}
    ELSE {<<"found", r>> : r \in Reports(a)}
  ELSE
    {<<"not_found", "unknown">>} \cup
    (IF NoneBindingClaims THEN {<<"not_found", "open">>, <<"not_found", "closed">>}
     ELSE {}) \cup
    {<<"found", r>> : r \in Reports(a) \ {"uncertain"}}

ProvesAbsence(a, res) ==
  /\ res[1] = "not_found"
  /\ CloseNeedsConclusive => Recovery = "conclusive"
  /\ IF CloseNeedsAcceptanceClosed THEN res[2] = "closed"
     ELSE res[2] = "open" /\ creq[a] # "none"

LookupWith(a, res) ==
  /\ st[a] \in Reconciling /\ proc[a] = "idle" /\ sub[a] > 0
  /\ step' = <<"Lookup", a, res>>
  /\ IF res[1] = "found" THEN RecordOutcome(a, res[2])
     ELSE IF st[a] = "reconciliation_required" /\ ProvesAbsence(a, res) THEN

       /\ st' = [st EXCEPT ![a] = IF creq[a] # "none" THEN "cancelled" ELSE "failed"]
       /\ ReleaseAll(a)
       /\ claim' = [claim EXCEPT ![a] = 0]
       /\ attOpen' = [attOpen EXCEPT ![a] = FALSE]
       /\ creq' = [creq EXCEPT ![a] = IF @ \in Unresolved THEN "final" ELSE @]
       /\ Emit({<<"action.outcome.recorded", a>>})
       /\ UNCHANGED <<used, ucount>>
     ELSE
       /\ Emit({})
       /\ UNCHANGED <<st, rsv, alw, used, ucount, claim, attOpen, creq>>
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 charged, graceOver, world, venue, memory, authorizedSends>>

Lookup(a) == \E res \in LookupResults(a) : LookupWith(a, res)

ApplyAllowance(a) ==
  /\ st[a] = "reconciliation_required" /\ cov[a] = "grant"
  /\ Active(a, "grant") /\ ~alw[a]
  /\ AllowanceKind # "none"
  /\ AllowanceKind = "bounded" =>
       /\ graceOver[a]
       /\ Sum([b \in Actions |-> IF alw[b] /\ Active(b, "grant") THEN Worst ELSE 0],
              Actions) + Worst <= AllowanceBound
  /\ alw' = [alw EXCEPT ![a] = TRUE]
  /\ step' = <<"ApplyAllowance", a>>
  /\ Emit({<<"authority.uncertainty-allowance.applied", a>>})
  /\ UNCHANGED <<kernel, rsv, used, ucount, charged, graceOver, world, venue,
                 memory, authorizedSends>>

Expire(a) ==
  /\ st[a] \in Unstarted
  /\ \/ ~planLive[a]
     \/ st[a] = "scheduled" /\ cov[a] = "human" /\ ~apprLive[a]
  /\ EndWith(a, IF ~planLive[a] THEN "plan_stale" ELSE "cancelled")
  /\ step' = <<"Expire", a>>
  /\ Emit({<<"action.expired", a>>})
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 attOpen, creq, used, ucount, charged, graceOver, world, venue,
                 memory, authorizedSends>>

CancelStopped(a) ==
  /\ a \in halted /\ st[a] \in Unstarted
  /\ EndWith(a, "cancelled")
  /\ step' = <<"CancelStopped", a>>
  /\ Emit({<<"action.execution.ended", a>>})
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 attOpen, creq, used, ucount, charged, graceOver, world, venue,
                 memory, authorizedSends>>

-----------------------------------------------------------------------------

CancelAttempt(a) ==
  /\ creq[a] = "awaiting" /\ proc[a] = "idle"
  /\ IF st[a] \in Terminal THEN
       /\ creq' = [creq EXCEPT ![a] = "final"]
       /\ Emit({<<"action.cancellation.resolved", a>>})
       /\ UNCHANGED proc
     ELSE
       /\ creq' = [creq EXCEPT ![a] = "attempted"]
       /\ proc' = [proc EXCEPT ![a] = "cancelling"]
       /\ Emit({<<"action.cancellation.attempted", a>>})
  /\ step' = <<"CancelAttempt", a>>
  /\ UNCHANGED <<st, cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive,
                 claim, sub, attOpen, ledger, world, venue, procGen,
                 authorizedSends>>

CancelReturns(a) ==
  /\ proc[a] = "cancelling"
  /\ vst' = [vst EXCEPT ![a] = IF @ = "open" THEN "closed" ELSE @]
  /\ \E r \in {"uncertain"} \cup
              (IF vst'[a] = "closed"
               THEN {IF vfill[a] = Worst THEN "succeeded"
                     ELSE IF vfill[a] = 0 THEN "cancelled_before_fill"
                     ELSE "partially_succeeded"}
               ELSE {}) :
       /\ step' = <<"CancelReturns", a, r>>
       /\ IF procGen[a] # gen THEN
            /\ Emit({}) /\ UNCHANGED <<st, rsv, alw, used, ucount, claim, attOpen, creq>>
          ELSE IF st[a] \in Terminal THEN
            /\ UNCHANGED <<st, rsv, alw, used, ucount, claim, attOpen>>
            /\ creq' = [creq EXCEPT ![a] = IF @ \in Unresolved THEN "final" ELSE @]
            /\ Emit({<<"action.cancellation.resolved", a>>})
          ELSE IF r = "uncertain" THEN
            /\ st' = [st EXCEPT ![a] = "reconciliation_required"]
            /\ creq' = [creq EXCEPT ![a] = "ambiguous"]
            /\ Emit({<<"action.cancellation.resolved", a>>})
            /\ UNCHANGED <<rsv, alw, used, ucount, claim, attOpen>>
          ELSE RecordOutcome(a, r)
  /\ proc' = [proc EXCEPT ![a] = "idle"]
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 charged, graceOver, world, vfill, vpend, vacc, vsubmits, procGen,
                 authorizedSends>>

-----------------------------------------------------------------------------

Resends(a) == ResendAfterRestart /\ st[a] = "executing" /\ vsubmits[a] > 0

Restart ==
  /\ gen < MaxGeneration
  /\ gen' = gen + 1
  /\ proc' = [a \in Actions |-> IF Resends(a) THEN "committed" ELSE "idle"]
  /\ procGen' = [a \in Actions |-> IF Resends(a) THEN gen + 1 ELSE procGen[a]]
  /\ st' = [a \in Actions |-> IF st[a] = "executing" THEN "reconciliation_required"
                              ELSE st[a]]
  /\ claim' = [a \in Actions |-> 0]
  /\ step' = <<"Restart">>
  /\ Emit({<<"action.restart.reconciliation-required", a>> :
              a \in {b \in Actions : st[b] = "executing"}})
  /\ UNCHANGED <<cov, humanOk, approvedVia, shown, pinned, pinnedPolicy, apprLive, planLive, sub,
                 attOpen, creq, ledger, policy, grantLive, stopped, halted, venue,
                 authorizedSends>>

-----------------------------------------------------------------------------
Kernel(a) ==
  \/ Start(a) \/ PrepareUnavailable(a) \/ PrepareStale(a) \/ Commit(a)
  \/ Submit(a) \/ SubmitReturns(a) \/ Lookup(a) \/ ApplyAllowance(a)
  \/ Expire(a) \/ CancelStopped(a) \/ CancelAttempt(a) \/ CancelReturns(a)

Venue(a) ==
  \/ VenueLands(a) \/ VenueDrops(a) \/ VenueFills(a) \/ VenueCloses(a)
  \/ AcceptanceCloses(a)

Environment ==
  \/ \E a \in Actions :
       \/ Propose(a)
       \/ "plan_expiry" \in Events /\ PlanExpires(a)
       \/ "approval_expiry" \in Events /\ ApprovalExpires(a)
       \/ "grace" \in Events /\ GraceElapses(a)
       \/ "cancel" \in Events /\ RequestCancel(a)
       \/ "decide" \in Events
          /\ \/ ShowTerms(a)
             \/ \E route \in DecisionRoutes : Decide(a, "approve", route)
       \/ "reject" \in Events
          /\ \E route \in DecisionRoutes : Decide(a, "reject", route)
  \/ "policy" \in Events /\ \E d \in Decisions : ChangePolicy(d)
  \/ "revoke" \in Events /\ RevokeGrant
  \/ "stop" \in Events /\ EmergencyStop
  \/ "resume" \in Events /\ Resume
  \/ "restart" \in Events /\ Restart

Next ==
  \/ \E a \in Actions : Kernel(a) \/ Venue(a)
  \/ Environment

Fairness ==
  /\ \A a \in Actions :
       /\ WF_vars(Start(a)) /\ WF_vars(Commit(a)) /\ WF_vars(Submit(a))
       /\ WF_vars(SubmitReturns(a))

       /\ SF_vars(Lookup(a))
       /\ WF_vars(Expire(a)) /\ WF_vars(CancelStopped(a))
       /\ WF_vars(CancelAttempt(a))
       /\ WF_vars(CancelReturns(a))
       /\ WF_vars(VenueLands(a) \/ VenueDrops(a))
       /\ WF_vars(VenueCloses(a)) /\ WF_vars(AcceptanceCloses(a))
       /\ "plan_expiry" \in Events => WF_vars(PlanExpires(a))
       /\ "approval_expiry" \in Events => WF_vars(ApprovalExpires(a))

       /\ SF_vars(\E res \in LookupResults(a) :
                   res[1] = "found" /\ res[2] # "uncertain" /\ LookupWith(a, res))

Spec == Init /\ [][Next]_vars /\ Fairness

RestartOnlyWithSubmissionOutstanding ==
  step'[1] = "Restart" => \E a \in Actions : proc[a] = "submitted"

-----------------------------------------------------------------------------

TypeOK ==
  /\ st \in [Actions -> States]
  /\ cov \in [Actions -> Coverages]
  /\ approvedVia \in [Actions -> DecisionRoutes \cup {"none"}]
  /\ claim \in [Actions -> 0..MaxGeneration]
  /\ sub \in [Actions -> 0..1]
  /\ creq \in [Actions -> CancelStates]
  /\ rsv \in [Actions -> [Caps -> {"none", "active", "consumed", "released"}]]
  /\ vst \in [Actions -> {"none", "open", "closed", "rejected"}]
  /\ vsubmits \in [Actions -> Nat]
  /\ proc \in [Actions -> Procs]
  /\ halted \subseteq Actions

InTransit(a) ==
  vpend[a] > 0 /\ ~(Recovery = "conclusive" /\ vacc[a] = "closed")

Potential(a) ==
  IF vst[a] = "open" \/ (vst[a] = "none" /\ InTransit(a)) THEN Worst
  ELSE IF vst[a] = "closed" THEN vfill[a] ELSE 0

LedgerCoversVenue ==
  \A a \in Actions : \A c \in charged[a] :
    Potential(a) <= used[a][c] + (IF Active(a, c) THEN Worst ELSE 0)

Slack(c) == IF c = "grant" /\ AllowanceKind = "bounded" THEN AllowanceBound ELSE 0

SpendWithinLimits ==
  \A c \in Caps :
    (c = "grant" => AllowanceKind # "unbounded") =>
      Sum([a \in Actions |-> IF c \in charged[a] THEN Potential(a) ELSE 0], Actions)
        <= Limit(c) + Slack(c)

LedgerWithinLimits ==
  /\ \A c \in Caps : CountedNotional(c, {}) <= Limit(c)
  /\ CountedOrders("grant", {}) <= GrantCountLimit

OrdersWithinGrantCount ==
  Sum([a \in Actions |->
         IF "grant" \in charged[a] /\ (Potential(a) > 0 \/ ucount[a]["grant"] > 0)
         THEN 1 ELSE 0], Actions) <= GrantCountLimit

EndedHoldsNothing ==
  \A a \in Actions : st[a] \in Terminal =>
    \A c \in Caps : ~Active(a, c)

AtMostOneSubmit == \A a \in Actions : vsubmits[a] <= 1

NoOrderWithoutAttempt ==
  \A a \in Actions : (vst[a] # "none" \/ vpend[a] > 0) => sub[a] > 0

SubmissionsAuthorized == authorizedSends

StoppedWorkNeverSent == \A a \in halted : sub[a] = 0 /\ vsubmits[a] = 0

StoppedWorkOnlyEnds ==
  [][/\ halted \subseteq halted'
     /\ \A a \in halted :
          /\ st'[a] # st[a] => st'[a] \in Terminal
          /\ claim'[a] \in {0, claim[a]}]_vars

PlanProposedOnce ==
  \A a, b \in Actions : SamePlan(a, b) => st[a] = "unproposed" \/ st[b] = "unproposed"

Ordered(a) == vst[a] # "none" \/ vpend[a] > 0

PlanOrderedOnce ==
  \A a, b \in Actions : SamePlan(a, b) => ~(Ordered(a) /\ Ordered(b))

HumanCoverageHasDecision ==
  \A a \in Actions : (sub[a] > 0 /\ cov[a] = "human") => humanOk[a]

ApprovalFollowsShownTerms == \A a \in Actions : humanOk[a] => shown[a]

ApprovalNeedsConfirmingRoute ==
  \A a \in Actions :
    humanOk[a] => approvedVia[a] \in DecisionRoutes /\ RouteConfirms(approvedVia[a])

NoHumanApproval == \A a \in Actions : ~humanOk[a]

AuditEveryMove ==
  [][\A a \in Actions :
       st'[a] # st[a] => \E e \in emitted' : e[2] = a]_vars

AuditEveryCharge ==
  [][\A a \in Actions : (used'[a] # used[a] \/ rsv'[a] # rsv[a]) => emitted' # {}]_vars

-----------------------------------------------------------------------------

Unknowable(a) == Recovery = "none" /\ vst[a] = "none" /\ vpend[a] = 0

ActionsEnd ==
  \A a \in Actions :
    (st[a] # "unproposed") ~> (st[a] \in Terminal \/ Unknowable(a))

CancellationsResolve ==
  \A a \in Actions :
    creq[a] = "awaiting" ~> (creq[a] \notin OpenCancel \/ Unknowable(a))

CapacityReturns ==
  \A a \in Actions : \A c \in Caps :
    Active(a, c) ~> (~Active(a, c) \/ Unknowable(a))

=============================================================================
