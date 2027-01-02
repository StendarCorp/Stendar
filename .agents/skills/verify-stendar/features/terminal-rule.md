# Login passphrase terminal rule

Stendar reads the login passphrase at the terminal the human opened. A login command refuses a piped passphrase and an inherited descriptor unless the caller passes the hidden automation flag, and the refusal never names that flag. When a client marker is set and the human types the passphrase at the terminal, the command writes a notice line above the passphrase prompt and asks for nothing else. Before every passphrase prompt at a marked terminal, `Confirm login passphrase: ` and `Confirm unlock passphrase: ` included, the command discards anything typed before the prompt appeared. When a marker is set and the flag reads the passphrase from standard input or a descriptor, the human must first type a fixed confirmation at the controlling terminal. The command refuses such a passphrase prompt and that confirmation while typed input keeps arriving without a pause. A command with a marker and no terminal is refused, even with the flag.

## Sub-features

- A piped login passphrase is refused with `terminal-required`
- A login passphrase on `--secret-fd` is refused with `terminal-required`
- `--automation` admits a piped login passphrase when no marker is set
- With `CLAUDECODE` set, a command that has no controlling terminal is refused with `confirmation-required`, even with `--automation`
- With `CLAUDECODE` set, `--automation`, and the passphrase on `--secret-fd`, a wrong confirmation at the controlling terminal is refused with `confirmation-mismatch`
- With `CLAUDECODE` set at a terminal, the notice line comes before the passphrase prompt, no typed confirmation is asked, and the command succeeds
- The typed passphrase is not echoed
- With `CLAUDECODE` set, `--automation`, and the passphrase on `--secret-fd`, the human confirms at the controlling terminal, and the command reads the passphrase from the descriptor
- `stendar recover` with no options asks for a recovery code and then for the new login passphrase twice, echoes none of them, and the new passphrase logs in

## How to get to it (user POV)

After setup, run in a terminal you opened:

```bash
stendar capabilities --login
stendar recover
```

Then pipe the passphrase into `stendar capabilities --login` to see the refusal.

## Driving it with the verification helper

After the runner's `stendar setup` enrolls the human and `daemon-and-doctor` passes, the helper runs `stendar capabilities --login` four ways outside a terminal: with the passphrase piped, with it on descriptor 3 through `--secret-fd 3`, piped with `--automation`, and piped with `--automation` and `CLAUDECODE=1`. The product command runner starts each one detached, so none has a controlling terminal. It then runs `stendar capabilities --login --automation --secret-fd 4` with `CLAUDECODE=1` through a util-linux `script` pseudo-terminal, with the passphrase on descriptor 4 from a private scratch file that it removes afterwards, and types `confirn` at the confirmation prompt that the CLI writes to `/dev/tty`. Next, it drives `stendar capabilities --login` with `CLAUDECODE=1` through the pseudo-terminal and types the passphrase at its prompt. It then repeats the descriptor run and types `confirm` at the confirmation prompt. Last, it creates recovery codes with `stendar recovery-codes replace` and runs `stendar recover` with no options through the pseudo-terminal. It types a code and a new passphrase twice, logs in with that passphrase, and recovers again with a second code to put the original passphrase back.

The feature passes when:

- the piped and descriptor runs exit 2 with `terminal-required` on stderr
- the flagged run without a marker exits 0
- the marked run without a terminal exits 2 with `confirmation-required` on stderr
- no refusal for piped stdin, a descriptor, or a marker without a terminal names `automation` on stdout or stderr
- the mistyped descriptor run exits 2 with `confirmation-mismatch`
- the terminal run exits 0, shows the notice line before `Login passphrase: `, and never shows the confirmation prompt
- the terminal run's transcript holds no redaction mark, so the typed passphrase was not echoed
- the flagged descriptor run exits 0, shows the confirmation prompt, and never shows `Login passphrase: `
- both recovery runs exit 0 and show `Recovery code: `, `Login passphrase: ` and `Confirm login passphrase: ` in that order, with no redaction mark
- the login with the recovered passphrase exits 0

Evidence:

- `53-terminal-rule-piped.json`
- `54-terminal-rule-descriptor.json`
- `55-terminal-rule-automation.json`
- `56-terminal-rule-marker-without-terminal.json`
- `57-terminal-rule-mistyped-confirmation.json`
- `58-terminal-rule-notice.json`
- `59-terminal-rule-flagged-confirmed.json`
- `60-terminal-rule-recovered.json`
- `61-terminal-rule-recovered-login.json`
- `62-terminal-rule-passphrase-restored.json`

## Gotchas

The scenario needs util-linux `script`. A Linux run without it fails every scenario that declares a pseudo-terminal, this one included, and runs the others.

The verifier passes only the allowlisted environment to product commands, so a marker in the verifier's own environment never reaches them. The scenario sets `CLAUDECODE=1` itself.

The typed passphrase is redacted from the pseudo-terminal transcript, so an echoed passphrase shows as `[redacted]`. The confirmation word is not a secret and stays in the transcript.
