# Installation owner at setup

Setup records the member who enrolls as the installation's one owner. Only the owner can grant authority. A second setup, a restart and an owner selection leave that owner in place.

## Sub-features

- One owner and one owner credential association recorded at enrollment
- Doctor's owner part
- A second `stendar setup` on the same installation
- `stendar owner select --code-fd <fd>` refused once an owner is recorded
- The same owner after a daemon restart

## How to get to it (user POV)

Run:

```bash
stendar setup
stendar doctor
stendar audit read
stendar owner select --code-fd 3
```

## Driving it with the verification helper

After the runner's own setup, the helper runs `stendar doctor` as the person and reads every `stendar audit read` page. It runs `stendar setup` again, then `stendar owner select` with a well-formed recovery code on descriptor 3, reading the audit after each. Setup declined recovery codes, so the code matches none, and the owner check comes first. It restarts the daemon and runs Doctor and the audit read again.

The feature passes when all of these hold:

- Doctor's `owner` part reports `owner_confirmed`, and the audit holds exactly one `identity.owner.established` record.
- The second setup exits 0 and reports `initialized`, and the audit still holds that one owner record with the same ID.
- `stendar owner select` exits 2 with `owner-select-refused` and the reason `owner-already-recorded`, and the owner record is unchanged.
- After the restart, Doctor still reports `owner_confirmed` and the audit holds the same single owner record.

Evidence:

- `40-owner-doctor.json`
- `41-owner-audit.json`
- `42-owner-second-setup.json`
- `43-owner-audit-after-setup.json`
- `44-owner-select.json`
- `45-owner-audit-after-select.json`
- `46-owner-doctor-after-restart.json`
- `47-owner-audit-after-restart.json`

## Focused coverage

Focused tests in [principal-owner.test.ts](../../../../apps/local-runtime/tests/redesign/principal-owner.test.ts) start the composed daemon. They check that only the owner can clear a restart hold, which is a grant, while a second member and an agent are refused. The [enrollment admission tests](../../../../apps/local-runtime/tests/redesign/enrollment-admission.test.ts) check that an interrupted setup records no owner and its retry records exactly one. [Installation owner after an upgrade](principal-owner-upgrade.md) covers state from before owners were recorded.

## Gotchas

Doctor shows no member ID in the owner part. Use the audit record's ID to check that the owner record stays the same.

Do not inspect SQLite directly as the proof. Use Doctor and the audit read.
