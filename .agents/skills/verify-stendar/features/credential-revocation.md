# Credential issuance and revocation

An enrolled human issues a scoped agent credential through a descriptor-only channel. That credential can read only its own audit records. After revoke, the same invoke stays unauthenticated even after the owned daemon restarts on the same state.

## Sub-features

- Agent credential issuance
- Descriptor-only secret delivery
- Scoped identity self-read
- Scoped audit read
- Credential revocation
- Same-state daemon restart
- Persistent unauthenticated rejection
- Enrollment, issuance, and revocation audit records

## How to get to it (user POV)

After setup, run:

```bash
stendar credential issue --kind agent --name "Verifier audit reader" --scope audit:read --expires-in 90d --output-fd 3
stendar describe identity.self.read
stendar invoke identity.self.read ...
stendar credential revoke <credential-id>
```

Restart the same composed installation, then retry the revoked invoke and verify the audit chain.

## Driving it with the verification helper

The helper first reads `identity.enrollment.begin` over the composed client. It then issues the agent credential through the built CLI and keeps the revealed secret on descriptor 3. It describes and invokes `identity.self.read` and `audit.read` with that secret, revokes the credential, then restarts only the owned daemon. After restart it waits for initialized status, retries the self-read, and runs `stendar audit read` plus `stendar audit verify` as the enrolled human.

The feature passes when `identity.enrollment.begin` reports `initialized`, issuance returns `kind: "credential-issued"` with a non-empty descriptor secret, the scoped reads return the credential's own records and no foreign records, revoke exits 0, the revoked invoke reports `AUTHENTICATION_REJECTED`, restart status is initialized, the post-restart invoke stays unauthenticated, audit verification succeeds, and the human audit list contains enrollment, issuance, and revocation records for that credential.

Evidence:

- `19-credential-enrollment.json`
- `20-credential-issue.json`
- `21-credential-self-read.json`
- `22-credential-audit-read.json`
- `23-credential-revoke.json`
- `24-credential-revoked-invoke.json`
- `25-credential-restart-status.json`
- `26-credential-restart-invoke.json`
- `27-credential-restart-audit-read.json`
- `28-credential-restart-audit-verify.json`

## Gotchas

The plaintext credential secret must stay out of evidence. The helper records command status, stdout, and stderr. The runner fails a run whose evidence or daemon log holds a generated secret, then redacts the evidence.

Do not pass the daemon token as the agent credential. The secret comes from descriptor 3.

Restart must target the runner-owned daemon on this run's scratch state. Do not reuse the user's local-runtime or a start-script watcher.

This scenario cannot reach a daemon with no enrolled human, because the runner creates its daemon through `stendar setup`. So the proof that the feature fails with `identity.enrollment.begin reported <state>` lives in two places: the verify-stendar unit suite, and an integration case against a verification-entry daemon, which is admitted through a descriptor without setup.
