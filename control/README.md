# @stendar/control

Private contracts and assembly entrypoints for Stendar's financial control modules. The local-runtime daemon composes them.

Import a domain contract through its named package entrypoint. The `exports` field of `package.json` lists every entrypoint, including the lifecycle, resources, audit, and coordination entrypoints this page does not describe. Assembly entrypoints are separate and must not enter contract dependency graphs.

This package reads no environment values through contract entrypoints. The identity assembly entrypoint owns first-human and workspace persistence definitions and a verifier over the declared derivation resource. The identity recovery assembly entrypoint owns recovery-code sets and authenticator recovery. Stendar maintains the bundled local list of common-password examples. This curated list is not a complete breached-password corpus. The authority assembly entrypoint owns the initial routing grant and immutable route revisions. The authority policy contract entrypoint evaluates a revision document against effect facts and caller-supplied budget totals. It does not store revisions or compute those totals. The authority emergency contract entrypoint defines emergency scopes and their keys, which restrictions apply to an action, which grant scope covers a target scope, derived self-stop, and the emergency authority proposal. It stores no restriction, grant, or self-stop setting. The authority standing-authorizations contract entrypoint validates grant documents, matches a grant against effect facts, the proposer, and the time, computes remaining capacity from caller-supplied window totals, and orders candidates narrowest first. It does not store grants, assign sequences, or reserve capacity. The authority proposals contract entrypoint derives one approval claim from a proposal's effect facts and names the caller-visible proposal assignment. The proposals assembly entrypoint owns the proposal assignment table, resolves every claim to the global route, and records, invalidates, and consumes assignments inside a caller's transaction. It also lists one human's active assignments newest first through an expiring cursor bound to that human. The `authority/financial-operations` entrypoint defines the human-only proposal decision begin and decide, proposal routing retry, and proposal assignment list operations, plus emergency stop, resume, list, emergency grant revocation, and self-stop configuration, approval settings, policy read, standing authorization list and revocation, and approval card and cap operations. An MCP card read or answer uses the card approval scope. The daemon records an accepted card answer as the assigned human's decision. The entrypoint builds a registry over the injected programs. Contract entrypoints do not load persistence drivers, process management, or HTTP servers.

The governance contract entrypoint names acknowledgment records. The governance assembly entrypoint owns their table and `recordAcknowledgment`, which inserts one immutable row inside the caller's transaction. That contract entrypoint does not load persistence.

The books contract entrypoint names account, instrument, order, fill, acquisition, fee, observation, and contradiction records, plus observation batches and exchange consequences. The books assembly entrypoint owns their table definitions and read helpers. It writes no fact. That contract entrypoint does not load persistence. The connection-observation coordination entrypoint publishes one connection's observation batch with its audit record in one transaction, and appends no audit record when the batch records nothing new.

The actions contract entrypoint names plan, action, attempt, cancellation request, and provider evidence records, the action states and their allowed moves and causes, and the `EffectExecutionPort` type that execution bindings implement. It also exports `providerEvidenceFactDigest`, the canonical JSON SHA-256 digest of an evidence item's kind, payload, and source sequence, and `compareObservationInstants`, which orders observation times by millisecond and then by sub-millisecond digits. The actions assembly entrypoint owns their table definitions, read helpers, and the outcome evidence append. That append skips an item whose digest the attempt already holds. It also skips an unsequenced observation of a fact the attempt already holds, unless the observation is earlier than that fact's first copy or the batch's later observations change the order of the latest observation times of the action's facts. A steady poll that repeats the newest evidence therefore appends nothing. That contract entrypoint does not load persistence.

The connectors contract entrypoint validates connector definitions. A definition is pure data that a provider module exports. It declares the connector ID and revision, each rail with its hosts and credential kind, the enrollment verification procedure, the observation capabilities, and the evidence-map statuses. The entrypoint derives a definition's descriptor of ID, revision, and canonical JSON SHA-256 digest, and finds the rail a definition declares for an execution posture. Evidence-map statuses record provenance and allow or refuse nothing. That contract entrypoint does not load persistence. The connectors assembly entrypoint owns the connector revisions table, and the connector-revisions coordination entrypoint records each new revision with an audit record in one transaction and refuses a recorded revision whose digest changed.

The doctor contract entrypoint names the doctor report: its flat parts, its cause rows, the part-source port, the fixed secret-step text, and the agent view's final line. It loads no persistence. The doctor assembly entrypoint builds the `doctor.read` operation over the part sources that a composition passes it. A human session receives the human view. Any other verified principal receives the agent view, which holds only the parts that their rows open to agents and ends with the fixed final line.

The `contracts/decision-material`, `contracts/paired-phone` and `contracts/relay-wire` entrypoints import only zod, so a browser page can load them. The decision-material entrypoint defines decision material and the proposal decision outcomes, escapes text for a person to read, and lists the rows of decision material in the order that `stendar proposals decide` shows them. A display that has a width limit may shorten only a `quoted-to-fit` row. The paired-phone entrypoint defines the passkey that a paired phone registers, the waiting proposal summary, the recent decision, the action ID these name, and the 20-item list limit. The relay-wire entrypoint owns the relay URL rule: which URL a relay may have, which host counts as loopback, and the page that a relay serves. `@stendar/paired-phone-protocol` imports that rule and re-exports it. The same entrypoint keeps control's own copies of the 32-byte token and refusal code rules that `@stendar/relay-protocol` owns, and a local-runtime test compares the copies with it.

The persistence-checks contract entrypoint builds the SQL `CHECK` expressions that owners share for generated identifiers, safe tokens, value lists, and canonical decimals. It returns strings and loads nothing.

The canonical JSON contract lives at `@stendar/control/contracts`. The CLI offline evidence verifier keeps an independent implementation and imports only the golden vectors from this package.

See [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) for security boundaries.

## Property tests

A property test checks an invariant against many generated inputs, not only the cases its author thought of. Property tests use `fast-check` through `assertProperty` in `sdk/core/tests/support/property-runs.ts`. [`decimal-properties.test.ts`](https://github.com/StendarCorp/Stendar/blob/main/control/tests/decimal-properties.test.ts) is the reference example.

Follow these patterns:

- **One invariant per test.** Name the test after the invariant, such as `adds two amounts to the same outcome in either order`.
- **Generate from the input grammar.** Build arbitraries from the format's own rules, not by calling the code under test. Add the boundary values explicitly with `fc.constantFrom`, because fast-check rarely reaches an exact edge inside `fc.oneof`.
- **Take expected values from an independent source.** Use an oracle, such as exact `bigint` arithmetic, or a relation between operations, such as subtraction undoing addition. Do not reuse the implementation's own formula.
- **Compare rejections too.** When an operation can throw a typed error, compare its outcome, a value or an error code, so a property also proves when it rejects.
- **Generate invalid input on purpose.** For a parser, generate known-invalid spellings and non-string values, and prove that each one is rejected rather than coerced.
- **Model stateful code.** For code that keeps state, generate a sequence of steps, run it against the real code and against a small reference model, and compare the two after every step. [`authority-reservation-properties.test.ts`](https://github.com/StendarCorp/Stendar/blob/main/control/tests/authority-reservation-properties.test.ts) does this for limits and reservations, on an in-memory `node:sqlite` database.
- **Keep it fast.** `sdk/core/tests/support/property-runs.ts` sets the number of cases per property. Keep a package's properties to a few seconds under `pnpm test`.

### Seeds and replay

`STENDAR_PROPERTY_SEED` picks the seed:

- Empty or unset, as in the pull request gate and on push: a fixed seed, so a run is repeatable.
- `random`, as in the nightly run: a new seed each run, so the nightly run explores new inputs.
- An integer: that seed.

A failing property prints its seed, its path, and the shrunk counterexample. Replay it with that seed. The tests import the built package, so this command builds it first:

```bash
STENDAR_PROPERTY_SEED=<seed> corepack pnpm turbo test --filter=@stendar/control
```
