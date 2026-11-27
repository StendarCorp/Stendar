# Local audit integrity

Stendar verifies the local audit chain through the curated CLI, exports signed evidence, and accepts that export through the independent offline verifier.

## Sub-features

- Initial chain verification after earlier mutations
- Signed audit export
- Offline `stendar evidence verify`
- Final chain verification

## How to get to it (user POV)

Run:

```bash
stendar audit verify
stendar audit export
stendar evidence verify <manifest> --public-key <key> --export <export>
```

## Driving it with the verification helper

After credential revocation and unavailable-capability checks, the helper runs `stendar audit verify`, then `stendar audit export`. It feeds the exported manifest, public key, and export file under the scratch audit-export directory to `stendar evidence verify`. It verifies the chain again at the end.

The feature passes when initial verification reports `kind: "verified"` and `ok: true`, export exits 0, the offline verifier exits 0, and final verification reports `ok: true` with at least one checked record.

Evidence:

- `30-audit-verify-initial.json`
- `31-audit-export.json`
- `32-audit-offline-verify.json`
- `33-audit-verify-final.json`

## Gotchas

This feature uses top-level `stendar audit verify` and `stendar audit export`. `stendar local audit list` and `stendar local audit verify` remain registered HTTP CLI paths. They are not this feature's proof.

Do not inspect SQLite directly as the proof. Use the product audit and evidence interfaces.

MCP has no dedicated audit verify or export tool. Through `stendar_query`, where the runtime allows it, an agent can read audit records with the kind `audit.read`, which needs the `audit:read` scope, and verify the chain with the kind `audit.verify`, which needs the `audit:verify` scope and returns no records.
