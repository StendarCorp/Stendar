# Installation owner after an upgrade

An installation set up before owners were recorded gets its owner when the daemon upgrades, but only when the choice is certain. Otherwise ownership stays unresolved, nobody can grant, and every restriction stays until a member selects themselves with a fresh login and one of their unused recovery codes.

## Sub-features

- A single active member becomes the owner on upgrade
- A second, inactive member leaves ownership unresolved, with no implicit promotion
- A second member with the same display name leaves ownership unresolved
- The restart hold and a revoked agent credential stay as they were through every upgrade
- `stendar owner select --code-fd <fd>` refuses a member without recovery codes and a wrong code, accepts an unused code, and refuses a second selection
- The selected owner survives a restart and can grant

## How to get to it (user POV)

Run:

```bash
stendar doctor
stendar owner select --code-fd 3
stendar restart-hold set --off
```

## Driving it with the verification helper

The scenario runs in its own installation, so its fixture state never reaches another scenario. After the runner's setup, the helper creates recovery codes with `stendar recovery-codes replace`, issues an agent credential and revokes it, and turns the restart hold on.

Each upgrade phase restarts the daemon with a fixture-state hook. While the daemon is stopped, the hook rebuilds the database as it stood before the installation owner units. It removes their migration history and the activation records that name it, then drops their tables, triggers and index. It refuses to run unless those units are the last ones in the history and their checksums match. The daemon then applies the owner units again on start, as it does when it upgrades a released installation. Each phase adds its own fixture edits in the same transaction:

1. **Known assignment:** no edit. The one member becomes the owner.
2. **Missing evidence:** a copy of the member, marked inactive.
3. **Conflicting evidence:** the same copy, made active, so two members share the display name and the passphrase.

The feature passes when all of these hold:

- After the known-assignment upgrade, Doctor's `owner` part reports `owner_confirmed`, the restart hold is still on, the revoked credential is still refused, and the owner can turn the hold off.
- After the missing-evidence and conflicting-evidence upgrades, Doctor reports `owner_unresolved` with `no-owner-recorded`, `stendar restart-hold set --off` fails, the hold stays on, and the revoked credential is still refused. An inactive member can't select themselves.
- `stendar owner select` refuses the copied member with `no-recovery-codes` and a code from no set with `wrong-code`, accepts the first member's unused code, then refuses another selection with `owner-already-recorded`.
- After a restart, Doctor reports `owner_confirmed`, the hold is still on, the selected owner can turn it off, and the revoked credential is still refused.

Evidence: `50-owner-upgrade-recovery-codes.json` to `66-owner-upgrade-restart-grant.json`.

## Focused coverage

Focused tests in [principal-owner.test.ts](../../../../apps/local-runtime/tests/redesign/principal-owner.test.ts) build the state with the migration units from before the owner units, without the audit record that setup now writes. They check that the upgrade changes no other rows, that a missing passphrase leaves ownership unresolved, and that a consumed recovery code is marked used.

## Gotchas

The fixture rebuilds state from the current build, so the audit chain keeps the owner record that setup wrote. Use Doctor and grants as the proof, not audit counts.

The fixture-state hook is the only place the verifier writes SQLite. It exists only for a scenario that declares its own installation. Every result still comes from the product CLI.
