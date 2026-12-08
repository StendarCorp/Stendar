# Support bundle

`stendar support-bundle <file>` writes one local file that holds what a bug report needs, and sends nothing. The user reads the file and chooses whether to email it.

## Sub-features

- A new owner-only file at the path the user names, never a replacement for an existing file
- The Stendar version, the platform, and the `stendar doctor` report with the human view of `doctor.read`, without its remote token and phone page rows
- The newest daemon log lines after the shared log redaction
- The event types and times of the newest audit records among the oldest 5,000, without amounts, addresses, or account identifiers
- Stderr that says Stendar sent nothing and names the support address the user may email the file to

## How to get to it (user POV)

Run:

```bash
stendar support-bundle ~/stendar-support-bundle.json
```

## Driving it with the verification helper

After credential revocation, which writes audit records, the scenario runs `stendar support-bundle <scratch>/support-bundle-0.json --automation` against the production entry with the login passphrase on stdin. While the bundle says the login was refused, which a login right after a daemon restart can give until the clock stability window passes, the scenario writes a new bundle until its stability deadline.

The feature passes when the command exits `0`, prints a `support-bundle-written` result that names the file and says `sentToStendar: false`, and leaves the file with mode `0600`. The bundle's doctor report must hold `running` and `enrolled`, its daemon log section must say the log was read, and its audit section must hold at least one event type. A log that could not be read fails the feature and names its error code. Stderr must say `Stendar sent nothing.` and name `support@stendar.com`. No stdout, stderr, or bundle file may hold the login passphrase.

Evidence:

- `60-support-bundle.json`

## Gotchas

The scenario checks the command and the bundle fields listed above. The CLI unit tests in `interfaces/cli/tests/support-bundle.test.ts` prove that the command opens no network connection, looks up no host name, and starts no child process, and that a planted secret, private key, and account number never reach the file.

The bundle excludes the local call record by design. The verification scenario and CLI bundle tests do not directly assert that exclusion. See [Call record and diagnostics cleanup](README.md#call-record-and-diagnostics-cleanup) for the focused tests that cover that record.

The evidence file holds the command's output and counts from the bundle, not the bundle itself.
