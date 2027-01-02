# Installation owner after an upgrade

An installation set up before owners were recorded gets its owner when the daemon upgrades, but only when the choice is certain. Otherwise ownership stays unresolved, nobody can grant, and every restriction stays until the approvals administrator selects themselves with a fresh login and one of their unused recovery codes, or with the daemon's selection proof when they have no unused codes.

## Sub-features

- A single active member becomes the owner on upgrade
- A member missing from the default workspace leaves ownership unresolved, with no implicit promotion, and can't select themselves
- A second member with the same display name leaves ownership unresolved
- The restart hold, a global emergency stop and a revoked agent credential stay as they were through every upgrade
- `stendar owner select --code-fd <fd>` refuses a member who doesn't manage approval routes and a wrong code, accepts an unused code from the member who does, uses up exactly that code, and refuses a second selection
- The selected owner survives a restart, keeps the same unused codes, and can grant

## How to get to it (user POV)

Run:

```bash
stendar doctor
stendar owner select --code-fd 3
stendar restart-hold set --off
```

## Driving it with the verification helper

The scenario runs in its own installation, so its fixture state never reaches another scenario. After the runner's setup, the helper creates recovery codes with `stendar recovery-codes replace`, issues an agent credential and revokes it, turns the restart hold on, gives the member stop and resume authority with `stendar emergency authority`, and stops everything with `stendar emergency stop --scope global`.

Each upgrade phase restarts the daemon with a fixture-state hook. While the daemon is stopped, the hook rebuilds the database as it stood before the installation owner units. It removes the migration history of those units and of every unit after them, which `ownerAndLaterUnits` in the scenario lists, and the activation records that name it. Then it drops the tables, triggers and indexes that `ownerSchemaObjects` lists, including the emergency action-number table and the triggers that its unit adds to older tables. It refuses to run unless those units are the last ones in the history and their checksums match. The daemon then applies the owner units again on start, as it does when it upgrades a released installation. Each phase adds its own fixture edits in the same transaction:

1. **Known assignment:** a settled proposal assignment is added with times that aren't real instants, such as September 31. The daemon starts with it, and the one member becomes the owner.
2. **Missing evidence:** the member's default-workspace membership is removed, so no member is eligible.
3. **Conflicting evidence:** the membership is restored and an active copy of the member is added, so two members share the display name and the passphrase.

The feature passes when all of these hold:

- After the known-assignment upgrade, Doctor's `owner` part reports `owner_confirmed`, the restart hold is still on, the global emergency stop is still in place, the revoked credential is still refused, and the owner can turn the hold off.
- After the missing-evidence upgrade, Doctor reports `owner_unreachable` with `approvals-administrator-not-eligible`, because the only member, who holds the routing grant, is outside the default workspace. After the conflicting-evidence upgrade, it reports `owner_unresolved` with `no-owner-recorded`. After both, `stendar restart-hold set --off` and `stendar emergency resume --scope global` fail, the hold and the stop stay in place, and the revoked credential is still refused.
- In the missing-evidence phase, the member's selection is refused with `not-eligible` and `stendar recovery-codes show` reports the same unused codes before and after.
- `stendar owner select` refuses the copied member, who doesn't manage approval routes, with `not-approvals-administrator` and a code from no set with `wrong-code`, accepts the first member's unused code and names that member as the owner, then refuses another selection with `owner-already-recorded`. Exactly one code is used up.
- After a restart, Doctor reports `owner_confirmed`, the hold is still on, another selection is refused with `owner-already-recorded`, the unused codes are unchanged, the stop is still in place, the selected owner turns the hold off and resumes, both read as lifted, and the revoked credential is still refused.

Evidence: `50-owner-upgrade-recovery-codes.json` to `81-owner-upgrade-restart-stop-lifted.json`.

## Focused coverage

Focused tests in [principal-owner.test.ts](../../../../apps/local-runtime/tests/redesign/principal-owner.test.ts) build the state with the migration units from before the owner units, without the audit record that setup now writes. They check that the upgrade leaves every other row's values unchanged, that a missing passphrase leaves ownership unresolved, and that a consumed recovery code is marked used. They also prove the selection guards: a login older than two minutes, a proof over another code or member, a request sent by another session, the recovery attempt limit and uncertain trusted time are each refused with no code used and no owner recorded. Only the approvals administrator can be selected: the one active member who holds the routing grant, when every active route, global or for a category, names that member, or no route is active. When no active member holds the grant, or the grant and a route name different members, Doctor reports `owner_unreachable` and every selection is refused. Doctor also reports `owner_unreachable` when the administrator can't be selected. They also cover `stendar owner select --state-proof`, which takes the one-time proof that the daemon writes for an administrator with no unused recovery codes. The scenario does not drive it.

## Gotchas

The fixture rebuilds state from the current build, so the audit chain keeps the owner record that setup wrote. Use Doctor and grants as the proof, not audit counts.

The fixture-state hook is the only place the verifier writes SQLite. It exists only for a scenario that declares its own installation. Every result still comes from the product CLI.
