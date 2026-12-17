# Isolated daemon and doctor

`stendar setup` creates a fresh, isolated installation and starts its composed local authority. The runner adopts that daemon, proves nonce-bound TLS liveness, and the scenario reports a matching doctor result.

## Sub-features

- Installation creation and daemon startup through `stendar setup`
- The setup run record that names the daemon the runner adopted
- Isolated scratch config and state
- Startup nonce ownership proof
- Initialized lifecycle after setup
- `stendar doctor` report with host checks and the human view of `doctor.read`
- Setup that records encrypted-file custody and reads the unlock passphrase from a descriptor, then a same-build restart that fails without the unlock passphrase, reports `unlock passphrase rejected` at once for a wrong one, and succeeds with the right one
- `stendar daemon start --locked`, which reads no unlock passphrase and leaves the daemon `locked`, and `stendar daemon unlock`, which refuses a piped unlock passphrase and leaves the daemon `locked`
- `stendar daemon start` before setup, which refuses and names `stendar setup`

## How to get to it (user POV)

Run:

```bash
stendar setup --route global --recovery-codes decline
stendar status
stendar doctor
```

## Driving it with the verification helper

`helpers/verify-stendar.sh` creates the production installation with `stendar setup --route global --recovery-codes decline --automation --unlock-secret-fd 3` against a private scratch directory. Setup reads the login passphrase on stdin and the unlock passphrase on descriptor 3, and starts `apps/local-runtime/dist/composition/executable-entry.js`. The runner adopts the daemon that setup's run record, `state/daemon-process.json`, names, and proves its process start time against that record. It waits for composed TLS liveness whose startup nonce matches the run's nonce. A restart goes through `stendar daemon start --unlock-secret-fd 3 --automation`. The scenario then drives the built CLI:

```bash
stendar status
stendar doctor
```

The feature passes when liveness is present, and the nonce matches the adopted daemon. The run record must name that daemon with a `started` end and its process start time. Status must report `enrollment: "initialized"` for the installation setup created. Doctor must exit `0` with a report that holds `trust_record_valid`, `running`, and `enrolled`, and a liveness probe after doctor must carry the captured startup nonce. The scenario then runs setup in a second private installation with `--unlock-secret-fd 3`, which records encrypted-file custody and lets setup start that installation's daemon. It stops that daemon, proves that `stendar daemon start --automation` without the unlock passphrase exits `2` and leaves the daemon `stopped`, proves that `stendar daemon start --locked` exits `0` with `locked` and leaves the run state `locked`, proves that `stendar daemon unlock` with the unlock passphrase piped and no terminal exits `2` and leaves the run state `locked`, stops the locked daemon and sees `stopped`, proves that `stendar daemon start --unlock-secret-fd 3 --automation` with a wrong unlock passphrase exits `2` with `unlock passphrase rejected` within 45 seconds, well under the 90-second readiness bound, and leaves the daemon not running, and proves that `stendar daemon start --unlock-secret-fd 3 --automation` with the right one starts it against the same state, where setup then reports `initialized`. No stdout, stderr, daemon log, or evidence file in that sequence may contain either unlock passphrase. The scenario stops the second daemon when it ends. In a third private installation that setup never touched, `stendar daemon start --unlock-secret-fd 3 --automation` must exit `2` with the `not_set_up` code, name `stendar setup` on stderr, and leave `stendar daemon status` at `never_started`. While doctor exits `5` with a `login_refused` part, which a login right after a daemon start can give until the clock stability window passes, the scenario retries doctor until its stability deadline.

Evidence:

- `01-liveness.json`
- `02-run-record.json`
- `03-status-initialized.json`
- `05-doctor.json`
- `06-custody-setup.json`
- `07-restart-refused.json`
- `08-restart.json`
- `09-restart-wrong-unlock.json`
- `10-start-before-setup.json`
- `11-locked-start.json`
- `12-unlock-piped.json`

## Gotchas

For the migration and release checks, see [persistence and release coverage](README.md#persistence-and-release-coverage).

Doctor in this feature is top-level `stendar doctor`. There is still no `stendar local doctor` command.

`stendar local health`, `stendar local capabilities`, `stendar local setup status`, and `stendar local audit verify` are retired commands. Each fails with the `replaced` result that names `stendar status`, `stendar capabilities`, or `stendar audit`.

Do not drive a daemon unless its current composed liveness carries this run's startup nonce. A later credential-revocation restart replaces that nonce. The helper records doctor evidence before that restart.
